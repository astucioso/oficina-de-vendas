import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import test from 'node:test';

const require = createRequire(import.meta.url);
const PDFLib = require('../vendor/pdf-lib.cjs');
const html = await readFile(new URL('../public/imprimir/index.html', import.meta.url), 'utf8');
const source = await readFile(new URL('../public/imprimir/station.js', import.meta.url), 'utf8');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

class Element {
  constructor() { this.hidden = false; this.disabled = false; this.textContent = ''; this.dataset = {}; this.handlers = {}; this.children = []; this.lastChild = { textContent: '' }; this.classList = { toggle() {} }; }
  addEventListener(name, callback) { this.handlers[name] = callback; }
  replaceChildren() { this.children = []; }
  appendChild(child) { this.children.push(child); }
  close() {}
  showModal() {}
  focus() {}
}

async function loadStation(printImplementation = () => {}, { cloudMode = false, cloudAuthenticated = false, now = null } = {}) {
  const ClockDate = now ? class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return Date.parse(now); } } : Date;
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match => [match[1], new Element()]));
  const timers = [];
  const cloudCalls = [];
  class FakeCloudStore {
    async init() { cloudCalls.push('session'); if (!cloudAuthenticated) throw Object.assign(new Error('Connect this computer'), { status: 401 }); return this; }
    async pair(code) { cloudCalls.push(`pair:${code}`); cloudAuthenticated = true; return { authenticated: true }; }
    async listJobs() { return { jobs: [] }; }
    async browserHeartbeat() { cloudCalls.push('heartbeat'); }
  }
  const context = vm.createContext({
    console, Date: ClockDate, Intl, URLSearchParams, Uint8Array, ArrayBuffer,
    location: { search: '?direto=1' },
    setInterval() { return 1; }, clearInterval() {},
    setTimeout(callback, delay) { timers.push({ callback, delay }); return timers.length; }, clearTimeout() {},
    document: { hidden: false, getElementById(id) { assert.ok(elements.has(id), `Missing station element #${id}`); return elements.get(id); }, createElement() { return new Element(); }, addEventListener() {} },
    window: { DURVEX_CLOUD_MODE: cloudMode, fetch: async () => { throw new Error('Unexpected direct station fetch'); }, DurvexCloudStore: FakeCloudStore, crypto: webcrypto, PDFLib, showDirectoryPicker: async () => { cloudCalls.push('folder-picker'); return { name: 'DURVEX' }; }, isSecureContext: true, confirm() { return true; }, addEventListener() {}, btoa(value) { return Buffer.from(value, 'binary').toString('base64'); }, printJS: printImplementation },
  });
  const modified = source.replace(/  initialize\(\);\s*\}\)\(\);\s*$/, '  globalThis.__test={state,mergePrepared,printAll,printJob,refresh,retryLast,render,readyJobs};globalThis.__done=initialize();\n})();');
  assert.notEqual(modified, source);
  vm.runInContext(modified, context, { filename: 'station.js' });
  await context.__done;
  return { api: context.__test, elements, timers, context, cloudCalls };
}

async function pdf(text, width = 100, height = 150) {
  const doc = await PDFLib.PDFDocument.create();
  doc.addPage([width * 72 / 25.4, height * 72 / 25.4]).drawText(text);
  return doc.save();
}

async function preparedBatch() {
  const originals = [await pdf('TEST LABEL A'), await pdf('TEST LABEL B')];
  return { requestId: '00000000-0000-4000-8000-000000000001', jobs: originals.map((bytes, i) => ({ id: `job-${i}`, attemptId: `attempt-${i}`, title: `Label ${i}`, filename: `label-${i}.pdf`, bytes, sha256: digest(bytes), dueAt: new Date().toISOString() })) };
}

function connectMock(api, prepared) {
  const calls = [];
  const jobs = prepared.jobs.map(job => ({ ...job, status: 'pending' }));
  api.state.handle = { name: 'DURVEX' };
  api.state.jobs = jobs;
  api.state.store = {
    async browserHeartbeat() {},
    async listJobs() { return { jobs }; },
    async prepareBrowserPrint() { calls.push('prepare'); return prepared; },
    async finishBrowserPrints(value, result) { calls.push(result.status); jobs.forEach(job => { job.status = result.status; }); return { jobs }; },
    async requeue(id) { calls.push(`retry:${id}`); return { id }; },
  };
  return calls;
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('operator page uses the real PDF printing path and explains the one-computer boundary', () => {
  assert.match(html, /src="\.\.\/print.min.js"/);
  assert.match(html, /id="print-all"/);
  assert.ok(!html.includes('download-station'));
  assert.match(html, /Use somente este computador/);
  assert.ok(!/\b(?:href|src)="\//.test(html));
});

test('merge preserves page geometry and original files, and requests no scaling and one copy', async () => {
  const { api } = await loadStation();
  const prepared = await preparedBatch();
  const hashes = prepared.jobs.map(job => digest(job.bytes));
  const merged = await api.mergePrepared(prepared);
  const result = await PDFLib.PDFDocument.load(merged.bytes);
  assert.equal(result.getPageCount(), 2);
  result.getPages().forEach(page => { assert.ok(Math.abs(page.getSize().width - 100 * 72 / 25.4) < 0.001); assert.ok(Math.abs(page.getSize().height - 150 * 72 / 25.4) < 0.001); });
  const preferences = result.catalog.lookup(PDFLib.PDFName.of('ViewerPreferences'));
  assert.equal(preferences.get(PDFLib.PDFName.of('PrintScaling')).toString(), '/None');
  assert.equal(preferences.get(PDFLib.PDFName.of('NumCopies')).toString(), '1');
  assert.deepEqual(prepared.jobs.map(job => digest(job.bytes)), hashes);
});

test('one click books the batch before printing and duplicate callbacks never mark physical printing', async () => {
  let printCalls = 0;
  let options;
  const { api, timers } = await loadStation(value => { printCalls += 1; options = value; value.onLoadingEnd(); value.onPrintDialogClose(); });
  const prepared = await preparedBatch();
  const calls = connectMock(api, prepared);
  const first = api.printAll();
  const second = api.printAll();
  await Promise.all([first, second]);
  await settle();
  assert.equal(printCalls, 1);
  assert.deepEqual(calls, ['prepare', 'print_requested']);
  assert.equal(options.type, 'pdf');
  assert.equal(options.base64, true);
  assert.ok(options.printable.startsWith('JVBER'));
  assert.ok(timers.some(timer => timer.delay === 300000));
  assert.ok(!calls.includes('submitted'));
});

test('tomorrow at 13h is visible and printable now without being treated as a release time', async () => {
  let printCalls = 0;
  const { api, elements } = await loadStation(options => { printCalls += 1; options.onLoadingEnd(); }, { cloudMode: true, cloudAuthenticated: true, now: '2026-12-01T12:00:00.000Z' });
  const prepared = await preparedBatch();
  prepared.jobs[0].dueAt = '2026-12-02T16:00:00.000Z';
  prepared.jobs[1].dueAt = '2026-12-04T16:00:00.000Z';
  prepared.jobs = [prepared.jobs[0]];
  const calls = connectMock(api, prepared);
  api.state.jobs.reverse();
  api.render();
  assert.equal(elements.get('count').textContent, 1);
  assert.equal(elements.get('print-all').disabled, false);
  assert.equal(elements.get('primary-label').textContent, 'IMPRIMIR ARQUIVO');
  assert.equal(elements.get('deadline').textContent, 'Prazo de postagem: amanhã até 13:00. Você já pode imprimir.');
  assert.deepEqual(Array.from(api.readyJobs(), job => job.id), ['job-0']);
  await api.printAll();
  await settle();
  assert.equal(printCalls, 1, 'The stub receives a real merged PDF; no Windows printer is invoked by this test');
  assert.deepEqual(calls, ['prepare', 'print_requested']);
});

test('operator deadlines show the full date for a later day and keep the São Paulo time', async () => {
  const { api, elements } = await loadStation(() => {}, { cloudMode: true, cloudAuthenticated: true, now: '2026-12-01T12:00:00.000Z' });
  const prepared = await preparedBatch();
  prepared.jobs.forEach(job => { job.dueAt = '2026-12-04T16:00:00.000Z'; });
  connectMock(api, prepared);
  api.render();
  assert.equal(elements.get('deadline').textContent, 'Prazo de postagem: 04/12/2026 até 13:00. Você já pode imprimir.');
  assert.equal(elements.get('print-all').disabled, false);
});

test('an error cannot be overwritten by the PrintJS cleanup callback', async () => {
  const { api, elements } = await loadStation(options => { options.onError(new Error('Printer dialog failed')); options.onLoadingEnd(); });
  const prepared = await preparedBatch();
  const calls = connectMock(api, prepared);
  await api.printAll();
  await settle();
  assert.deepEqual(calls, ['prepare', 'uncertain']);
  assert.equal(elements.get('error').hidden, false);
  assert.equal(api.state.busy, false);
});

test('a changed PDF never reaches PrintJS and remains blocked for manual review', async () => {
  let prints = 0;
  const { api } = await loadStation(() => { prints += 1; });
  const prepared = await preparedBatch();
  prepared.jobs[0].sha256 = '0'.repeat(64);
  const calls = connectMock(api, prepared);
  await api.printAll();
  assert.equal(prints, 0);
  assert.deepEqual(calls, ['prepare', 'uncertain']);
});

test('wrapped folder permission errors allow reconnecting instead of leaving a stuck print button', async () => {
  const { api, elements } = await loadStation();
  const prepared = await preparedBatch();
  connectMock(api, prepared);
  api.state.store.listJobs = async () => { throw Object.assign(new Error('Permission lost'), { code: 'folder_permission_denied' }); };
  await api.refresh();
  assert.equal(api.state.store, null);
  assert.equal(elements.get('primary-label').textContent, 'CONECTAR PASTA');
});

test('a partial requeue continues with the remaining files instead of duplicating successful retries', async () => {
  const { api } = await loadStation();
  const prepared = await preparedBatch();
  connectMock(api, prepared);
  api.state.lastPrepared = prepared;
  const calls = [];
  let failSecond = true;
  api.state.store.requeue = async id => { calls.push(id); if (id === 'job-1' && failSecond) throw new Error('Folder still syncing'); };
  await api.retryLast();
  assert.deepEqual(api.state.lastPrepared.jobs.map(job => job.id), ['job-1']);
  failSecond = false;
  await api.retryLast();
  assert.deepEqual(calls, ['job-0', 'job-1', 'job-1']);
  assert.equal(api.state.lastPrepared, null);
});

test('cloud operator connects with a code instead of selecting a folder', async () => {
  const { elements, cloudCalls, api } = await loadStation(() => {}, { cloudMode: true });
  assert.equal(elements.get('operator-connect').hidden, false);
  assert.equal(elements.get('print-all').hidden, true);
  assert.equal(elements.get('choose-folder').hidden, true);
  assert.ok(!cloudCalls.includes('folder-picker'));
  elements.get('operator-code').value = '123456';
  await elements.get('operator-connect').handlers.submit({ preventDefault() {} });
  assert.ok(cloudCalls.includes('pair:123456'));
  assert.equal(elements.get('operator-connect').hidden, true);
  assert.ok(api.state.store);
  assert.equal(elements.get('operator-code').value, '');
  assert.ok(!cloudCalls.includes('folder-picker'));
});

test('a remembered cloud session opens directly on the printing screen', async () => {
  const { elements, cloudCalls } = await loadStation(() => {}, { cloudMode: true, cloudAuthenticated: true });
  assert.equal(elements.get('operator-connect').hidden, true);
  assert.equal(elements.get('print-all').hidden, false);
  assert.ok(cloudCalls.includes('session'));
  assert.ok(!cloudCalls.includes('folder-picker'));
});

test('operator cloud mode does not offer an unauthorized requeue action', async () => {
  const { api, elements } = await loadStation(() => {}, { cloudMode: true, cloudAuthenticated: true });
  const prepared = await preparedBatch();
  connectMock(api, prepared);
  api.state.lastPrepared = prepared;
  api.render();
  assert.equal(elements.get('retry-last').hidden, true);
  await api.retryLast();
  assert.equal(api.state.lastPrepared, prepared);
});

test('requested files remain visible with an absolute deadline and a manual reprint button', async () => {
  const { api, elements } = await loadStation(() => {}, { cloudMode: true, cloudAuthenticated: true, now: '2026-12-01T12:00:00.000Z' });
  api.state.jobs = [
    { id: 'finished', title: 'Arquivo anterior', status: 'print_requested', dueAt: '2026-12-02T16:00:00.000Z', createdAt: '2026-12-01T12:00:00Z', purged: 0 },
    { id: 'deleted', title: 'Removido', status: 'print_requested', dueAt: '2026-12-02T16:00:00.000Z', createdAt: '2026-12-01T10:00:00Z', purged: 1 },
    { id: 'cancelled', title: 'Cancelado', status: 'cancelled', dueAt: '2026-12-02T16:00:00.000Z', createdAt: '2026-12-01T09:00:00Z', purged: 0 },
  ];
  api.render();
  assert.equal(elements.get('queue-details').hidden, false);
  assert.ok(!html.includes('<details id="queue-details"'), 'Files and dates cannot be collapsed');
  const cards = elements.get('file-list').children;
  assert.equal(cards.length, 1);
  assert.equal(cards[0].children[0].children[1].textContent, 'Prazo de postagem: 02/12/2026 (amanhã) até 13:00');
  assert.equal(cards[0].children[0].children[2].textContent, 'Impressão já solicitada');
  assert.equal(cards[0].children[1].textContent, 'REIMPRIMIR');
  api.state.jobs = [api.state.jobs[0]];
  api.render();
  assert.equal(elements.get('count').textContent, 1);
  assert.equal(elements.get('count-label').textContent, 'arquivo disponível para reimprimir');
  assert.equal(elements.get('queue-details').hidden, false);
  assert.equal(elements.get('file-list').children.length, 1);
  assert.equal(elements.get('print-all').disabled, true);
  assert.equal(elements.get('print-all').hidden, true);
  assert.equal(elements.get('print-hint').hidden, true);
  assert.equal(elements.get('next-step').hidden, true);
  assert.match(elements.get('instruction').textContent, /Aperte REIMPRIMIR no arquivo abaixo/);
});

test('every manual repeat identifies reprinting before PrintJS, uses explicit selection, and blocks double clicks', async () => {
  let printingOptions, printCalls = 0;
  const loaded = await loadStation(options => {
    printCalls += 1; printingOptions = options;
    assert.equal(loaded.elements.get('reprint-notice').hidden, false);
    assert.match(loaded.elements.get('reprint-file').textContent, /Arquivo anterior/);
    assert.equal(loaded.elements.get('primary-label').textContent, 'PREPARANDO REIMPRESSÃO…');
    assert.match(loaded.elements.get('instruction').textContent, /Preparando reimpressão/);
    assert.ok(loaded.elements.get('file-list').children.every(card => card.children[1]?.disabled !== false));
  }, { cloudMode: true, cloudAuthenticated: true });
  const { api, elements } = loaded;
  const prepared = await preparedBatch(); prepared.jobs = [prepared.jobs[0]];
  prepared.jobs[0].title = 'Arquivo anterior';
  const requests = [], attempts = [];
  let jobs = [{ ...prepared.jobs[0], status: 'print_requested', purged: 0 }];
  api.state.jobs = jobs;
  api.state.store = {
    async browserHeartbeat() {}, async listJobs() { return { jobs }; },
    async prepareBrowserPrint(options) {
      requests.push(JSON.parse(JSON.stringify(options)));
      const attempt = `manual-attempt-${requests.length}`; attempts.push(attempt);
      return { ...prepared, requestId: `request-${requests.length}`, jobs: [{ ...prepared.jobs[0], attemptId: attempt }] };
    },
    async finishBrowserPrints(value, result) { jobs = [{ ...jobs[0], status: result.status, attemptId: value.jobs[0].attemptId }]; return { jobs }; },
  };
  for (let repeat = 0; repeat < 3; repeat++) {
    api.render();
    const first = api.printJob('job-0');
    const doubleClick = api.printJob('job-0');
    await Promise.all([first, doubleClick]);
    assert.equal(printCalls, repeat + 1);
    printingOptions.onLoadingEnd();
    await settle();
    assert.equal(elements.get('result-title').textContent, 'Reimpressão solicitada ao navegador.');
    assert.equal(elements.get('reprint-notice').hidden, false);
    assert.equal(elements.get('file-list').children[0].children[1].textContent, 'REIMPRIMIR');
    assert.equal(api.state.busy, false);
  }
  assert.deepEqual(requests, Array.from({ length: 3 }, () => ({ jobIds: ['job-0'], reprint: true })));
  assert.equal(new Set(attempts).size, 3);
  await api.printAll();
  assert.equal(requests.length, 3, 'The big button must never repeat old files');
  assert.match(html, /Você está reimprimindo este arquivo/);
});

test('a new file prints individually without the reprint flag or a reprint notice', async () => {
  const { api, elements } = await loadStation(options => options.onLoadingEnd(), { cloudMode: true, cloudAuthenticated: true });
  const prepared = await preparedBatch(); const calls = connectMock(api, prepared); const selections = [];
  api.state.store.prepareBrowserPrint = async options => { selections.push(JSON.parse(JSON.stringify(options))); return { ...prepared, jobs: [prepared.jobs[1]] }; };
  await api.printJob('job-1'); await settle();
  assert.deepEqual(selections, [{ jobIds: ['job-1'] }]);
  assert.equal(elements.get('reprint-notice').hidden, true);
  assert.deepEqual(calls, ['print_requested']);
});

test('a stale multi-file response exposes only the latest current PDF', async () => {
  const { api, elements } = await loadStation(() => {}, { cloudMode: true, cloudAuthenticated: true });
  api.state.jobs = ['print_requested', 'uncertain', 'failed'].map((status, index) => ({ id: `previous-${index}`, title: `Arquivo ${index}`, status, dueAt: '2026-12-02T16:00:00.000Z', createdAt: `2026-12-01T1${index}:00:00Z`, purged: 0 }));
  api.render();
  assert.equal(elements.get('count').textContent, 1);
  assert.equal(elements.get('count-label').textContent, 'arquivo disponível para reimprimir');
  assert.equal(elements.get('print-all').hidden, true);
  assert.equal(elements.get('file-list').children.length, 1);
  assert.equal(elements.get('file-list').children[0].children[0].children[0].textContent, 'Arquivo 2');
  assert.ok(elements.get('file-list').children.every(card => card.children[1].textContent === 'REIMPRIMIR'));
  api.state.jobs.push({ id: 'new', title: 'Novo arquivo', status: 'pending', dueAt: '2026-12-03T16:00:00.000Z', createdAt: '2026-12-01T15:00:00Z', purged: 0 });
  api.render();
  assert.equal(elements.get('count').textContent, 1);
  assert.equal(elements.get('count-label').textContent, 'arquivo novo para imprimir');
  assert.equal(elements.get('print-all').hidden, false);
  assert.equal(elements.get('print-hint').hidden, false);
});

test('a pending file with print history remains a manual reprint and cannot enter the new-file batch', async () => {
  let printCalls = 0;
  const loaded = await loadStation(options => {
    printCalls++;
    assert.equal(loaded.elements.get('reprint-notice').hidden, false);
    assert.match(loaded.elements.get('instruction').textContent, /Preparando reimpressão/);
    options.onLoadingEnd();
  }, { cloudMode: true, cloudAuthenticated: true, now: '2026-12-01T12:00:00.000Z' });
  const { api, elements } = loaded;
  const prepared = await preparedBatch(); prepared.jobs = [{ ...prepared.jobs[0], hasPrintHistory: true, dueAt: '2026-12-02T16:00:00.000Z' }];
  connectMock(api, prepared);
  const selections = [];
  api.state.store.prepareBrowserPrint = async options => { selections.push(JSON.parse(JSON.stringify(options))); return prepared; };
  api.render();
  assert.equal(api.readyJobs().length, 0);
  assert.equal(elements.get('count').textContent, 1);
  assert.equal(elements.get('count-label').textContent, 'arquivo disponível para reimprimir');
  assert.equal(elements.get('print-all').hidden, true);
  assert.equal(elements.get('main-title').hidden, true, 'The date and reprint card take priority over the large introductory heading');
  const card = elements.get('file-list').children[0];
  assert.equal(card.children[1].textContent, 'REIMPRIMIR');
  assert.equal(card.children[0].children[1].textContent, 'Prazo de postagem: 02/12/2026 (amanhã) até 13:00');
  assert.match(card.children[0].children[2].textContent, /Tentativa anterior/);
  await api.printAll();
  assert.equal(selections.length, 0);
  await api.printJob('job-0'); await settle();
  assert.deepEqual(selections, [{ jobIds: ['job-0'], reprint: true }]);
  assert.equal(printCalls, 1);
  assert.equal(elements.get('result-title').textContent, 'Reimpressão solicitada ao navegador.');
});

test('a mixed queue sends explicit new-only identifiers even when an old attempt is pending again', async () => {
  const { api, elements } = await loadStation(options => options.onLoadingEnd(), { cloudMode: true, cloudAuthenticated: true });
  const prepared = await preparedBatch();
  prepared.jobs[0].hasPrintHistory = true;
  prepared.jobs[1].hasPrintHistory = false;
  connectMock(api, prepared);
  const selections = [];
  api.state.store.prepareBrowserPrint = async options => { selections.push(JSON.parse(JSON.stringify(options))); return { ...prepared, jobs: [prepared.jobs[1]] }; };
  api.render();
  assert.equal(elements.get('count').textContent, 1);
  assert.equal(elements.get('print-all').hidden, false);
  assert.equal(elements.get('file-list').children[0].children[1].textContent, 'IMPRIMIR');
  assert.equal(elements.get('file-list').children.length, 1);
  await api.printAll(); await settle();
  assert.deepEqual(selections, [{ jobIds: ['job-1'] }]);
  assert.equal(elements.get('reprint-notice').hidden, true);
});

test('a replacement detected while preparing refreshes the card without printing either PDF automatically', async () => {
  let prints = 0, reservations = 0;
  const { api, elements } = await loadStation(() => { prints++; }, { cloudMode: true, cloudAuthenticated: true });
  const prepared = await preparedBatch(); prepared.jobs = [prepared.jobs[0]];
  connectMock(api, prepared);
  api.state.jobs[0].status = 'print_requested';
  api.state.store.prepareBrowserPrint = async () => { reservations++; throw Object.assign(new Error('Arquivo substituído'), { code: 'file_replaced' }); };
  api.state.store.listJobs = async () => ({ jobs: [{ id: 'replacement', title: 'Novo PDF atual', filename: 'novo.pdf', dueAt: '2026-12-03T16:00:00Z', createdAt: '2026-12-01T15:00:00Z', status: 'pending', hasPrintHistory: false }] });
  await api.printJob('job-0');
  assert.equal(reservations, 1);
  assert.equal(prints, 0);
  assert.equal(api.state.busy, false);
  assert.equal(elements.get('reprint-notice').hidden, true);
  assert.equal(elements.get('file-list').children.length, 1);
  assert.equal(elements.get('file-list').children[0].children[0].children[0].textContent, 'Novo PDF atual');
  assert.equal(elements.get('primary-label').textContent, 'IMPRIMIR ARQUIVO');
  assert.match(elements.get('error-detail').textContent, /Confira a data e aperte o botão/);
  await api.printJob('job-0');
  assert.equal(reservations, 1, 'A stale card identity cannot accidentally select the new PDF');
});
