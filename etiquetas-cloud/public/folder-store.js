(function (global) {
  'use strict';

  const MAX_BYTES = 20 * 1024 * 1024;
  const MAX_CONTROL_BYTES = 64 * 1024;
  const MAX_BROWSER_BATCH_BYTES = 40 * 1024 * 1024;
  const BROWSER_PRINT_LEASE_MS = 5 * 60 * 1000;
  const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  const HASH = /^[a-f0-9]{64}$/;
  const TERMINAL = new Set(['submitted', 'print_requested', 'failed', 'uncertain', 'cancelled']);
  const RECEIPT_STATES = new Set(['printing', 'submitted', 'print_requested', 'failed', 'uncertain']);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let fallbackSerial = Promise.resolve();

  function problem(code, message, status) {
    const error = new Error(message);
    error.code = code;
    error.status = status || 409;
    error.statusCode = error.status;
    return error;
  }
  function isMissing(error) { return error && (error.name === 'NotFoundError' || error.code === 'ENOENT'); }
  function timestamp(value) { return typeof value === 'string' && Number.isFinite(Date.parse(value)); }
  function hex(bytes) { return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join(''); }
  function base64(bytes) {
    let binary = '';
    for (let index = 0; index < bytes.length; index += 4096) binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 4096));
    return global.btoa(binary);
  }
  function unbase64(value) {
    if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw problem('invalid_envelope', 'Arquivo de controle incompleto ou inválido.');
    let binary;
    try { binary = global.atob(value); } catch (_) { throw problem('invalid_envelope', 'Arquivo de controle incompleto ou inválido.'); }
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    if (base64(bytes) !== value) throw problem('invalid_envelope', 'Arquivo de controle incompleto ou inválido.');
    return bytes;
  }
  function randomId() {
    if (typeof global.crypto.randomUUID === 'function') return global.crypto.randomUUID();
    const bytes = global.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const value = hex(bytes);
    return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
  }
  function filename(value) {
    if (typeof value !== 'string') throw problem('invalid_filename', 'Selecione um arquivo PDF.', 400);
    const result = value.replace(/\\/g, '/').split('/').pop().normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180);
    if (!result || !/\.pdf$/i.test(result) || result === '.pdf') throw problem('invalid_filename', 'Selecione um arquivo PDF.', 400);
    return result;
  }
  function normalizedDue(value) {
    if (!timestamp(value) || !/^\d{4}-\d{2}-\d{2}T/.test(value)) throw problem('invalid_due_at', 'Informe a data e o horário para enviar os pedidos.', 400);
    return new Date(value).toISOString();
  }
  function normalizeBytes(value) {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    throw problem('invalid_pdf', 'Selecione um arquivo PDF válido.', 400);
  }
  function sameState(first, second) { return JSON.stringify(first || null) === JSON.stringify(second || null); }
  function brazilDay(value) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value)); }

  async function readBrowserPdf(bytes) {
    if (!global.PDFLib || !global.PDFLib.PDFDocument) throw problem('pdf_engine_missing', 'O leitor de PDF ainda não carregou. Atualize a página antes de enviar.', 503);
    let document;
    try { document = await global.PDFLib.PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false }); }
    catch (error) {
      if (/encrypt/i.test(String(error && error.message))) throw problem('PDF_ENCRYPTED', 'O PDF tem senha. Envie uma etiqueta sem senha.', 400);
      throw problem('PDF_INVALID', 'Não consegui ler este PDF. Exporte o arquivo novamente.', 400);
    }
    if (document.isEncrypted) throw problem('PDF_ENCRYPTED', 'O PDF tem senha. Envie uma etiqueta sem senha.', 400);
    const count = document.getPageCount();
    if (!count) throw problem('PDF_EMPTY', 'O PDF não tem páginas para imprimir.', 400);
    if (count > 500) throw problem('PDF_TOO_MANY_PAGES', 'O PDF tem mais de 500 páginas. Divida em arquivos menores.', 400);
    const pointsPerMm = 72 / 25.4;
    let first;
    for (let index = 0; index < count; index++) {
      const size = document.getPage(index).getSize();
      if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || Math.abs(size.width - 100 * pointsPerMm) > 3 || Math.abs(size.height - 150 * pointsPerMm) > 3) {
        throw problem('PDF_BAD_LABEL_SIZE', `A página ${index + 1} não está em 100 × 150 mm. Envie o PDF pronto para a Knup; arquivos A4 não são reduzidos.`, 400);
      }
      if (!first) first = size;
    }
    return { pages: count, widthMm: first.width / pointsPerMm, heightMm: first.height / pointsPerMm };
  }
  async function browserInspect(bytes) {
    try { return await readBrowserPdf(bytes); }
    catch (error) {
      if (error && error.code && error.status) throw error;
      throw problem('PDF_INVALID', 'Não consegui ler todas as páginas deste PDF. Exporte o arquivo novamente.', 400);
    }
  }

  class DurvexFolderStore {
    constructor(rootDirHandle, options) {
      if (!rootDirHandle || typeof rootDirHandle.getDirectoryHandle !== 'function' || typeof rootDirHandle.getFileHandle !== 'function') throw problem('invalid_folder', 'Escolha a pasta de envio.', 400);
      this.root = rootDirHandle;
      this.inspectPdf = options && options.inspectPdf || browserInspect;
      this.existingOnly = Boolean(options && options.existingOnly);
      this.directories = null;
      this.key = null;
      this.lockName = 'durvex-folder-initialize-v1';
      this.initialized = false;
    }

    async _lock(callback, initializing) {
      const operation = async () => {
        try { return await callback(); }
        catch (error) {
          if (error && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) throw problem('folder_permission_denied', 'A permissão da pasta precisa ser renovada. Clique em conectar a pasta novamente.', 403);
          throw error;
        }
      };
      const locks = global.navigator && global.navigator.locks;
      if (locks && typeof locks.request === 'function') return locks.request(initializing ? 'durvex-folder-initialize-v1' : this.lockName, { mode: 'exclusive' }, operation);
      const next = fallbackSerial.then(operation, operation);
      fallbackSerial = next.catch(function () {});
      return next;
    }

    async init() {
      if (!global.crypto || !global.crypto.subtle || !global.crypto.getRandomValues || !global.atob || !global.btoa) throw problem('unsupported_browser', 'Abra a central no Chrome ou Edge atualizado, pelo endereço HTTPS.', 400);
      return this._lock(async () => {
        let keyHandle;
        try { keyHandle = await this.root.getFileHandle('transport.key'); }
        catch (error) {
          if (!isMissing(error)) throw error;
          if (this.existingOnly) throw problem('folder_not_prepared', 'A configuração desta pasta ainda não chegou. Escolha a mesma pasta privada da central e aguarde a sincronização.', 409);
          keyHandle = await this.root.getFileHandle('transport.key', { create: true });
          const created = global.crypto.getRandomValues(new Uint8Array(32));
          await this._writeHandle(keyHandle, base64(created));
        }
        const keyFile = await keyHandle.getFile();
        if (keyFile.size > 128) throw problem('invalid_transport_key', 'A chave desta pasta é inválida. Não crie outra pasta nem substitua a chave; confira com o responsável.');
        let keyBytes;
        try { keyBytes = unbase64((await keyFile.text()).trim()); }
        catch (_) { throw problem('invalid_transport_key', 'A chave da pasta está incompleta ou inválida. Aguarde a sincronização e confira com o responsável.'); }
        if (keyBytes.length !== 32) throw problem('invalid_transport_key', 'A chave da pasta está incompleta ou inválida. Aguarde a sincronização e confira com o responsável.');
        this.key = await global.crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
        this.lockName = `durvex-folder-${hex(await global.crypto.subtle.digest('SHA-256', keyBytes))}`;
        this.directories = {};
        for (const name of ['files', 'outbox', 'receipts']) {
          try { this.directories[name] = await this.root.getDirectoryHandle(name, { create: !this.existingOnly }); }
          catch (error) { if (this.existingOnly && isMissing(error)) throw problem('folder_not_prepared', 'A pasta de envio ainda está chegando. Aguarde a sincronização e tente conectar novamente.', 409); throw error; }
        }
        this.initialized = true;
        return this;
      }, true);
    }

    _ready() { if (!this.initialized || !this.key) throw problem('folder_not_connected', 'Conecte a pasta de envio antes de continuar.', 400); }

    async _writeHandle(handle, value) {
      const stream = await handle.createWritable({ keepExistingData: false });
      try { await stream.write(value); await stream.close(); }
      catch (error) { try { await stream.abort(); } catch (_) {} throw error; }
    }
    async _write(directory, name, value) {
      if (!name || /[\\/]/.test(name) || name === '.' || name === '..') throw problem('invalid_path', 'Nome de arquivo de controle inválido.');
      await this._writeHandle(await directory.getFileHandle(name, { create: true }), value);
    }
    async _read(directory, name, optional) {
      try { return await (await directory.getFileHandle(name)).getFile(); }
      catch (error) { if (optional && isMissing(error)) return null; throw error; }
    }
    async _sign(value) {
      const bytes = encoder.encode(JSON.stringify(value));
      const signature = await global.crypto.subtle.sign('HMAC', this.key, bytes);
      return { payloadBase64: base64(bytes), signatureHex: hex(signature) };
    }
    async _signedWrite(directory, name, value) { await this._write(directory, name, JSON.stringify(await this._sign(value))); }
    async _signedRead(directory, name, optional) {
      const file = await this._read(directory, name, optional);
      if (!file) return null;
      if (file.size > MAX_CONTROL_BYTES) throw problem('invalid_envelope', 'Arquivo de controle maior que o permitido.');
      let envelope;
      try { envelope = JSON.parse(await file.text()); }
      catch (_) { throw problem('invalid_envelope', 'Arquivo de controle ainda incompleto ou inválido.'); }
      if (!envelope || typeof envelope.payloadBase64 !== 'string' || envelope.payloadBase64.length > MAX_CONTROL_BYTES || !HASH.test(envelope.signatureHex || '')) throw problem('invalid_envelope', 'Arquivo de controle incompleto ou inválido.');
      const bytes = unbase64(envelope.payloadBase64);
      const signature = Uint8Array.from(envelope.signatureHex.match(/.{2}/g), pair => parseInt(pair, 16));
      if (!await global.crypto.subtle.verify('HMAC', this.key, signature, bytes)) throw problem('invalid_signature', 'A assinatura do arquivo de controle não confere.');
      try { return JSON.parse(decoder.decode(bytes)); }
      catch (_) { throw problem('invalid_envelope', 'Os dados do arquivo de controle estão incompletos.'); }
    }
    _manifest(value, name) {
      if (!value || !UUID.test(value.id || '') || !UUID.test(value.attemptId || '') || name !== `${value.id}.json` || !HASH.test(value.sha256 || '') || !Number.isSafeInteger(value.bytes) || value.bytes < 32 || value.bytes > MAX_BYTES || !['pending', 'cancelled'].includes(value.status) || value.file !== `files/${value.id}.pdf` || !timestamp(value.createdAt) || !timestamp(value.dueAt) || typeof value.title !== 'string' || value.title.length > 140 || value.filename !== filename(value.filename)) throw problem('invalid_manifest', 'Há um arquivo de controle inválido na pasta.');
      if (value.pages !== undefined && value.pages !== null && (!Number.isInteger(value.pages) || value.pages < 1 || value.pages > 500)) throw problem('invalid_manifest', 'A contagem de páginas do arquivo de controle é inválida.');
      if (value.browserState !== undefined && value.browserState !== null) {
        if (!value.browserState || !['pending', 'printing', 'submitted', 'print_requested', 'failed', 'uncertain', 'cancelled'].includes(value.browserState.status) || value.browserState.attemptId !== value.attemptId || !timestamp(value.browserState.updatedAt)) throw problem('invalid_manifest', 'O histórico deste arquivo precisa ser conferido.');
      }
      return value;
    }
    async _receipt(manifest) {
      const value = await this._signedRead(this.directories.receipts, `${manifest.id}.json`, true);
      if (!value) return null;
      if (value.id !== manifest.id || !UUID.test(value.attemptId || '') || !HASH.test(value.sha256 || '') || !RECEIPT_STATES.has(value.status) || !timestamp(value.updatedAt) || value.error != null && (typeof value.error !== 'string' || value.error.length > 1000)) throw problem('invalid_receipt', 'O retorno da impressora está inválido. Confira antes de liberar outra impressão.');
      if (value.source === 'browser' && !UUID.test(value.browserRequestId || '')) throw problem('invalid_receipt', 'A solicitação de impressão do navegador está incompleta.');
      if (value.attemptId !== manifest.attemptId) return null;
      if (value.sha256 !== manifest.sha256) throw problem('invalid_receipt', 'O retorno da impressora se refere a outro PDF. Confira antes de continuar.');
      return value;
    }
    async _archiveReceipt(manifest) {
      const name = `${manifest.id}.json`;
      const file = await this._read(this.directories.receipts, name, true);
      if (!file) return;
      if (file.size > MAX_CONTROL_BYTES) throw problem('invalid_receipt', 'O retorno da impressora é muito grande. Peça ao responsável para conferir esse arquivo antes de repetir.');
      const archive = await this.root.getDirectoryHandle('receipts-archive', { create: true });
      const savedName = `${manifest.id}-${Date.now()}-${randomId()}.json`;
      await this._write(archive, savedName, new Uint8Array(await file.arrayBuffer()));
      // Preserve the original bytes in a recoverable archive before clearing the old attempt.
      await this.directories.receipts.removeEntry(name);
    }
    _job(manifest, state) {
      const effective = state || manifest.browserState || { status: manifest.status, updatedAt: manifest.createdAt };
      return { id: manifest.id, attemptId: manifest.attemptId, title: manifest.title, filename: manifest.filename, bytes: manifest.bytes, pages: manifest.pages || null, sha256: manifest.sha256, dueAt: manifest.dueAt, createdAt: manifest.createdAt, updatedAt: effective.updatedAt || manifest.createdAt, status: effective.status, error: effective.error || null, deviceId: effective.deviceName || null, printedAt: null, submittedAt: effective.status === 'submitted' ? effective.updatedAt : null, requestedAt: effective.status === 'print_requested' ? effective.updatedAt : null, overdue: Date.parse(manifest.dueAt) < Date.now() };
    }
    async _scan() {
      const jobs = [], manifests = new Map(), notices = [];
      for await (const entry of this.directories.outbox.entries()) {
        const name = entry[0], handle = entry[1];
        if (handle.kind !== 'file' || !name.endsWith('.json')) continue;
        let manifest;
        try { manifest = this._manifest(await this._signedRead(this.directories.outbox, name), name); }
        catch (_) { notices.push('Há um envio incompleto ou com assinatura inválida. Esse envio não foi liberado para uma nova impressão.'); continue; }
        let state = manifest.browserState || null;
        try {
          const receipt = await this._receipt(manifest);
          if (receipt && (!state || !TERMINAL.has(state.status))) {
            const cancelledDuringPrint = manifest.status === 'cancelled' && receipt.status === 'printing';
            state = { attemptId: manifest.attemptId, status: cancelledDuringPrint ? 'uncertain' : receipt.status, error: cancelledDuringPrint ? 'O computador pode ter começado antes de receber o cancelamento. Confira as etiquetas que saíram.' : receipt.error || null, deviceName: receipt.deviceName || null, source: receipt.source || null, browserRequestId: receipt.browserRequestId || null, updatedAt: new Date(receipt.updatedAt).toISOString() };
          } else if (receipt && state && state.status === 'cancelled' && receipt.status === 'printing') {
            state = { attemptId: manifest.attemptId, status: 'uncertain', error: 'O computador pode ter começado antes de receber o cancelamento. Confira as etiquetas que saíram.', deviceName: receipt.deviceName || null, updatedAt: new Date(receipt.updatedAt).toISOString() };
          } else if (receipt && state && state.status === 'cancelled' && receipt.status === 'submitted') {
            state = { attemptId: manifest.attemptId, status: 'submitted', error: 'O arquivo foi enviado à impressora antes de o cancelamento chegar.', deviceName: receipt.deviceName || null, updatedAt: new Date(receipt.updatedAt).toISOString() };
          }
        } catch (_) {
          const message = 'O retorno da impressora está incompleto ou com assinatura inválida. Confira o que saiu antes de liberar outra tentativa.';
          state = state && state.status === 'uncertain' && state.error === message ? state : { attemptId: manifest.attemptId, status: 'uncertain', error: message, updatedAt: new Date().toISOString() };
          notices.push('Há um retorno da impressora que precisa de conferência. A repetição automática está bloqueada.');
        }
        if (state && state.status === 'printing' && state.source === 'browser' && Date.now() - Date.parse(state.updatedAt) >= BROWSER_PRINT_LEASE_MS) {
          state = Object.assign({}, state, { status: 'uncertain', error: 'A solicitação de impressão ficou sem retorno por cinco minutos. Confira as etiquetas antes de liberar outra tentativa.', updatedAt: new Date().toISOString() });
          notices.push('Há uma solicitação de impressão sem retorno. Confira o que saiu antes de repetir.');
        }
        if (state && (!sameState(state, manifest.browserState) || TERMINAL.has(state.status) && manifest.status !== 'cancelled')) {
          manifest = Object.assign({}, manifest, { browserState: state, status: TERMINAL.has(state.status) ? 'cancelled' : manifest.status });
          await this._signedWrite(this.directories.outbox, name, manifest);
        }
        manifests.set(manifest.id, manifest);
        jobs.push(this._job(manifest, state));
      }
      let device = null;
      try {
        const value = await this._signedRead(this.root, 'device.json', true);
        if (value) {
          if (typeof value.name !== 'string' || value.name.length > 100 || typeof value.printer !== 'string' || value.printer.length > 300 || !timestamp(value.lastSeenAt)) throw problem('invalid_device', 'O sinal do computador está inválido.');
          device = { id: 'folder-station', name: value.name, printer: value.printer, lastSeenAt: new Date(value.lastSeenAt).toISOString() };
        }
      } catch (_) { notices.push('Não foi possível conferir o último sinal do computador da madeireira.'); }
      jobs.sort((first, second) => Date.parse(first.dueAt) - Date.parse(second.dueAt) || Date.parse(first.createdAt) - Date.parse(second.createdAt) || first.id.localeCompare(second.id));
      return { jobs, device, transportError: Array.from(new Set(notices)).join(' ') || null, manifests };
    }

    async listJobs() {
      this._ready();
      return this._lock(async () => { const result = await this._scan(); return { jobs: result.jobs, device: result.device, transportError: result.transportError }; });
    }

    async upload(input) {
      this._ready();
      const bytes = normalizeBytes(input && input.bytes);
      if (bytes.byteLength > MAX_BYTES) throw problem('too_large', 'O PDF é maior que 20 MB. Divida em arquivos menores.', 413);
      const name = filename(input && input.filename);
      const title = String(input && input.title || name).trim().normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 140) || name;
      const dueAt = normalizedDue(input && input.dueAt);
      const head = String.fromCharCode.apply(null, bytes.subarray(0, 8));
      const tail = String.fromCharCode.apply(null, bytes.subarray(Math.max(0, bytes.length - 4096)));
      if (bytes.length < 32 || !/^%PDF-\d\.\d/.test(head) || !tail.includes('%%EOF')) throw problem('PDF_INVALID', 'O arquivo não parece ser um PDF completo.', 400);
      const inspected = await this.inspectPdf(bytes);
      if (!inspected || !Number.isInteger(inspected.pages) || inspected.pages < 1 || inspected.pages > 500) throw problem('PDF_INVALID', 'Não foi possível conferir as páginas do PDF.', 400);
      const sha256 = hex(await global.crypto.subtle.digest('SHA-256', bytes));
      return this._lock(async () => {
        const state = await this._scan();
        const duplicate = state.jobs.find(job => job.sha256 === sha256);
        if (duplicate) { const error = problem('duplicate_pdf', 'Este mesmo PDF já foi enviado. Confira o histórico para evitar etiquetas duplicadas.'); error.jobId = duplicate.id; throw error; }
        // Also detect a PDF whose prior manifest was interrupted or damaged.
        for await (const entry of this.directories.files.entries()) {
          const existingName = entry[0], handle = entry[1];
          if (handle.kind !== 'file' || !/^[a-f0-9-]{36}\.pdf$/.test(existingName)) continue;
          const file = await handle.getFile();
          if (file.size !== bytes.length) continue;
          if (hex(await global.crypto.subtle.digest('SHA-256', await file.arrayBuffer())) === sha256) throw problem('duplicate_pdf', 'Este PDF já está na pasta, possivelmente em um envio incompleto. Confira a fila antes de enviar de novo.');
        }
        const id = randomId(), attemptId = randomId();
        const manifest = { id, attemptId, title, filename: name, sha256, bytes: bytes.length, pages: inspected.pages, dueAt, createdAt: new Date().toISOString(), status: 'pending', file: `files/${id}.pdf` };
        // Closing the File System Access writable commits the original PDF before the control file.
        await this._write(this.directories.files, `${id}.pdf`, bytes);
        await this._signedWrite(this.directories.outbox, `${id}.json`, manifest);
        return this._job(manifest);
      });
    }

    async cancel(jobId) {
      this._ready();
      if (!UUID.test(jobId || '')) throw problem('not_found', 'Arquivo não encontrado.', 404);
      return this._lock(async () => {
        const scan = await this._scan(), job = scan.jobs.find(value => value.id === jobId), manifest = scan.manifests.get(jobId);
        if (!job || !manifest) throw problem('not_found', 'Arquivo não encontrado ou ainda incompleto.', 404);
        if (job.status === 'cancelled') return job;
        if (job.status !== 'pending') throw problem('not_pending', 'Só é possível cancelar um arquivo que ainda não entrou na impressão.');
        const state = { attemptId: manifest.attemptId, status: 'cancelled', updatedAt: new Date().toISOString(), error: null };
        const updated = Object.assign({}, manifest, { status: 'cancelled', browserState: state });
        await this._signedWrite(this.directories.outbox, `${jobId}.json`, updated);
        return this._job(updated, state);
      });
    }

    async requeue(jobId, options) {
      this._ready();
      if (!UUID.test(jobId || '')) throw problem('not_found', 'Arquivo não encontrado.', 404);
      const settings = options || {};
      return this._lock(async () => {
        const scan = await this._scan(), job = scan.jobs.find(value => value.id === jobId), manifest = scan.manifests.get(jobId);
        if (!job || !manifest) throw problem('not_found', 'Arquivo não encontrado ou ainda incompleto.', 404);
        if (!['failed', 'uncertain', 'submitted', 'print_requested', 'cancelled'].includes(job.status)) throw problem('already_queued', 'Este arquivo já está na fila ou em impressão.');
        if (['uncertain', 'submitted', 'print_requested'].includes(job.status) && settings.confirmReprint !== true) throw problem('confirm_reprint_required', 'Confira o que saiu da impressora e confirme expressamente a nova tentativa.');
        const file = await this._read(this.directories.files, `${jobId}.pdf`, true);
        if (!file || file.size !== manifest.bytes) throw problem('integrity_error', 'O PDF original está incompleto ou indisponível. Aguarde a sincronização e confira o arquivo.');
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (hex(await global.crypto.subtle.digest('SHA-256', bytes)) !== manifest.sha256) throw problem('integrity_error', 'O PDF original mudou. A repetição foi bloqueada para evitar etiquetas incorretas.');
        const inspected = await this.inspectPdf(bytes);
        const updated = Object.assign({}, manifest, { attemptId: randomId(), status: 'pending', pages: inspected.pages, dueAt: settings.dueAt === undefined ? manifest.dueAt : normalizedDue(settings.dueAt) });
        delete updated.browserState;
        await this._archiveReceipt(manifest);
        await this._signedWrite(this.directories.outbox, `${jobId}.json`, updated);
        return this._job(updated);
      });
    }

    async browserHeartbeat() {
      this._ready();
      return this._lock(async () => {
        const value = { name: 'Site da expedição', printer: 'Impressora configurada no navegador · 100 × 150 mm', lastSeenAt: new Date().toISOString(), source: 'browser' };
        await this._signedWrite(this.root, 'device.json', value);
        return value;
      });
    }

    async _browserReceipt(manifest, requestId, status, error) {
      const value = { id: manifest.id, attemptId: manifest.attemptId, sha256: manifest.sha256, status, error: error || null, deviceName: 'Site da expedição', source: 'browser', browserRequestId: requestId, updatedAt: new Date().toISOString() };
      await this._signedWrite(this.directories.receipts, `${manifest.id}.json`, value);
      const state = { attemptId: manifest.attemptId, status, error: value.error, deviceName: value.deviceName, source: value.source, browserRequestId: requestId, updatedAt: value.updatedAt };
      const updated = Object.assign({}, manifest, { status: TERMINAL.has(status) ? 'cancelled' : 'pending', browserState: state });
      await this._signedWrite(this.directories.outbox, `${manifest.id}.json`, updated);
      return this._job(updated, state);
    }

    async prepareBrowserPrint(options) {
      this._ready();
      const settings = options || {};
      if (settings.jobIds !== undefined && (!Array.isArray(settings.jobIds) || settings.jobIds.some(id => !UUID.test(id || '')) || new Set(settings.jobIds).size !== settings.jobIds.length)) throw problem('invalid_selection', 'A lista de arquivos para imprimir está inválida.', 400);
      return this._lock(async () => {
        const scan = await this._scan();
        if (scan.jobs.some(job => job.status === 'printing')) throw problem('print_in_progress', 'Já existe uma solicitação de impressão em andamento. Aguarde e confira a impressora.');
        const eligible = job => job.status === 'pending' && brazilDay(job.dueAt) <= brazilDay(Date.now());
        let selected = scan.jobs.filter(eligible);
        if (settings.jobIds !== undefined) {
          selected = settings.jobIds.map(id => scan.jobs.find(job => job.id === id));
          if (selected.some(job => !job || !eligible(job))) throw problem('not_ready', 'Um dos arquivos foi atualizado, cancelado ou já entrou na impressão. Atualize a fila antes de continuar.');
        }
        if (!selected.length) return { requestId: null, preparedAt: new Date().toISOString(), jobs: [] };
        const prepared = [];
        let totalBytes = 0, totalPages = 0;
        // Validate every original document before claiming even the first file.
        for (const job of selected) {
          const manifest = scan.manifests.get(job.id);
          const file = await this._read(this.directories.files, `${job.id}.pdf`, true);
          if (!file || file.size !== manifest.bytes) throw problem('file_not_ready', 'Um PDF ainda está chegando. Aguarde a sincronização antes de imprimir.');
          const bytes = new Uint8Array(await file.arrayBuffer());
          if (hex(await global.crypto.subtle.digest('SHA-256', bytes)) !== manifest.sha256) throw problem('integrity_error', 'Um dos PDFs não chegou inteiro ou mudou. A impressão foi bloqueada até a conferência.');
          const inspected = await this.inspectPdf(bytes);
          if (!inspected || !Number.isInteger(inspected.pages) || inspected.pages < 1 || inspected.pages > 500) throw problem('PDF_INVALID', 'Não foi possível conferir todas as páginas do PDF.', 400);
          totalBytes += bytes.length; totalPages += inspected.pages;
          if (totalBytes > MAX_BROWSER_BATCH_BYTES || totalPages > 500) throw problem('batch_too_large', 'Este lote passa de 500 etiquetas ou 40 MB. Peça ao responsável para dividir a fila antes de imprimir.', 400);
          prepared.push({ id: job.id, attemptId: job.attemptId, title: job.title, filename: job.filename, sha256: job.sha256, pages: inspected.pages, dueAt: job.dueAt, bytes });
        }
        // OneDrive can deliver a cancellation while PDFs are being read; check again.
        const current = await this._scan();
        for (const job of prepared) {
          const latest = current.jobs.find(value => value.id === job.id);
          if (!latest || !eligible(latest) || latest.attemptId !== job.attemptId || latest.sha256 !== job.sha256) throw problem('not_ready', 'A fila mudou durante a conferência. Atualize e tente novamente.');
        }
        const requestId = randomId(), started = [];
        try {
          for (const job of prepared) {
            const manifest = current.manifests.get(job.id);
            started.push(manifest);
            await this._browserReceipt(manifest, requestId, 'printing', null);
          }
        } catch (_) {
          for (const manifest of started) {
            try { await this._browserReceipt(manifest, requestId, 'uncertain', 'A preparação foi interrompida. Confira a fila antes de liberar uma nova tentativa.'); } catch (_) {}
          }
          throw problem('prepare_failed', 'Não foi possível concluir a preparação. Nenhuma janela de impressão foi aberta; confira os arquivos marcados para revisão.');
        }
        return { requestId, preparedAt: new Date().toISOString(), jobs: prepared };
      });
    }

    async finishBrowserPrints(prepared, options) {
      this._ready();
      const settings = options || {};
      if (!prepared || !UUID.test(prepared.requestId || '') || !Array.isArray(prepared.jobs) || !prepared.jobs.length || prepared.jobs.some(job => !UUID.test(job.id || '') || !UUID.test(job.attemptId || '')) || new Set(prepared.jobs.map(job => job.id)).size !== prepared.jobs.length) throw problem('invalid_request', 'A solicitação de impressão está incompleta.', 400);
      if (!['print_requested', 'uncertain'].includes(settings.status)) throw problem('invalid_result', 'O resultado do navegador deve ser uma solicitação de impressão ou uma situação incerta.', 400);
      return this._lock(async () => {
        const scan = await this._scan(), matches = [];
        for (const attempt of prepared.jobs) {
          const manifest = scan.manifests.get(attempt.id), job = scan.jobs.find(value => value.id === attempt.id), state = manifest && manifest.browserState;
          if (!manifest || !job || manifest.attemptId !== attempt.attemptId || !state || state.source !== 'browser' || state.browserRequestId !== prepared.requestId) throw problem('attempt_mismatch', 'Esta solicitação de impressão já mudou. Confira a fila antes de repetir.');
          if (job.status !== 'printing' && job.status !== settings.status) throw problem('attempt_finished', 'Esta solicitação já foi finalizada ou precisa de conferência manual.');
          matches.push({ manifest, job });
        }
        const jobs = [];
        for (const match of matches) {
          if (match.job.status === settings.status) { jobs.push(match.job); continue; }
          const error = settings.status === 'uncertain' ? String(settings.error || 'O navegador não confirmou o fim da solicitação. Confira as etiquetas antes de liberar outra tentativa.').slice(0, 1000) : null;
          jobs.push(await this._browserReceipt(match.manifest, prepared.requestId, settings.status, error));
        }
        return { jobs };
      });
    }

    async beginBrowserPrint(ids) { return this.prepareBrowserPrint(ids === undefined ? {} : { jobIds: ids }); }
    async finishBrowserPrint(prepared, status, error) { return this.finishBrowserPrints(prepared, { status, error }); }
  }

  DurvexFolderStore.limits = Object.freeze({ maxBytes: MAX_BYTES, maxPages: 500, widthMm: 100, heightMm: 150, maxBrowserBatchBytes: MAX_BROWSER_BATCH_BYTES, browserPrintLeaseMs: BROWSER_PRINT_LEASE_MS });
  global.DurvexFolderStore = DurvexFolderStore;
  if (typeof module !== 'undefined' && module.exports) module.exports = DurvexFolderStore;
})(globalThis);
