import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile, writeFile, mkdir, mkdtemp, readdir, stat, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';
import { inspectPdf } from '../tools/pdf-inspect.mjs';
import { signEnvelope, verifyEnvelope } from '../server/sync-folder.mjs';

const source = await readFile(new URL('../public/folder-store.js', import.meta.url), 'utf8');
const require = createRequire(import.meta.url);
const PDFLib = require('../vendor/pdf-lib.cjs');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const due = new Date(Date.now() - 3600000).toISOString();

function checkedName(value) {
  if (!value || /[\\/]/.test(value) || ['.', '..'].includes(value)) throw new Error('Adapter blocked an invalid child name.');
  return value;
}
function missing(error) {
  if (error.code === 'ENOENT') error.name = 'NotFoundError';
  return error;
}
export class TestDirectoryHandle {
  constructor(folder, events = []) { this.folder = folder; this.name = path.basename(folder); this.kind = 'directory'; this.events = events; }
  async getDirectoryHandle(name, options = {}) {
    const folder = path.join(this.folder, checkedName(name));
    if (options.create) await mkdir(folder, { recursive: true });
    try { if (!(await stat(folder)).isDirectory()) throw new Error('Not a directory.'); } catch (error) { throw missing(error); }
    return new TestDirectoryHandle(folder, this.events);
  }
  async getFileHandle(name, options = {}) {
    const filename = path.join(this.folder, checkedName(name));
    try { await stat(filename); }
    catch (error) { if (error.code === 'ENOENT' && options.create) await writeFile(filename, '', { flag: 'wx' }); else throw missing(error); }
    return new TestFileHandle(filename, this.events);
  }
  async removeEntry(name) { await rm(path.join(this.folder, checkedName(name))); this.events.push(`remove:${name}`); }
  async *entries() {
    const entries = await readdir(this.folder, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) yield [entry.name, new TestFileHandle(path.join(this.folder, entry.name), this.events)];
      else if (entry.isDirectory()) yield [entry.name, new TestDirectoryHandle(path.join(this.folder, entry.name), this.events)];
    }
  }
}
class TestFileHandle {
  constructor(filename, events) { this.filename = filename; this.name = path.basename(filename); this.kind = 'file'; this.events = events; }
  async getFile() {
    const filename = this.filename;
    let info; try { info = await stat(filename); } catch (error) { throw missing(error); }
    return { name: this.name, size: info.size, lastModified: info.mtimeMs,
      text: () => readFile(filename, 'utf8'),
      arrayBuffer: async () => { const buffer = await readFile(filename); return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength); },
    };
  }
  async createWritable() {
    let value = new Uint8Array(), closed = false;
    return {
      write: async input => { if (closed) throw new Error('closed'); value = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input); },
      close: async () => {
        if (closed) throw new Error('closed'); closed = true;
        const temporary = `${this.filename}.${randomUUID()}.tmp`;
        await writeFile(temporary, value); await rename(temporary, this.filename); this.events.push(`write:${this.name}`);
      },
      abort: async () => { closed = true; },
    };
  }
}

function locks() {
  const queues = new Map();
  return { request(name, options, callback) {
    assert.equal(options.mode, 'exclusive');
    const operation = (queues.get(name) || Promise.resolve()).then(callback, callback);
    queues.set(name, operation.catch(() => {})); return operation;
  } };
}
export function browserContext(options = {}) {
  let networkCalls = 0;
  const context = vm.createContext({
    TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, Date, Intl, console,
    crypto: webcrypto, atob, btoa,
    PDFLib: options.fallbackPdf ? PDFLib : undefined,
    navigator: { locks: options.locks || locks() },
    fetch() { networkCalls++; throw new Error('No network is allowed in the folder store.'); },
  });
  vm.runInContext(source, context, { filename: 'folder-store.js' });
  return { Store: context.DurvexFolderStore, context, get networkCalls() { return networkCalls; } };
}
async function pdf(text = 'Etiqueta sintética', size = [100 * 72 / 25.4, 150 * 72 / 25.4]) {
  const doc = await PDFLib.PDFDocument.create(); doc.addPage(size).drawText(text, { x: 10, y: 50, size: 10 });
  return new Uint8Array(await doc.save());
}
export async function fixture(t, options = {}) {
  const folder = await mkdtemp(path.join(tmpdir(), 'durvex-browser-store-'));
  const events = [], browser = browserContext(options), handle = new TestDirectoryHandle(folder, events);
  const store = new browser.Store(handle, options.fallbackPdf ? {} : { inspectPdf });
  await store.init();
  t.after(async () => {
    const resolved = path.resolve(folder);
    assert.ok(resolved.startsWith(path.resolve(tmpdir()) + path.sep + 'durvex-browser-store-'));
    await rm(resolved, { recursive: true, force: true });
  });
  const key = async () => Buffer.from((await readFile(path.join(folder, 'transport.key'), 'utf8')).trim(), 'base64');
  const manifest = async id => verifyEnvelope(JSON.parse(await readFile(path.join(folder, 'outbox', `${id}.json`), 'utf8')), await key());
  const receipt = async (job, status, extra = {}) => {
    const payload = { id: job.id, attemptId: job.attemptId, sha256: job.sha256, status, deviceName: 'Computador Osmir', updatedAt: new Date().toISOString(), error: null, ...extra };
    await writeFile(path.join(folder, 'receipts', `${job.id}.json`), JSON.stringify(signEnvelope(payload, await key())));
  };
  const upload = async (text = randomUUID()) => store.upload({ filename: 'etiquetas.pdf', title: 'Lote da manhã — João e Osmir', dueAt: due, bytes: await pdf(text) });
  return { folder, handle, events, browser, store, key, manifest, receipt, upload };
}

test('browser store has no Node Buffer or networking dependency', () => {
  assert.doesNotMatch(source, /\bBuffer\b|\brequire\s*\(|\bfetch\s*\(|XMLHttpRequest/);
  const browser = browserContext(); assert.equal(typeof browser.Store, 'function');
});

test('initialization creates a 32-byte key and preserves an existing key', async t => {
  const f = await fixture(t); assert.equal((await f.key()).length, 32);
  const original = await readFile(path.join(f.folder, 'transport.key'));
  await new f.browser.Store(f.handle, { inspectPdf }).init();
  assert.deepEqual(await readFile(path.join(f.folder, 'transport.key')), original);
  assert.deepEqual((await readdir(f.folder)).sort(), ['files', 'outbox', 'receipts', 'transport.key']);
});

test('an invalid existing transport key is never silently regenerated', async t => {
  const f = await fixture(t); const location = path.join(f.folder, 'transport.key');
  await writeFile(location, 'CHAVE INCOMPLETA');
  await assert.rejects(new f.browser.Store(f.handle, { inspectPdf }).init(), error => error.code === 'invalid_transport_key');
  assert.equal(await readFile(location, 'utf8'), 'CHAVE INCOMPLETA');
});

test('upload writes untouched PDF before a Node-verifiable Unicode HMAC manifest', async t => {
  const f = await fixture(t); const bytes = await pdf('Teste de integridade');
  const job = await f.store.upload({ filename: 'etiquetas-João.pdf', title: 'João — manhã cedrinho', dueAt: due, bytes });
  const packet = await f.manifest(job.id);
  assert.equal(packet.title, 'João — manhã cedrinho'); assert.equal(packet.filename, 'etiquetas-João.pdf');
  assert.equal(packet.pages, 1); assert.equal(packet.sha256, hash(bytes)); assert.equal(packet.file, `files/${job.id}.pdf`);
  assert.equal(job.status, 'pending'); assert.equal(job.printedAt, null); assert.match(packet.attemptId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(await readFile(path.join(f.folder, packet.file)), Buffer.from(bytes));
  assert.ok(f.events.indexOf(`write:${job.id}.pdf`) < f.events.indexOf(`write:${job.id}.json`));
  assert.equal(f.browser.networkCalls, 0);
});

test('real browser fallback parser refuses A4, landscape, mixed and malformed PDFs', async t => {
  const f = await fixture(t, { fallbackPdf: true });
  const input = bytes => ({ filename: 'etiqueta.pdf', title: 'Lote', dueAt: due, bytes });
  await assert.rejects(f.store.upload(input(await pdf('A4', [595.28, 841.89]))), error => error.code === 'PDF_BAD_LABEL_SIZE');
  await assert.rejects(f.store.upload(input(await pdf('Paisagem', [425.20, 283.46]))), error => error.code === 'PDF_BAD_LABEL_SIZE');
  const mixed = await PDFLib.PDFDocument.create(); mixed.addPage([283.46, 425.20]); mixed.addPage([595.28, 841.89]);
  await assert.rejects(f.store.upload(input(await mixed.save())), error => error.code === 'PDF_BAD_LABEL_SIZE');
  await assert.rejects(f.store.upload(input(new TextEncoder().encode('%PDF-1.4 arquivo sem estrutura, mas com %%EOF'))), error => error.code === 'PDF_INVALID');
  assert.equal((await f.store.listJobs()).jobs.length, 0);
  const job = await f.store.upload(input(await pdf('Correto'))); assert.equal(job.pages, 1);
});

test('an incomplete PDF and files above 20MiB are refused before publishing', async t => {
  const f = await fixture(t);
  await assert.rejects(f.store.upload({ filename: 'x.pdf', dueAt: due, bytes: new TextEncoder().encode('%PDF-1.4 arquivo incompleto sem marcador final') }), error => error.code === 'PDF_INVALID');
  await assert.rejects(f.store.upload({ filename: 'x.pdf', dueAt: due, bytes: new Uint8Array(20 * 1024 * 1024 + 1) }), error => error.code === 'too_large');
  assert.deepEqual(await readdir(path.join(f.folder, 'outbox')), []);
});

test('identical content cannot be uploaded twice even with another filename or after cancellation', async t => {
  const f = await fixture(t); const bytes = await pdf('O mesmo conteúdo');
  const first = await f.store.upload({ filename: 'primeiro.pdf', title: 'A', dueAt: due, bytes });
  await assert.rejects(f.store.upload({ filename: 'outro.pdf', title: 'B', dueAt: due, bytes }), error => error.code === 'duplicate_pdf' && error.jobId === first.id);
  await f.store.cancel(first.id);
  await assert.rejects(f.store.upload({ filename: 'de-novo.pdf', dueAt: due, bytes }), error => error.code === 'duplicate_pdf');
});

test('two tabs serialize uploads and do not create duplicate attempts', async t => {
  const f = await fixture(t); const other = new f.browser.Store(f.handle, { inspectPdf }); await other.init();
  const bytes = await pdf('Concorrente'); const input = { filename: 'lote.pdf', dueAt: due, bytes };
  const results = await Promise.allSettled([f.store.upload(input), other.upload(input)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'duplicate_pdf');
  assert.equal((await f.store.listJobs()).jobs.length, 1);
});

test('a PDF orphaned before its manifest is detected, not silently sent again', async t => {
  const f = await fixture(t); const bytes = await pdf('Envio interrompido');
  await writeFile(path.join(f.folder, 'files', `${randomUUID()}.pdf`), bytes);
  await assert.rejects(f.store.upload({ filename: 'lote.pdf', dueAt: due, bytes }), error => error.code === 'duplicate_pdf');
});

test('signed submitted receipt remains submitted and is never a physical print confirmation', async t => {
  const f = await fixture(t); const job = await f.upload(); await f.receipt(job, 'submitted');
  const result = await f.store.listJobs();
  assert.equal(result.jobs[0].status, 'submitted'); assert.equal(result.jobs[0].printedAt, null); assert.ok(result.jobs[0].submittedAt);
  assert.equal((await f.manifest(job.id)).status, 'cancelled');
  const writes = f.events.length;
  await f.store.listJobs(); assert.equal(f.events.length, writes);
  await f.receipt(job, 'printing');
  assert.equal((await f.store.listJobs()).jobs[0].status, 'submitted');
});

test('tampered receipts become uncertain, block automatic reuse and survive reload', async t => {
  const f = await fixture(t); const job = await f.upload(); await f.receipt(job, 'submitted');
  const location = path.join(f.folder, 'receipts', `${job.id}.json`);
  const envelope = JSON.parse(await readFile(location, 'utf8')); envelope.signatureHex = '0'.repeat(64); await writeFile(location, JSON.stringify(envelope));
  let result = await f.store.listJobs(); assert.equal(result.jobs[0].status, 'uncertain'); assert.ok(result.transportError);
  assert.equal((await f.manifest(job.id)).status, 'cancelled');
  const writes = f.events.length; await f.store.listJobs(); assert.equal(f.events.length, writes);
  const reopened = new f.browser.Store(f.handle, { inspectPdf }); await reopened.init();
  result = await reopened.listJobs(); assert.equal(result.jobs[0].status, 'uncertain');
  await assert.rejects(reopened.requeue(job.id, {}), error => error.code === 'confirm_reprint_required');
});

test('manual retry archives an invalid receipt before publishing a new attempt', async t => {
  const f = await fixture(t); const job = await f.upload();
  const location = path.join(f.folder, 'receipts', `${job.id}.json`), broken = '{"partially written":';
  await writeFile(location, broken); await f.store.listJobs();
  const next = await f.store.requeue(job.id, { confirmReprint: true });
  assert.notEqual(next.attemptId, job.attemptId); assert.equal(next.status, 'pending');
  await assert.rejects(readFile(location), error => error.code === 'ENOENT');
  const archived = await readdir(path.join(f.folder, 'receipts-archive')); assert.equal(archived.length, 1);
  assert.equal(await readFile(path.join(f.folder, 'receipts-archive', archived[0]), 'utf8'), broken);
  assert.equal((await f.store.listJobs()).jobs[0].status, 'pending');
});

test('retry of submitted needs confirmation and stale receipt cannot complete a new attempt', async t => {
  const f = await fixture(t); const job = await f.upload(); await f.receipt(job, 'submitted'); await f.store.listJobs();
  await assert.rejects(f.store.requeue(job.id), error => error.code === 'confirm_reprint_required');
  const next = await f.store.requeue(job.id, { confirmReprint: true });
  await f.receipt(job, 'submitted');
  const listed = (await f.store.listJobs()).jobs[0]; assert.equal(listed.status, 'pending'); assert.equal(listed.attemptId, next.attemptId);
});

test('retry checks original PDF integrity instead of silently sending altered bytes', async t => {
  const f = await fixture(t); const job = await f.upload(); await f.store.cancel(job.id);
  await writeFile(path.join(f.folder, 'files', `${job.id}.pdf`), await pdf('PDF alterado'));
  await assert.rejects(f.store.requeue(job.id), error => error.code === 'integrity_error');
});

test('cancel only accepts pending; a late printing receipt becomes uncertain', async t => {
  const f = await fixture(t); const job = await f.upload(); await f.store.cancel(job.id);
  await f.receipt(job, 'printing'); const listed = (await f.store.listJobs()).jobs[0];
  assert.equal(listed.status, 'uncertain'); assert.match(listed.error, /cancelamento/);
  await assert.rejects(f.store.cancel(job.id), error => error.code === 'not_pending');
});

test('partial manifests are ignored with attention and noncanonical namespaces are not trusted', async t => {
  const f = await fixture(t); await writeFile(path.join(f.folder, 'outbox', `${randomUUID()}.json`), '{"incomplete":');
  const job = await f.upload(); const good = await f.manifest(job.id);
  const badId = randomUUID(); await writeFile(path.join(f.folder, 'outbox', `${badId}.json`), JSON.stringify(signEnvelope({ ...good, id: badId, file: '../fora.pdf' }, await f.key())));
  const result = await f.store.listJobs(); assert.equal(result.jobs.length, 1); assert.ok(result.transportError);
  await assert.rejects(f.store.cancel('../fora'), error => error.code === 'not_found');
});

test('signed heartbeat is read without any remote request', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.folder, 'device.json'), JSON.stringify(signEnvelope({ name: 'PC Osmir', printer: 'Knup 100x150', lastSeenAt: new Date().toISOString() }, await f.key())));
  const result = await f.store.listJobs(); assert.equal(result.device.name, 'PC Osmir'); assert.equal(result.device.printer, 'Knup 100x150'); assert.equal(f.browser.networkCalls, 0);
});

test('operator existingOnly never creates a different key in an empty or incomplete synced folder', async t => {
  const f = await fixture(t);
  const empty = path.join(f.folder, 'ainda-sincronizando'); await mkdir(empty);
  const station = new f.browser.Store(new TestDirectoryHandle(empty), { existingOnly: true, inspectPdf });
  await assert.rejects(station.init(), error => error.code === 'folder_not_prepared');
  assert.deepEqual(await readdir(empty), []);
  await writeFile(path.join(empty, 'transport.key'), (await f.key()).toString('base64'));
  await assert.rejects(station.init(), error => error.code === 'folder_not_prepared');
  assert.deepEqual(await readdir(empty), ['transport.key']);
});

test('browser preparation preserves originals and claims the exact identities before printing', async t => {
  const f = await fixture(t); const first = await f.upload('Primeiro'); const second = await f.upload('Segundo');
  const prepared = await f.store.prepareBrowserPrint({ jobIds: [first.id, second.id] });
  assert.match(prepared.requestId, /^[a-f0-9-]{36}$/); assert.equal(prepared.jobs.length, 2);
  for (const item of prepared.jobs) {
    assert.equal(hash(item.bytes), item.sha256);
    assert.deepEqual(Buffer.from(item.bytes), await readFile(path.join(f.folder, 'files', `${item.id}.pdf`)));
    assert.equal(item.attemptId, [first, second].find(job => job.id === item.id).attemptId);
    const receipt = verifyEnvelope(JSON.parse(await readFile(path.join(f.folder, 'receipts', `${item.id}.json`), 'utf8')), await f.key());
    assert.equal(receipt.status, 'printing'); assert.equal(receipt.browserRequestId, prepared.requestId);
  }
  assert.ok((await f.store.listJobs()).jobs.every(job => job.status === 'printing'));
  await assert.rejects(f.store.cancel(first.id), error => error.code === 'not_pending');
});

test('two browser print clicks cannot claim the same attempt twice', async t => {
  const f = await fixture(t); const job = await f.upload();
  const other = new f.browser.Store(f.handle, { existingOnly: true, inspectPdf }); await other.init();
  const results = await Promise.allSettled([f.store.prepareBrowserPrint({}), other.prepareBrowserPrint({})]);
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 1);
  assert.equal(results.find(value => value.status === 'rejected').reason.code, 'print_in_progress');
  assert.equal((await f.manifest(job.id)).attemptId, job.attemptId);
});

test('all PDFs must pass integrity before any browser printing receipt is written', async t => {
  const f = await fixture(t); const first = await f.upload('Bom'); const second = await f.upload('Antes da alteração');
  await writeFile(path.join(f.folder, 'files', `${second.id}.pdf`), await pdf('Alteração indevida'));
  await assert.rejects(f.store.prepareBrowserPrint({ jobIds: [first.id, second.id] }), error => ['file_not_ready', 'integrity_error'].includes(error.code));
  assert.deepEqual(await readdir(path.join(f.folder, 'receipts')), []);
  assert.ok((await f.store.listJobs()).jobs.every(job => job.status === 'pending'));
});

test('browser result only records a print request, never spooler acceptance or physical printing', async t => {
  const f = await fixture(t); const job = await f.upload(); const prepared = await f.store.prepareBrowserPrint({});
  await assert.rejects(f.store.finishBrowserPrints(prepared, { status: 'submitted' }), error => error.code === 'invalid_result');
  const first = await f.store.finishBrowserPrints(prepared, { status: 'print_requested' });
  assert.equal(first.jobs[0].status, 'print_requested'); assert.equal(first.jobs[0].printedAt, null); assert.equal(first.jobs[0].submittedAt, null); assert.ok(first.jobs[0].requestedAt); assert.equal(first.jobs[0].updatedAt, first.jobs[0].requestedAt);
  const second = await f.store.finishBrowserPrints(prepared, { status: 'print_requested' });
  assert.equal(second.jobs[0].status, 'print_requested');
  assert.equal((await f.manifest(job.id)).status, 'cancelled');
  assert.equal((await f.store.prepareBrowserPrint({})).jobs.length, 0);
  await assert.rejects(f.store.requeue(job.id, {}), error => error.code === 'confirm_reprint_required');
  const next = await f.store.requeue(job.id, { confirmReprint: true }); assert.notEqual(next.attemptId, job.attemptId);
  await assert.rejects(f.store.finishBrowserPrints(prepared, { status: 'print_requested' }), error => error.code === 'attempt_mismatch');
});

test('a different browser request cannot acknowledge or finish another request', async t => {
  const f = await fixture(t); await f.upload(); const prepared = await f.store.prepareBrowserPrint({});
  await assert.rejects(f.store.finishBrowserPrints({ ...prepared, requestId: randomUUID() }, { status: 'print_requested' }), error => error.code === 'attempt_mismatch');
  assert.equal((await f.store.listJobs()).jobs[0].status, 'printing');
  await f.store.finishBrowserPrints(prepared, { status: 'uncertain', error: 'A janela de impressão não abriu.' });
  const current = (await f.store.listJobs()).jobs[0]; assert.equal(current.status, 'uncertain'); assert.match(current.error, /não abriu/);
  await assert.rejects(f.store.finishBrowserPrints(prepared, { status: 'print_requested' }), error => error.code === 'attempt_finished');
});

test('reload does not reprint; an abandoned browser print becomes uncertain only after five minutes', async t => {
  const f = await fixture(t); const job = await f.upload(); const prepared = await f.store.prepareBrowserPrint({});
  const reopened = new f.browser.Store(f.handle, { existingOnly: true, inspectPdf }); await reopened.init();
  assert.equal((await reopened.listJobs()).jobs[0].status, 'printing');
  const receiptFile = path.join(f.folder, 'receipts', `${job.id}.json`);
  const current = verifyEnvelope(JSON.parse(await readFile(receiptFile, 'utf8')), await f.key());
  await writeFile(receiptFile, JSON.stringify(signEnvelope({ ...current, updatedAt: new Date(Date.now() - 4 * 60000).toISOString() }, await f.key())));
  assert.equal((await reopened.listJobs()).jobs[0].status, 'printing');
  await writeFile(receiptFile, JSON.stringify(signEnvelope({ ...current, updatedAt: new Date(Date.now() - 5 * 60000 - 1000).toISOString() }, await f.key())));
  const listed = (await reopened.listJobs()).jobs[0]; assert.equal(listed.status, 'uncertain'); assert.match(listed.error, /cinco minutos/);
  assert.equal(listed.attemptId, prepared.jobs[0].attemptId);
  assert.equal((await reopened.prepareBrowserPrint({})).jobs.length, 0);
  await assert.rejects(reopened.requeue(job.id, {}), error => error.code === 'confirm_reprint_required');
});

test('browser queue makes every pending deadline immediately printable and orders by deadline', async t => {
  const f = await fixture(t); const past = await f.upload('Ontem');
  const future = await f.store.upload({ filename: 'futuro.pdf', dueAt: new Date(Date.now() + 72 * 3600000).toISOString(), bytes: await pdf('Futuro') });
  const prepared = await f.store.prepareBrowserPrint({}); assert.deepEqual(Array.from(prepared.jobs, job => job.id), [past.id, future.id]);
});

test('browser queue also accepts an explicit selection with a future deadline', async t => {
  const f = await fixture(t);
  const future = await f.store.upload({ filename: 'futuro.pdf', dueAt: new Date(Date.now() + 72 * 3600000).toISOString(), bytes: await pdf('Futuro') });
  const prepared = await f.store.prepareBrowserPrint({ jobIds: [future.id] });
  assert.deepEqual(Array.from(prepared.jobs, job => job.id), [future.id]);
});

test('an excessive merged batch is rejected before any claim', async t => {
  const f = await fixture(t);
  for (let fileIndex = 0; fileIndex < 2; fileIndex++) {
    const document = await PDFLib.PDFDocument.create();
    for (let page = 0; page < 251; page++) document.addPage([100 * 72 / 25.4, 150 * 72 / 25.4]);
    document.setTitle(`Lote-${fileIndex}`);
    await f.store.upload({ filename: `lote${fileIndex}.pdf`, dueAt: due, bytes: await document.save() });
  }
  await assert.rejects(f.store.prepareBrowserPrint({}), error => error.code === 'batch_too_large');
  assert.deepEqual(await readdir(path.join(f.folder, 'receipts')), []);
});

test('a failure while writing browser claims leaves affected files uncertain, never automatically pending', async t => {
  const f = await fixture(t); const one = await f.upload('Um'); const two = await f.upload('Dois');
  const receipts = f.store.directories.receipts, original = receipts.getFileHandle.bind(receipts); let fail = true;
  receipts.getFileHandle = async function (name, options) {
    const handle = await original(name, options);
    if (name === `${two.id}.json` && options && options.create && fail) { fail = false; throw new Error('Synthetic interrupted receipt write.'); }
    return handle;
  };
  await assert.rejects(f.store.prepareBrowserPrint({ jobIds: [one.id, two.id] }), error => error.code === 'prepare_failed');
  const listed = await f.store.listJobs(); assert.ok(listed.jobs.every(job => job.status === 'uncertain'));
});

test('operator browser heartbeat identifies a site, not a verified physical printer', async t => {
  const f = await fixture(t); await f.store.browserHeartbeat();
  const result = await f.store.listJobs(); assert.equal(result.device.name, 'Site da expedição'); assert.match(result.device.printer, /navegador/);
});
