import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

const source = await readFile(new URL('../public/cloud-store.js', import.meta.url), 'utf8');
const requestId = '00000000-0000-4000-8000-000000000001';
const jobId = '00000000-0000-4000-8000-000000000002';
const attemptId = '00000000-0000-4000-8000-000000000003';
const bytes = new TextEncoder().encode('%PDF-1.7 synthetic adapter fixture');
const hash = createHash('sha256').update(bytes).digest('hex');
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

function createCloud({ authenticated = true, corruptPDF = false, invalidDownloadType = false, preparedJobs = null } = {}) {
  const calls = [];
  const jobs = preparedJobs || [{ id: jobId, attemptId, title: 'Synthetic labels', filename: 'labels.pdf', sha256: hash, pages: 1, dueAt: new Date().toISOString(), bytes: bytes.length, downloadUrl: 'https://untrusted.example/never-used.pdf' }];
  const window = {
    crypto: webcrypto,
    async fetch(path, options = {}) {
      calls.push({ path, options });
      if (path === '/api/session') return json({ authenticated, role: authenticated ? 'operator' : undefined });
      if (path === '/api/operator/pair') return json({ authenticated: true, role: 'operator' });
      if (path === '/api/print/prepare') return json({ requestId, preparedAt: new Date().toISOString(), jobs });
      if (path.startsWith(`/api/jobs/${jobId}/pdf?`)) return new Response(corruptPDF ? new Uint8Array(bytes.length) : bytes, { headers: { 'content-type': invalidDownloadType ? 'text/html' : 'application/pdf', 'content-length': String(bytes.length) } });
      if (path === '/api/print/finish') return json({ jobs: [] });
      if (path === '/api/jobs' && options.method === 'POST') return json({ job: { id: jobId } });
      return json({ error: 'Unknown route' }, 404);
    },
  };
  const context = vm.createContext({ window, Headers, URLSearchParams, Uint8Array, ArrayBuffer, console });
  vm.runInContext(source, context, { filename: 'cloud-store.js' });
  return { store: new window.DurvexCloudStore(), calls };
}

test('cloud printing reserves, receives and verifies private PDFs before acknowledging only a request', async () => {
  const { store, calls } = createCloud();
  await store.init();
  const prepared = await store.prepareBrowserPrint();
  assert.deepEqual([...prepared.jobs[0].bytes], [...bytes]);
  await store.finishBrowserPrints(prepared, { status: 'print_requested' });
  const pdfRequest = calls.find(call => call.path.includes('/pdf?'));
  assert.ok(pdfRequest.path.startsWith('/api/jobs/'));
  assert.ok(pdfRequest.path.includes(`requestId=${requestId}`));
  assert.ok(pdfRequest.path.includes(`attemptId=${attemptId}`));
  assert.ok(calls.every(call => call.options.credentials === 'same-origin'));
  assert.ok(calls.every(call => call.options.cache === 'no-store'));
  assert.ok(calls.every(call => !call.path.startsWith('https://')));
  assert.equal(JSON.parse(calls.find(call => call.path === '/api/print/finish').options.body).status, 'print_requested');
});

test('a corrupted download records uncertainty instead of releasing or replaying the print', async () => {
  const { store, calls } = createCloud({ corruptPDF: true });
  await assert.rejects(() => store.prepareBrowserPrint(), error => error.code === 'pdf_integrity_error');
  const acknowledgments = calls.filter(call => call.path === '/api/print/finish');
  assert.equal(acknowledgments.length, 1);
  assert.equal(JSON.parse(acknowledgments[0].options.body).status, 'uncertain');
  assert.equal(calls.filter(call => call.path === '/api/print/prepare').length, 1);
});

test('an HTML login/error response cannot be treated as a printable PDF', async () => {
  const { store, calls } = createCloud({ invalidDownloadType: true });
  await assert.rejects(() => store.prepareBrowserPrint(), error => error.code === 'pdf_download_invalid');
  assert.equal(JSON.parse(calls.find(call => call.path === '/api/print/finish').options.body).status, 'uncertain');
});

test('batch limits are checked before downloading any files', async () => {
  const hugeJobs = [0, 1, 2].map((index) => ({ id: `00000000-0000-4000-8000-00000000001${index}`, attemptId, sha256: hash, pages: 200, bytes: 15 * 1024 * 1024 }));
  const { store, calls } = createCloud({ preparedJobs: hugeJobs });
  await assert.rejects(() => store.prepareBrowserPrint(), error => error.code === 'batch_too_large');
  assert.equal(calls.filter(call => call.path.includes('/pdf?')).length, 0);
  assert.equal(JSON.parse(calls.find(call => call.path === '/api/print/finish').options.body).status, 'uncertain');
});

test('a missing session requires pairing rather than local files or browser storage', async () => {
  const { store, calls } = createCloud({ authenticated: false });
  await assert.rejects(() => store.init(), error => error.status === 401);
  await assert.rejects(() => store.pair('not-a-code'), error => error.code === 'invalid_pair_code');
  assert.equal(calls.length, 1);
  assert.ok(!source.includes('localStorage'));
  assert.ok(!source.includes('indexedDB'));
  assert.ok(!source.includes('showDirectoryPicker'));
});

test('the adapter rejects physical-print status and sends only the claim identity in acknowledgments', async () => {
  const { store, calls } = createCloud();
  await assert.rejects(() => store.finishBrowserPrints({ requestId }, { status: 'submitted' }), error => error.code === 'invalid_print_result');
  assert.equal(calls.length, 0);
  await store.finishBrowserPrints({ requestId, jobs: [{ filename: 'private-name.pdf' }] }, { status: 'uncertain', error: 'Connection interrupted' });
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body, { requestId, status: 'uncertain', error: 'Connection interrupted' });
});

test('a manual repeat passes explicit file selection to the reservation endpoint', async () => {
  const { store, calls } = createCloud();
  await store.prepareBrowserPrint({ jobIds: [jobId], reprint: true });
  assert.deepEqual(JSON.parse(calls.find(call => call.path === '/api/print/prepare').options.body), { jobIds: [jobId], reprint: true });
});
