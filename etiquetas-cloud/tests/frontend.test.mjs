import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');

class Element {
  constructor(id = '') {
    this.id = id;
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this.innerHTML = '';
    this.dataset = {};
    this.children = [];
    this.handlers = {};
    this.attributes = new Map();
    this.classes = new Set();
    this.classList = {
      add: (...items) => items.forEach((item) => this.classes.add(item)),
      remove: (...items) => items.forEach((item) => this.classes.delete(item)),
      toggle: (item, forced) => {
        const add = forced === undefined ? !this.classes.has(item) : forced;
        if (add) this.classes.add(item); else this.classes.delete(item);
      },
    };
  }
  addEventListener(name, callback) { this.handlers[name] = callback; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); }
  appendChild(child) { child.parentElement = this; this.children.push(child); }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((element) => element !== this); }
  get firstElementChild() { return this.children[0]; }
  focus() {}
  showModal() { this.open = true; }
}

async function loadUI(demo, { staticMode = false, cloudMode = false, directoryPicker = null, savedHandle = null, availableIndexedDB = false, sessionResult = { authenticated: false }, hash = '', now = null, server = null } = {}) {
  const ClockDate = now ? class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return Date.parse(now); } } : Date;
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  const elements = new Map(ids.map((id) => [id, new Element(id)]));
  elements.get('queue-filter').value = 'active';
  elements.get('due-time').value = '13:00';
  const navs = ['queue', 'history', 'device'].map((name) => { const element = new Element(); element.dataset.nav = name; return element; });
  const network = [];
  const folderCalls = [];
  const savedValues = new Map(savedHandle ? [['outbox', savedHandle]] : []);
  const fakeIndexedDB = {
    open() {
      const request = {};
      queueMicrotask(() => {
        request.result = {
          objectStoreNames: { contains() { return true; } },
          close() {},
          transaction() {
            const transaction = {};
            transaction.objectStore = () => {
              const run = (operation) => {
                const actionRequest = {};
                queueMicrotask(() => {
                  actionRequest.result = operation();
                  actionRequest.onsuccess?.();
                  queueMicrotask(() => transaction.oncomplete?.());
                });
                return actionRequest;
              };
              return { get(key) { return run(() => savedValues.get(key)); }, put(value, key) { return run(() => { savedValues.set(key, value); return key; }); }, delete(key) { return run(() => savedValues.delete(key)); } };
            };
            return transaction;
          },
        };
        request.onsuccess?.();
      });
      return request;
    },
  };
  class FakeFolderStore {
    constructor(handle) { this.handle = handle; folderCalls.push({ action: 'constructor', handle }); }
    async init() { folderCalls.push({ action: 'init' }); return this; }
    async listJobs() { folderCalls.push({ action: 'listJobs' }); return { jobs: [], device: null, transportError: null }; }
    async upload(job) { folderCalls.push({ action: 'upload', job }); return { ...job, id: 'private-job' }; }
    async cancel(id) { folderCalls.push({ action: 'cancel', id }); return { id, status: 'cancelled' }; }
    async requeue(id, options) { folderCalls.push({ action: 'requeue', id, options }); return { id, status: 'pending' }; }
  }
  const context = vm.createContext({
    console,
    Intl,
    Date: ClockDate,
    Headers,
    URLSearchParams,
    setTimeout() { return 1; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    location: { search: demo ? `?demo=${demo}` : '', hash, pathname: '/etiquetas/' },
    window: { DURVEX_CLOUD_MODE: cloudMode, DURVEX_STATIC_MODE: staticMode, history: { replaceState(...args) { network.push({ history: args }); } }, location: { replace(url) { network.push({ redirect: url }); } }, isSecureContext: true, showDirectoryPicker: directoryPicker || undefined, indexedDB: availableIndexedDB ? fakeIndexedDB : undefined, DurvexFolderStore: FakeFolderStore, innerWidth: 1440, confirm() { return false; }, addEventListener() {}, scrollTo() {} },
    navigator: { clipboard: { async writeText() {} } },
    document: {
      hidden: false,
      activeElement: null,
      getElementById(id) {
        if (!elements.has(id)) throw new Error(`Missing HTML element: ${id}`);
        return elements.get(id);
      },
      querySelectorAll(selector) { if (selector === '[data-nav]') return navs; throw new Error(`Unexpected selector: ${selector}`); },
      createElement() { return new Element(); },
      addEventListener() {},
    },
    async fetch(path, options = {}) {
      network.push({ path, options });
      if (server) return server(path, options);
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), async json() { if (path === '/api/session') return sessionResult; if (path === '/api/jobs') return { jobs: [], device: null }; if (path === '/api/transport') return { mode: 'cloud', configured: true }; return { authenticated: true, role: 'admin' }; } };
    },
  });
  const instrumented = source.replace(/  init\(\);\s*\}\)\(\);\s*$/, '  globalThis.__test = { state, api, escapeHTML, dueISO, saoPauloDate, formatBytes, jobRow, renderJobs, renderDevice, renderSelectedFiles, hasFolderTransport, getReadyJobs, addFiles }; globalThis.__done = init();\n})();');
  assert.notEqual(instrumented, source, 'Test harness must instrument the expected IIFE tail');
  vm.runInContext(instrumented, context, { filename: 'app.js' });
  await context.__done;
  return { context, elements, network, folderCalls, savedValues, api: context.__test };
}

test('all directly referenced controls exist in the HTML', () => {
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const referenced = [...source.matchAll(/\$\('([^']+)'\)/g)].map((match) => match[1]);
  for (const id of referenced) assert.ok(ids.has(id), `Missing #${id}`);
  assert.equal(ids.size, [...html.matchAll(/\bid="([^"]+)"/g)].length, 'HTML IDs must not repeat');
});

test('administrator demonstration renders without making API requests', async () => {
  const { elements, network } = await loadUI('admin');
  assert.equal(network.length, 0);
  assert.equal(elements.get('admin-view').hidden, false);
  assert.equal(elements.get('demo-banner').hidden, false);
  assert.equal(elements.get('pending-count').textContent, 3);
  assert.equal(elements.get('submitted-count').textContent, 2);
  assert.equal(elements.get('attention-count').textContent, 1);
  assert.match(elements.get('queue-list').innerHTML, /Pedidos de terça-feira/);
  assert.match(elements.get('history-list').innerHTML, /Primeiro envio da manhã/);
  assert.equal(elements.get('pair-button').hidden, true, 'Folder transport must not ask for an HTTP pairing code');
});

test('Osmir demonstration does not print or call an API when its main button is used', async () => {
  const { elements, network } = await loadUI('osmir');
  assert.equal(elements.get('osmir-view').hidden, false);
  assert.equal(elements.get('osmir-file-count').textContent, 3);
  elements.get('osmir-print').handlers.click();
  assert.equal(network.length, 0);
  assert.match(elements.get('toast-region').children[0].textContent, /Nenhum arquivo foi enviado à impressora/);
});

test('default application asks for a real session instead of showing demonstration data', async () => {
  const { elements, network, api } = await loadUI();
  assert.equal(network.length, 1);
  assert.equal(network[0].path, '/api/session');
  assert.equal(elements.get('login-view').hidden, false);
  assert.equal(api.state.jobs.length, 0);
});

test('filenames, titles and error text cannot inject HTML into the queue', async () => {
  const { api } = await loadUI('admin');
  const row = api.jobRow({ id: '" onmouseover="alert(1)', title: '<img src=x onerror=alert(1)>', filename: '<script>alert(1)</script>.pdf', bytes: 1000, dueAt: new Date().toISOString(), status: 'failed', error: '<iframe src=evil>' });
  assert.ok(!row.includes('<script>'));
  assert.ok(!row.includes('<iframe'));
  assert.ok(!row.includes('<img src=x'));
  assert.match(row, /&lt;script&gt;/);
  assert.match(row, /data-id="&quot; onmouseover=&quot;alert\(1\)"/);
});

test('13h is encoded in Brasília time even if the administrator uses another local timezone', async () => {
  const { api } = await loadUI('admin');
  assert.equal(api.dueISO('2026-12-01', '13:00'), '2026-12-01T16:00:00.000Z');
  assert.equal(api.saoPauloDate('2026-12-02T01:00:00.000Z'), '2026-12-01');
  assert.throws(() => api.dueISO('', '13:00'));
});

test('a future posting deadline is available immediately in the administrator queue', async () => {
  const { api, elements } = await loadUI('admin', { cloudMode: true, now: '2026-12-01T12:00:00.000Z' });
  api.state.jobs = [
    { id: 'future-later', title: 'Prazo mais distante', filename: 'depois.pdf', bytes: 1000, status: 'pending', dueAt: '2026-12-04T16:00:00.000Z', createdAt: '2026-12-01T11:00:00.000Z' },
    { id: 'already-requested', title: 'Solicitado antes', filename: 'antes.pdf', bytes: 1000, status: 'print_requested', dueAt: '2026-12-01T16:00:00.000Z', createdAt: '2026-12-01T11:00:00.000Z' },
    { id: 'future-tomorrow', title: 'Prazo de amanhã', filename: 'amanha.pdf', bytes: 1000, status: 'pending', dueAt: '2026-12-02T16:00:00.000Z', createdAt: '2026-12-01T11:00:00.000Z' },
  ];
  api.renderJobs();
  assert.deepEqual(Array.from(api.getReadyJobs(), job => job.id), ['future-tomorrow', 'future-later']);
  assert.equal(elements.get('pending-count').textContent, 2);
  assert.equal(elements.get('pending-caption').textContent, 'Disponíveis para imprimir agora');
  const queue = elements.get('queue-list').innerHTML;
  assert.ok(queue.indexOf('Prazo de amanhã') < queue.indexOf('Prazo mais distante'));
  assert.match(queue, /Amanhã até 13:00/);
  assert.ok(!queue.includes('Solicitado antes'));
});

test('all public interface and shortcut text uses the DURVEX name', async () => {
  const root = new URL('../public/', import.meta.url);
  async function inspect(folder) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const path = new URL(entry.name + (entry.isDirectory() ? '/' : ''), folder);
      if (entry.isDirectory()) await inspect(path);
      else if (/\.(?:html|js|ps1)$/i.test(entry.name)) assert.ok(!/madeireira/i.test(await readFile(path, 'utf8')), `Obsolete name in ${path.pathname}`);
    }
  }
  await inspect(root);
});

test('invalid and oversized files do not enter the selected upload list', async () => {
  const { api } = await loadUI('admin');
  for (const file of [
    { name: 'etiquetas.pdf', type: 'application/pdf', size: 10000, lastModified: 1 },
    { name: 'etiquetas.pdf', type: 'application/pdf', size: 10000, lastModified: 1 },
    { name: 'pagina.html', type: 'text/html', size: 10000, lastModified: 2 },
    { name: 'grande.pdf', type: 'application/pdf', size: 21 * 1024 * 1024, lastModified: 3 },
  ]) api.addFiles([file]);
  assert.equal(api.state.files.length, 1);
  assert.equal(api.state.files[0].name, 'etiquetas.pdf');
});

test('the picker and drop target accept only one PDF and never silently replace with a multi-file selection', async () => {
  const { api, elements, network } = await loadUI(undefined, { cloudMode: true });
  const first = { name: 'atual.pdf', type: 'application/pdf', size: 10000, lastModified: 1 };
  const second = { name: 'outro.pdf', type: 'application/pdf', size: 10000, lastModified: 2 };
  assert.ok(!/id="pdf-files"[^>]*\bmultiple\b/.test(html));
  api.addFiles([first]);
  elements.get('drop-zone').handlers.drop({ dataTransfer: { files: [first, second] }, preventDefault() {} });
  assert.equal(api.state.files.length, 1);
  assert.equal(api.state.files[0], first);
  assert.match(elements.get('toast-region').children.at(-1).textContent, /Escolha somente um PDF/);
  assert.equal(network.filter(call => call.path === '/api/jobs' && call.options.method === 'POST').length, 0);
  api.addFiles([second]);
  assert.equal(api.state.files.length, 1);
  assert.equal(api.state.files[0], second);
  assert.match(elements.get('upload-submit').innerHTML, /Enviar e substituir arquivo/);
  assert.match(html, /Novo PDF substitui o arquivo disponível na tela de impressão/);
});

test('two single uploads replace the displayed PDF and a failed replacement preserves the current one', async () => {
  let current = { id: 'original', title: 'Original', filename: 'original.pdf', status: 'pending', bytes: 1000, dueAt: '2026-12-02T16:00:00Z', createdAt: '2026-12-01T09:00:00Z' };
  let serial = 0;
  const response = (body, status = 200) => ({ ok: status < 400, status, headers: new Headers({ 'content-type': 'application/json' }), async json() { return body; } });
  const loaded = await loadUI(undefined, { cloudMode: true, now: '2026-12-01T12:00:00Z', server(path, options) {
    if (path === '/api/session') return response({ authenticated: true, role: 'admin' });
    if (path === '/api/transport') return response({ mode: 'cloud', configured: true });
    if (path === '/api/jobs' && options.method === 'POST') {
      if (options.body.name === 'invalido.pdf') return response({ error: 'PDF inválido', code: 'invalid_pdf' }, 422);
      serial++;
      current = { ...current, id: `new-${serial}`, filename: options.body.name, title: options.body.name, createdAt: `2026-12-01T1${serial}:00:00Z` };
      return response({ job: current }, 201);
    }
    if (path === '/api/jobs') return response({ jobs: [current], device: null });
    return response({});
  } });
  const { api, elements, network } = loaded;
  elements.get('due-date').value = '2026-12-02';
  for (const name of ['primeiro.pdf', 'segundo.pdf']) {
    api.addFiles([{ name, type: 'application/pdf', size: 1000, lastModified: serial + 1 }]);
    await elements.get('upload-form').handlers.submit({ preventDefault() {} });
    assert.equal(api.state.jobs.length, 1);
    assert.equal(api.state.jobs[0].filename, name);
    assert.equal(api.state.files.length, 0);
  }
  const beforeFailure = current;
  api.addFiles([{ name: 'invalido.pdf', type: 'application/pdf', size: 1000, lastModified: 9 }]);
  await elements.get('upload-form').handlers.submit({ preventDefault() {} });
  assert.equal(current, beforeFailure);
  assert.equal(api.state.jobs.length, 1);
  assert.equal(api.state.jobs[0].filename, 'segundo.pdf');
  assert.equal(api.state.files[0].name, 'invalido.pdf');
  assert.equal(network.filter(call => call.path === '/api/jobs' && call.options.method === 'POST').length, 3);
  assert.match(elements.get('queue-list').innerHTML, /segundo.pdf/);
  assert.ok(!elements.get('queue-list').innerHTML.includes('primeiro.pdf'));
});

test('transport failure is visible and never described as arrival at the madeireira', async () => {
  const { api, elements } = await loadUI('admin');
  api.state.transportError = 'Pasta inacessível';
  api.renderJobs();
  assert.equal(elements.get('attention-banner').hidden, false);
  assert.match(elements.get('attention-description').textContent, /envio à pasta não foi confirmado/);
  assert.match(elements.get('attention-description').textContent, /Pasta inacessível/);
});

test('first run uses folder setup even when the server defaults to unconfigured HTTP mode', async () => {
  const { api, elements } = await loadUI('admin');
  api.state.transport = { mode: 'http', configured: false };
  api.state.device = null;
  api.renderDevice();
  api.renderJobs();
  api.addFiles([{ name: 'etiquetas.pdf', type: 'application/pdf', size: 10000, lastModified: 1 }]);
  assert.equal(elements.get('pair-button').hidden, true);
  assert.equal(elements.get('folder-settings').hidden, false);
  assert.equal(elements.get('upload-submit').disabled, true);
  assert.match(elements.get('device-steps').innerHTML, /pasta compartilhada/);
  assert.ok(!elements.get('device-steps').innerHTML.includes('código de conexão'));
  assert.match(elements.get('attention-title').textContent, /Falta escolher a pasta de envio/);
});

test('an HTTP device does not enable uploads for the folder-only Windows application', async () => {
  const { api, elements } = await loadUI('admin');
  api.state.transport = { mode: 'http', configured: true };
  api.addFiles([{ name: 'etiquetas.pdf', type: 'application/pdf', size: 10000, lastModified: 1 }]);
  assert.equal(elements.get('upload-submit').disabled, true);
  api.state.transport = { mode: 'folder', configured: true, folderPath: 'C:\\OneDrive\\DURVEX' };
  api.renderSelectedFiles();
  assert.equal(elements.get('upload-submit').disabled, false);
});

test('upload handler refuses a missing shared folder without issuing a network upload', async () => {
  const { api, elements, network } = await loadUI();
  api.state.transport = { mode: 'http', configured: false };
  api.addFiles([{ name: 'etiquetas.pdf', type: 'application/pdf', size: 10000, lastModified: 1 }]);
  await elements.get('upload-form').handlers.submit({ preventDefault() {} });
  assert.equal(network.length, 1, 'Only the initial session request is allowed');
  assert.equal(elements.get('device-page').hidden, false);
  assert.match(elements.get('toast-region').children[0].textContent, /pasta compartilhada/);
});

test('GitHub Pages mode shows a folder connection instead of fake password authentication', async () => {
  const { elements, network } = await loadUI(undefined, { staticMode: true, directoryPicker: async () => ({ name: 'DURVEX' }) });
  assert.equal(network.length, 0);
  assert.equal(elements.get('login-view').hidden, false);
  assert.equal(elements.get('password-fields').hidden, true);
  assert.equal(elements.get('password').required, false);
  assert.equal(elements.get('password').disabled, true);
  assert.equal(elements.get('login-title').textContent, 'Conectar pasta de envio');
  assert.equal(elements.get('login-submit').disabled, false);
});

test('static folder picker is invoked within the click gesture, before any asynchronous operation', async () => {
  let inGesture = false;
  let pickerCalls = 0;
  const handle = { name: 'Etiquetas privadas' };
  const { elements, network, folderCalls, savedValues } = await loadUI(undefined, {
    staticMode: true,
    availableIndexedDB: true,
    directoryPicker(options) { assert.equal(inGesture, true); assert.equal(options.mode, 'readwrite'); pickerCalls += 1; return Promise.resolve(handle); },
  });
  inGesture = true;
  const submitted = elements.get('login-form').handlers.submit({ preventDefault() {} });
  inGesture = false;
  await submitted;
  assert.equal(pickerCalls, 1);
  assert.equal(network.length, 0);
  assert.equal(elements.get('admin-view').hidden, false);
  assert.equal(elements.get('folder-path').value, handle.name);
  assert.ok(folderCalls.some((call) => call.action === 'init'));
  assert.deepEqual([...savedValues.keys()], ['outbox']);
  assert.equal(savedValues.get('outbox'), handle, 'IndexedDB stores the granted handle, not a signing key or PDFs');
});

test('a saved directory with permission resumes silently, without opening the picker', async () => {
  let queryCalls = 0;
  const handle = { name: 'DURVEX privada', async queryPermission() { queryCalls += 1; return 'granted'; } };
  const { elements, network } = await loadUI(undefined, { staticMode: true, savedHandle: handle, availableIndexedDB: true, directoryPicker() { throw new Error('Picker must not open automatically'); } });
  assert.equal(network.length, 0);
  assert.equal(queryCalls, 1);
  assert.equal(elements.get('admin-view').hidden, false);
  assert.equal(elements.get('folder-path').value, handle.name);
});

test('a saved directory requiring permission waits for a user click', async () => {
  let requested = 0;
  let inGesture = false;
  const handle = { name: 'DURVEX', async queryPermission() { return 'prompt'; }, requestPermission() { assert.equal(inGesture, true); requested += 1; return Promise.resolve('granted'); } };
  const { elements, network } = await loadUI(undefined, { staticMode: true, savedHandle: handle, availableIndexedDB: true, directoryPicker() { throw new Error('Saved handle should be requested first'); } });
  assert.equal(requested, 0);
  assert.equal(elements.get('login-view').hidden, false);
  inGesture = true;
  const submitted = elements.get('login-form').handlers.submit({ preventDefault() {} });
  inGesture = false;
  await submitted;
  assert.equal(requested, 1);
  assert.equal(elements.get('admin-view').hidden, false);
  assert.equal(network.length, 0);
});

test('static mode upload, cancellation and confirmed requeue operate only on the chosen folder', async () => {
  const handle = { name: 'DURVEX', async queryPermission() { return 'granted'; } };
  const { api, network, folderCalls } = await loadUI(undefined, { staticMode: true, savedHandle: handle, availableIndexedDB: true, directoryPicker: async () => handle });
  const content = new TextEncoder().encode('%PDF-1.7 example');
  await api.api('/api/jobs', { method: 'POST', headers: { 'X-Filename': encodeURIComponent('etiquetas terça.pdf'), 'X-Title': encodeURIComponent('Envio terça'), 'X-Due-At': '2026-12-01T16:00:00.000Z' }, body: { async arrayBuffer() { return content.buffer; } } });
  await api.api('/api/jobs/private-job/cancel', { method: 'POST', json: {} });
  await api.api('/api/jobs/private-job/requeue', { method: 'POST', json: { confirmReprint: true } });
  assert.equal(network.length, 0);
  const upload = folderCalls.find((call) => call.action === 'upload').job;
  assert.equal(upload.filename, 'etiquetas terça.pdf');
  assert.equal(upload.title, 'Envio terça');
  assert.deepEqual([...upload.bytes], [...content]);
  assert.ok(folderCalls.some((call) => call.action === 'cancel' && call.id === 'private-job'));
  assert.equal(folderCalls.find((call) => call.action === 'requeue').options.confirmReprint, true);
  await assert.rejects(() => api.api('/api/unknown'), /pasta privada/);
  assert.equal(network.length, 0, 'Even an unsupported route must not fall back to a hosted /api request');
});

test('unsupported static browsers receive a clear Chrome or Edge instruction', async () => {
  const { elements, network } = await loadUI(undefined, { staticMode: true });
  assert.equal(elements.get('login-submit').disabled, true);
  assert.match(elements.get('login-error').textContent, /Chrome ou Edge do computador/);
  assert.equal(network.length, 0);
});

test('all page assets and internal navigation support the /oficina-de-vendas/etiquetas/ subpath', () => {
  assert.ok(!/\b(?:href|src)="\//.test(html), 'Internal resources cannot start at the domain root');
  const config = html.indexOf('src="./static-config.js"');
  const pdf = html.indexOf('src="./pdf-lib.min.js"');
  const folder = html.indexOf('src="./folder-store.js"');
  const app = html.indexOf('src="./app.js"');
  assert.ok(config < app && pdf < app && folder < app);
  assert.match(html, /href="\.\/imprimir\/"/);
  assert.ok(!html.includes('id="download-station"'), 'The user-facing flow must open the real printing website, not download a separate station app');
});

test('browser print requests are labeled honestly and can be explicitly requeued', async () => {
  const { api, elements } = await loadUI('admin');
  api.state.jobs = [{ id: 'browser-request', title: 'Impressão do site', filename: 'etiquetas.pdf', bytes: 1000, dueAt: new Date().toISOString(), createdAt: '2026-01-01T12:00:00Z', requestedAt: new Date().toISOString(), status: 'print_requested' }];
  api.renderJobs();
  assert.equal(elements.get('submitted-count').textContent, 1);
  assert.match(elements.get('history-list').innerHTML, /Solicitado ao navegador/);
  assert.match(elements.get('history-list').innerHTML, /Reimprimir/);
  assert.ok(!elements.get('history-list').innerHTML.includes('Enviado à impressora'));
});

test('cloud administrator uses real online authentication and never asks for a local folder', async () => {
  const { api, elements, savedValues } = await loadUI(undefined, { cloudMode: true, sessionResult: { authenticated: true, role: 'admin', setupRequired: false }, directoryPicker() { throw new Error('Cloud mode must not open a local folder'); }, availableIndexedDB: true });
  assert.equal(elements.get('admin-view').hidden, false);
  assert.equal(elements.get('folder-settings').hidden, true);
  assert.equal(elements.get('pair-button').hidden, false);
  assert.equal(api.state.transport.mode, 'cloud');
  assert.equal(api.state.folderStore, null);
  assert.equal(savedValues.size, 0);
  api.addFiles([{ name: 'online.pdf', type: 'application/pdf', size: 10000, lastModified: 1 }]);
  assert.equal(elements.get('upload-submit').disabled, false);
});

test('an operator session opening the administrator page is sent to the real printing page', async () => {
  const { network } = await loadUI(undefined, { cloudMode: true, sessionResult: { authenticated: true, role: 'operator', setupRequired: false } });
  assert.deepEqual(network.find(entry => entry.redirect), { redirect: './imprimir/' });
  assert.ok(!network.some(entry => entry.path === '/api/jobs'));
});

test('initial cloud setup without a private link does not expose a working password creation form', async () => {
  const { elements, network } = await loadUI(undefined, { cloudMode: true, sessionResult: { authenticated: false, setupRequired: true } });
  assert.equal(elements.get('password-fields').hidden, true);
  assert.equal(elements.get('login-submit').disabled, true);
  assert.match(elements.get('login-description').textContent, /link privado/);
  await elements.get('login-form').handlers.submit({ preventDefault() {} });
  assert.ok(!network.some(entry => entry.path === '/api/setup'));
});

test('private setup token is removed from the URL and used only in the explicit password creation request', async () => {
  const token = 'unit_test_token_'.repeat(4);
  const { elements, network, savedValues } = await loadUI(undefined, { cloudMode: true, hash: `#configurar=${token}`, sessionResult: { authenticated: false, setupRequired: true } });
  const history = network.find(entry => entry.history);
  assert.ok(history);
  assert.equal(history.history[2], '/etiquetas/');
  assert.equal(elements.get('login-title').textContent, 'Crie sua senha');
  assert.equal(elements.get('password').minLength, 12);
  assert.equal(elements.get('password-confirm').required, true);
  elements.get('password').value = 'unit-test-only-password';
  elements.get('password-confirm').value = 'unit-test-only-password';
  await elements.get('login-form').handlers.submit({ preventDefault() {} });
  const setup = network.find(entry => entry.path === '/api/setup');
  assert.ok(setup);
  assert.equal(JSON.parse(setup.options.body).token, token);
  assert.equal(setup.options.credentials, 'same-origin');
  assert.ok(network.filter(entry => entry.path).every(entry => !entry.path.includes(token)));
  assert.equal(savedValues.size, 0, 'No token, signing key or PDFs may be persisted in IndexedDB in cloud mode');
  assert.equal(elements.get('password').value, '');
  assert.equal(elements.get('password-confirm').value, '');
});

test('initial setup rejects mismatched passwords before sending credentials', async () => {
  const { elements, network } = await loadUI(undefined, { cloudMode: true, hash: `#configurar=${'x'.repeat(48)}`, sessionResult: { authenticated: false, setupRequired: true } });
  elements.get('password').value = 'unit-test-password-first';
  elements.get('password-confirm').value = 'unit-test-password-second';
  await elements.get('login-form').handlers.submit({ preventDefault() {} });
  assert.ok(!network.some(entry => entry.path === '/api/setup'));
  assert.match(elements.get('login-error').textContent, /duas senhas/);
});
