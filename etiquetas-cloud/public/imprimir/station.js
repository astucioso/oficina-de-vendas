'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const directShortcut = new URLSearchParams(location.search).get('direto') === '1';
  const isCloud = window.DURVEX_CLOUD_MODE !== false;
  const MAX_BATCH_BYTES = 40 * 1024 * 1024;
  const MAX_BATCH_PAGES = 500;
  const state = { handle: null, store: null, jobs: [], busy: false, connecting: false, timer: null, lastHeartbeat: 0, lastPrepared: null };

  function brazilDay(value = new Date()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(value)).map(part => [part.type, part.value]));
    return `${p.year}-${p.month}-${p.day}`;
  }
  function clock(value) { return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).format(new Date(value)); }
  function deadlineDay(value) {
    const day = brazilDay(value), today = brazilDay();
    if (day === today) return 'hoje';
    const tomorrow = new Date(`${today}T12:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    if (day === brazilDay(tomorrow)) return 'amanhã';
    return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(value));
  }
  function readyJobs() { return state.jobs.filter(job => job.status === 'pending').sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt)); }
  function supported() { return isCloud ? typeof window.fetch === 'function' && Boolean(window.crypto?.subtle) && window.isSecureContext !== false : typeof window.showDirectoryPicker === 'function' && window.isSecureContext !== false; }
  function setError(message, title = 'Não foi possível continuar.', kind = 'print') { $('error-title').textContent = title; $('error-detail').textContent = message; $('error').dataset.kind = kind; $('error').hidden = false; }
  function connection(text, offline = false) { $('connection-status').lastChild.textContent = text; $('connection-status').classList.toggle('offline', offline); }

  function savedHandle(action, value) {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('O navegador não consegue lembrar a pasta.'));
      const opening = window.indexedDB.open('durvex-private-folder', 1);
      opening.onupgradeneeded = () => { if (!opening.result.objectStoreNames.contains('handles')) opening.result.createObjectStore('handles'); };
      opening.onerror = () => reject(opening.error || new Error('Não foi possível abrir a pasta lembrada.'));
      opening.onsuccess = () => {
        const db = opening.result, transaction = db.transaction('handles', action === 'get' ? 'readonly' : 'readwrite'), store = transaction.objectStore('handles');
        const request = action === 'get' ? store.get('outbox') : store.put(value, 'outbox');
        let result;
        request.onsuccess = () => { result = request.result; };
        transaction.oncomplete = () => { db.close(); resolve(result || null); };
        transaction.onerror = transaction.onabort = () => { db.close(); reject(transaction.error || new Error('Não foi possível lembrar a pasta.')); };
      };
    });
  }

  function render() {
    const ready = readyJobs();
    $('count').textContent = ready.length;
    $('count-label').textContent = ready.length === 1 ? 'arquivo pronto para imprimir' : 'arquivos prontos para imprimir';
    $('file-count').hidden = !state.store;
    $('next-step').hidden = !state.store;
    $('queue-details').hidden = !ready.length;
    $('file-list').replaceChildren();
    for (const job of ready) { const li = document.createElement('li'); li.textContent = job.title || job.filename || 'Etiquetas'; $('file-list').appendChild(li); }
    $('deadline').hidden = !ready.length;
    if (ready.length) {
      const late = new Date(ready[0].dueAt).getTime() < Date.now();
      const deadline = `${deadlineDay(ready[0].dueAt)} até ${clock(ready[0].dueAt)}`;
      $('deadline').textContent = late ? `Prazo de postagem: ${deadline}. O prazo já passou. Confira a validade das etiquetas antes de enviar os pacotes.` : `Prazo de postagem: ${deadline}. Você já pode imprimir.`;
      $('deadline').classList.toggle('late', late);
    }
    $('print-all').classList.toggle('busy', state.busy);
    $('print-all').hidden = isCloud && !state.store;
    $('operator-connect').hidden = !isCloud || Boolean(state.store);
    $('print-all').disabled = state.busy || state.connecting || !supported() || Boolean(state.store && !ready.length);
    if (state.busy) { $('primary-label').textContent = 'PREPARANDO IMPRESSÃO…'; return; }
    if (!supported()) {
      $('primary-label').textContent = 'USE CHROME OU EDGE';
      $('instruction').textContent = 'Abra esta página no Chrome ou Edge do computador ligado à impressora.';
      $('print-hint').textContent = 'A conexão da pasta é feita uma vez no computador.';
      connection('Navegador sem suporte à pasta', true);
    } else if (!state.store && isCloud) {
      $('primary-label').textContent = 'CONECTAR COMPUTADOR';
      $('instruction').textContent = 'Digite o código de 6 dígitos para conectar este computador à central de etiquetas.';
      $('print-hint').textContent = 'Depois de conectar, basta abrir esta tela para imprimir os arquivos enviados.';
      connection('Computador ainda não conectado', true);
    } else if (!state.store) {
      $('primary-label').textContent = state.connecting ? 'CONECTANDO…' : 'CONECTAR PASTA';
      $('instruction').textContent = 'Na primeira vez, escolha a pasta de etiquetas que foi compartilhada com a DURVEX.';
      $('print-hint').textContent = 'Essa configuração é feita uma vez por quem prepara os pedidos.';
      connection('Pasta ainda não conectada', true);
    } else {
      $('primary-label').textContent = ready.length ? 'IMPRIMIR TUDO' : 'NENHUM ARQUIVO NOVO';
      $('instruction').textContent = ready.length ? 'Confira o papel na impressora e aperte o botão abaixo.' : isCloud ? 'Os próximos arquivos aparecem aqui quando forem enviados à central online.' : 'Os próximos arquivos aparecem aqui quando a pasta sincronizar.';
      $('print-hint').textContent = directShortcut ? 'Aperte uma vez e aguarde. A impressão direta depende do atalho do Chrome configurado.' : 'Se o navegador abrir uma janela, confirme em “Imprimir”.';
      connection(isCloud ? 'Conectado à central online' : `Pasta conectada · ${state.handle.name}`);
    }
    const reviewable = state.jobs.some(job => ['print_requested', 'uncertain', 'failed', 'submitted'].includes(job.status));
    $('help-print').hidden = !reviewable && !state.lastPrepared;
    $('retry-last').hidden = isCloud || !state.lastPrepared;
    $('choose-folder').hidden = isCloud;
    $('folder-name').textContent = isCloud ? 'Este computador recebe os PDFs pela central online.' : state.handle ? `Pasta: ${state.handle.name}` : 'Nenhuma pasta conectada.';
  }

  async function refresh() {
    if (!state.store || state.busy) return;
    const current = state.store;
    try {
      if (Date.now() - state.lastHeartbeat > 30000 && typeof current.browserHeartbeat === 'function') { await current.browserHeartbeat(); state.lastHeartbeat = Date.now(); }
      const result = await current.listJobs();
      if (state.store !== current) return;
      state.jobs = result.jobs || [];
      if (result.transportError) setError(String(result.transportError), isCloud ? 'A conexão precisa de atenção.' : 'A pasta precisa de atenção.', 'folder');
      else if ($('error').dataset.kind === 'folder') $('error').hidden = true;
      render();
    } catch (error) {
      if (error.name === 'NotAllowedError' || error.name === 'SecurityError' || error.code === 'folder_permission_denied' || isCloud && [401, 403].includes(error.status)) { state.store = null; state.jobs = []; render(); }
      setError(error.message || (isCloud ? 'Confira a internet e tente novamente.' : 'Confira o acesso à pasta e tente novamente.'), isCloud ? 'Confira a conexão com a central.' : 'Confira a pasta de etiquetas.', 'folder');
      connection(isCloud ? 'Central sem conexão recente' : 'Confira o acesso à pasta', true);
    }
  }

  async function activate(handle) {
    if (typeof window.DurvexFolderStore !== 'function') throw new Error('Não foi possível carregar a fila. Atualize esta página.');
    const store = new window.DurvexFolderStore(handle, { existingOnly: true });
    await store.init();
    state.handle = handle; state.store = store; state.lastHeartbeat = 0; state.jobs = [];
    $('error').hidden = true;
    await refresh();
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(() => { if (!document.hidden) refresh(); }, 30000);
  }

  async function activateCloud(existingStore, alreadyInitialized = false) {
    if (typeof window.DurvexCloudStore !== 'function') throw new Error('Não foi possível carregar a central online. Atualize esta página.');
    const store = existingStore || new window.DurvexCloudStore();
    if (!alreadyInitialized) await store.init();
    state.store = store; state.handle = null; state.jobs = []; state.lastHeartbeat = 0;
    $('error').hidden = true;
    await refresh();
    if (state.timer) clearInterval(state.timer);
    state.timer = setInterval(() => { if (!document.hidden) refresh(); }, 30000);
  }

  async function connectCloud(event) {
    event.preventDefault();
    if (!isCloud || state.connecting || state.busy) return;
    const code = $('operator-code').value.replace(/\D/g, '');
    if (!/^\d{6}$/.test(code)) return setError('Digite o código de 6 dígitos gerado na central.');
    state.connecting = true; $('operator-submit').disabled = true; $('error').hidden = true;
    try {
      if (typeof window.DurvexCloudStore !== 'function') throw new Error('A central online não carregou. Atualize esta página.');
      const store = new window.DurvexCloudStore();
      await store.pair(code);
      await activateCloud(store, true);
      $('operator-code').value = '';
    } catch (error) { setError(error.message || 'Não foi possível conectar. Confira o código e a internet.'); }
    finally { state.connecting = false; $('operator-submit').disabled = false; render(); }
  }

  async function chooseFolder(forceNew = false) {
    if (isCloud) return;
    if (state.busy || state.connecting || !supported()) return;
    state.connecting = true;
    $('error').hidden = true;
    try {
      let handle;
      if (!forceNew && state.handle && typeof state.handle.requestPermission === 'function') {
        // Called in the user click before any other asynchronous operation.
        if (await state.handle.requestPermission({ mode: 'readwrite' }) !== 'granted') throw new Error('O acesso à pasta não foi autorizado. Em Configurações, escolha novamente a pasta de etiquetas.');
        handle = state.handle;
      } else {
        const picking = window.showDirectoryPicker({ mode: 'readwrite', id: 'durvex-etiquetas', startIn: 'documents' });
        handle = await picking;
      }
      await activate(handle);
      try { await savedHandle('put', handle); } catch { setError('Pasta conectada nesta abertura. Na próxima vez, pode ser necessário escolher a pasta novamente.', 'O navegador não conseguiu lembrar o acesso.'); }
      $('settings-dialog').close();
    } catch (error) {
      if (error.name !== 'AbortError') setError(error.message || 'Escolha a pasta compartilhada que já foi preparada na central.', 'Não foi possível conectar a pasta.');
    } finally { state.connecting = false; render(); }
  }

  async function mergePrepared(prepared) {
    if (!window.PDFLib?.PDFDocument || !window.crypto?.subtle) throw new Error('O navegador não conseguiu carregar a conferência dos PDFs. Atualize esta página.');
    const merged = await window.PDFLib.PDFDocument.create();
    let bytesTotal = 0, pagesTotal = 0;
    for (const job of prepared.jobs) {
      const bytes = job.bytes instanceof Uint8Array ? job.bytes : new Uint8Array(job.bytes);
      bytesTotal += bytes.byteLength;
      if (bytesTotal > MAX_BATCH_BYTES) throw new Error('O envio passa de 40 MB. Peça para dividir os arquivos em lotes menores.');
      const digest = [...new Uint8Array(await window.crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
      if (digest !== job.sha256) throw new Error('Um PDF mudou durante a preparação. A impressão foi interrompida para conferência.');
      const document = await window.PDFLib.PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false });
      const pages = document.getPages();
      if (!pages.length || pagesTotal + pages.length > MAX_BATCH_PAGES) throw new Error('O envio passa de 500 páginas. Peça para dividir a fila.');
      for (const page of pages) {
        const size = page.getSize();
        if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || Math.abs(size.width - 100 * 72 / 25.4) > 3 || Math.abs(size.height - 150 * 72 / 25.4) > 3) throw new Error('Um arquivo não está no formato de etiqueta 100 × 150 mm. Peça o PDF correto na central.');
      }
      const copied = await merged.copyPages(document, document.getPageIndices());
      for (const page of copied) merged.addPage(page);
      pagesTotal += pages.length;
    }
    if (!pagesTotal) throw new Error('Não há etiquetas neste envio.');
    merged.catalog.set(window.PDFLib.PDFName.of('ViewerPreferences'), merged.context.obj({ PrintScaling: 'None', Duplex: 'Simplex', NumCopies: 1 }));
    const result = await merged.save({ useObjectStreams: true, addDefaultPage: false });
    if (result.byteLength > MAX_BATCH_BYTES) throw new Error('O PDF final passa de 40 MB. Peça para dividir a fila antes de imprimir.');
    return { bytes: result, pages: pagesTotal };
  }

  function base64(bytes) {
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 0x8000) chunks.push(String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.length, offset + 0x8000))));
    return window.btoa(chunks.join(''));
  }

  async function printAll() {
    if (state.busy || state.connecting) return;
    if (!state.store) { if (!isCloud) return chooseFolder(false); return; }
    if (typeof window.printJS !== 'function') return setError('A impressão não carregou. Atualize esta página e tente novamente.');
    state.busy = true;
    $('error').hidden = true; $('result').hidden = true;
    render();
    const store = state.store;
    let prepared;
    let settled = false;
    let watchdog;
    const conclude = async (status, error) => {
      if (settled) return;
      settled = true;
      if (watchdog) clearTimeout(watchdog);
      try {
        if (prepared?.jobs?.length) await store.finishBrowserPrints(prepared, { status, error: error ? String(error.message || error) : undefined });
        if (status === 'print_requested') {
          state.lastPrepared = prepared;
          $('result-title').textContent = 'Impressão solicitada ao navegador.';
          $('result-detail').textContent = 'Confira se as etiquetas saíram da Knup. O site não confirma a saída do papel nem a postagem dos pacotes.';
          $('result').hidden = false;
        } else setError(error?.message || String(error || 'Confira a janela de impressão e o papel antes de repetir.'), 'Confira esta impressão antes de repetir.');
      } catch (recordError) {
        setError(isCloud ? 'A impressão pode ter sido solicitada, mas o registro não foi confirmado na central. Confira o papel antes de liberar outra tentativa.' : 'A impressão pode ter sido solicitada, mas o registro não foi confirmado na pasta. Confira o papel antes de liberar outra tentativa.', 'Confira a impressão e a conexão.');
      } finally {
        state.busy = false;
        await refresh();
        render();
      }
    };
    try {
      prepared = await store.prepareBrowserPrint();
      if (!prepared.jobs.length) { state.busy = false; await refresh(); render(); return; }
      const merged = await mergePrepared(prepared);
      const encoded = base64(merged.bytes);
      watchdog = setTimeout(() => conclude('uncertain', new Error('A janela de impressão ficou aberta ou não respondeu. Confira o navegador e o papel antes de repetir.')), 300000);
      window.printJS({ printable: encoded, type: 'pdf', base64: true, showModal: false, frameId: `durvex-${String(prepared.requestId).replace(/[^a-zA-Z0-9_-]/g, '')}`, onError: error => { void conclude('uncertain', error); }, onLoadingEnd: () => { void conclude('print_requested'); }, onPrintDialogClose: () => { void conclude('print_requested'); }, onIncompatibleBrowser: () => { void conclude('uncertain', new Error('Abra a tela no Chrome ou Edge do computador da impressora.')); } });
    } catch (error) {
      if (prepared?.jobs?.length) await conclude('uncertain', error);
      else { state.busy = false; setError(error.message || (isCloud ? 'Não foi possível preparar as etiquetas. Confira a internet e tente novamente.' : 'Não foi possível preparar as etiquetas. Confira a pasta e tente novamente.')); await refresh(); render(); }
    }
  }

  async function retryLast() {
    if (isCloud) return;
    if (state.busy || !state.store || !state.lastPrepared) return;
    if (!window.confirm('Confira o papel que já saiu da impressora. Repetir este envio pode gerar etiquetas duplicadas. Quer liberar novamente os mesmos arquivos?')) return;
    $('retry-last').disabled = true;
    try {
      for (const job of [...state.lastPrepared.jobs]) {
        await state.store.requeue(job.id, { confirmReprint: true });
        state.lastPrepared.jobs = state.lastPrepared.jobs.filter(value => value.id !== job.id);
      }
      state.lastPrepared = null;
      $('help-dialog').close(); $('result').hidden = true;
      await refresh();
      $('print-all').focus();
    } catch (error) { setError(error.message || 'Não foi possível liberar a reimpressão. Peça ajuda a quem preparou os arquivos.'); }
    finally { $('retry-last').disabled = false; render(); }
  }

  async function initialize() {
    $('print-all').addEventListener('click', printAll);
    $('choose-folder').addEventListener('click', () => chooseFolder(true));
    $('settings-open').addEventListener('click', () => $('settings-dialog').showModal());
    $('help-print').addEventListener('click', () => $('help-dialog').showModal());
    $('retry-last').addEventListener('click', retryLast);
    $('operator-connect').addEventListener('submit', connectCloud);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
    window.addEventListener('online', refresh);
    window.addEventListener('beforeunload', event => { if (state.busy) { event.preventDefault(); event.returnValue = ''; } });
    if (!supported()) { render(); return; }
    if (isCloud) {
      $('choose-folder').hidden = true;
      try { await activateCloud(); } catch (error) { if (![401, 403].includes(error.status)) setError(error.message || 'Confira a internet e atualize esta página.'); }
      render();
      return;
    }
    $('connection-step').textContent = 'Conecte a pasta compartilhada já preparada na central.';
    try {
      const handle = await savedHandle('get');
      state.handle = handle;
      if (handle && typeof handle.queryPermission === 'function' && await handle.queryPermission({ mode: 'readwrite' }) === 'granted') await activate(handle);
    } catch (error) { if (state.handle) setError(error.message || 'Reconecte a pasta de etiquetas para continuar.'); }
    render();
  }

  initialize();
})();
