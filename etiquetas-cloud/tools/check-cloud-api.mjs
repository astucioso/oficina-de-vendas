import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../cloud/worker.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(await readFile(path.join(project, 'cloud/schema.sql'), 'utf8'));
let maxStatements = 0, maxD1Calls = 0;
let beforeBatch = null;
const invocationCounters = new AsyncLocalStorage();
const params = values => values.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
class D1Statement {
  constructor(sql, values = []) { this.sql = sql; this.values = params(values); }
  bind(...values) { return new D1Statement(this.sql, values); }
  execute(kind = 'all', withinBatch = false) {
    const count = invocationCounters.getStore();
    if (count) { count.statements++; if (!withinBatch) count.calls++; }
    const statement = sqlite.prepare(this.sql);
    if (kind === 'first') return statement.get(...this.values) || null;
    if (kind === 'run' && !/\bRETURNING\b/i.test(this.sql) && !/^\s*(?:SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(this.sql)) return { results: [], meta: statement.run(...this.values), success: true };
    return { results: statement.all(...this.values), success: true };
  }
  async all() { return this.execute(); }
  async first() { return this.execute('first'); }
  async run() { return this.execute('run'); }
}
const DB = {
  prepare(sql) { return new D1Statement(sql); },
  async batch(batch) {
    const count = invocationCounters.getStore();
    if (count) count.calls++;
    if (beforeBatch) await beforeBatch(batch);
    sqlite.exec('BEGIN IMMEDIATE');
    try { const output = batch.map(value => value.execute('run', true)); sqlite.exec('COMMIT'); return output; }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  },
};
const origin = 'https://durvex-test.invalid';
const env = { DB, ADMIN_PASSWORD: 'SYNTHETIC-ONLY-' + randomBytes(24).toString('hex'), ASSETS: { fetch: request => new Response('PUBLIC STATIC ASSET: ' + new URL(request.url).pathname) } };
const observations = [];
function checked(name) { observations.push(name); }
async function api(resource, options = {}) {
  const count = { calls: 0, statements: 0 };
  const headers = new Headers(options.headers);
  if (options.cookie) headers.set('Cookie', options.cookie);
  const method = options.method || (options.json === undefined ? 'GET' : 'POST');
  if (!['GET', 'HEAD'].includes(method)) headers.set('Origin', options.origin || origin);
  if (options.json !== undefined) headers.set('Content-Type', 'application/json');
  const request = new Request(origin + resource, { method, headers, body: options.json === undefined ? options.body : JSON.stringify(options.json) });
  const response = await invocationCounters.run(count, () => worker.fetch(request, env));
  maxStatements = Math.max(maxStatements, count.statements);
  maxD1Calls = Math.max(maxD1Calls, count.calls);
  // Official D1 limits count an entire batch as one call, not one per statement.
  assert(count.calls <= 50, `${resource} exceeded the Workers Free D1 invocation limit: ${count.calls}`);
  let json;
  if (response.headers.get('Content-Type')?.startsWith('application/json')) json = await response.clone().json();
  return { response, json, cookie: response.headers.get('Set-Cookie')?.split(';', 1)[0] };
}
try {
  assert.equal((await api('/api/jobs')).response.status, 401);
  assert.equal((await api('/imprimir/')).response.status, 200);
  assert.equal((await api('/api/login', { origin: 'https://elsewhere.invalid', json: { password: env.ADMIN_PASSWORD } })).response.status, 403);
  checked('Private APIs require authentication and mutations reject another origin.');

  const login = await api('/api/login', { json: { password: env.ADMIN_PASSWORD } });
  assert.equal(login.response.status, 200);
  assert.match(login.response.headers.get('Set-Cookie'), /HttpOnly; Secure; SameSite=Strict/);
  const admin = login.cookie;
  assert.equal((await api('/api/session', { cookie: admin })).json.role, 'admin');
  checked('Administrator session is HttpOnly, Secure and bound to the correct role.');

  const fixture = await readFile(path.join(project, 'tools/etiqueta-teste-100x150.pdf'));
  const uploadHeaders = { 'Content-Type': 'application/pdf', 'X-Filename': encodeURIComponent('teste-sem-cliente.pdf'), 'X-Title': encodeURIComponent('TESTE SEM VALOR — não imprimir'), 'X-Due-At': '2026-01-01T13:00:00-03:00' };
  const uploaded = await api('/api/jobs', { method: 'POST', cookie: admin, headers: uploadHeaders, body: fixture });
  assert.equal(uploaded.response.status, 201, JSON.stringify(uploaded.json));
  const job = uploaded.json.job;
  assert.equal(job.pages, 1);
  assert.equal(job.hasPrintHistory, false);
  assert.equal((await api('/api/jobs', { method: 'POST', cookie: admin, headers: uploadHeaders, body: fixture })).response.status, 409);
  assert.equal((await api('/api/jobs/' + job.id + '/pdf')).response.status, 401);
  checked('Synthetic PDF uploads retain page count and reject duplicate hashes; anonymous PDF access is blocked.');

  const pairing = await api('/api/pair-codes', { cookie: admin, json: {} });
  assert.equal(pairing.response.status, 200);
  assert.match(pairing.json.code, /^\d{6}$/);
  const connected = await api('/api/operator/pair', { json: { code: pairing.json.code, name: 'SYNTHETIC OPERATOR' } });
  assert.equal(connected.response.status, 200);
  const operator = connected.cookie;
  assert.equal((await api('/api/operator/pair', { json: { code: pairing.json.code } })).response.status, 401);
  assert.equal((await api('/api/jobs', { cookie: operator, method: 'POST', headers: uploadHeaders, body: fixture })).response.status, 403);
  assert.equal((await api('/api/jobs/' + job.id + '/pdf', { cookie: operator })).response.status, 403);
  checked('A pairing code is single-use; operator cannot upload or bypass the print claim for PDF access.');

  const competing = await Promise.all([api('/api/print/prepare', { cookie: operator, json: {} }), api('/api/print/prepare', { cookie: operator, json: {} })]);
  assert.deepEqual(competing.map(value => value.response.status).sort(), [200, 409]);
  const prepared = competing.find(value => value.response.status === 200).json;
  assert.equal(prepared.jobs.length, 1);
  assert.equal(prepared.jobs[0].id, job.id);
  assert.equal((await api('/api/jobs/' + job.id + '/pdf?requestId=00000000-0000-0000-0000-000000000000&attemptId=' + job.attemptId, { cookie: operator })).response.status, 403);
  const downloaded = await api('/api/jobs/' + job.id + '/pdf?requestId=' + prepared.requestId + '&attemptId=' + job.attemptId, { cookie: operator });
  assert.equal(downloaded.response.status, 200);
  assert.equal(downloaded.response.headers.get('Cache-Control'), 'private, no-store');
  const bytes = Buffer.from(await downloaded.response.arrayBuffer());
  assert(bytes.equals(fixture));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), job.sha256);
  assert.equal((await api('/api/jobs/' + job.id + '/cancel', { cookie: admin, json: {} })).response.status, 409);
  assert.equal((await api('/api/pair-codes', { cookie: admin, json: { replaceDevice: true } })).response.status, 409);
  checked('Competing claims allow one batch only; PDF is immutable and replacement/cancellation cannot interrupt the active claim.');

  assert.equal((await api('/api/print/finish', { cookie: operator, json: { requestId: prepared.requestId, status: 'submitted' } })).response.status, 400);
  const finished = await api('/api/print/finish', { cookie: operator, json: { requestId: prepared.requestId, status: 'print_requested' } });
  assert.equal(finished.response.status, 200);
  assert.equal(finished.json.jobs[0].status, 'print_requested');
  assert.equal((await api('/api/print/finish', { cookie: operator, json: { requestId: prepared.requestId, status: 'print_requested' } })).response.status, 200);
  assert.equal((await api('/api/print/prepare', { cookie: operator, json: {} })).json.jobs.length, 0);
  checked('Finishing is idempotent and records a print request without claiming physical printing or reprinting automatically.');

  assert.equal((await api('/api/jobs/' + job.id + '/requeue', { cookie: operator, json: { confirmReprint: true } })).response.status, 403);
  assert.equal((await api('/api/jobs/' + job.id + '/requeue', { cookie: admin, json: {} })).response.status, 409);
  const requeued = await api('/api/jobs/' + job.id + '/requeue', { cookie: admin, json: { confirmReprint: true } });
  assert.equal(requeued.response.status, 200);
  assert.equal(requeued.json.job.status, 'pending');
  assert.equal(requeued.json.job.hasPrintHistory, true);
  assert.notEqual(requeued.json.job.attemptId, job.attemptId);
  const pendingHistory = (await api('/api/jobs', { cookie: operator })).json.jobs.find(value => value.id === job.id);
  assert.equal(pendingHistory.status, 'pending');
  assert.equal(pendingHistory.hasPrintHistory, true);
  assert.equal((await api('/api/print/prepare', { cookie: operator, json: {} })).json.jobs.length, 0);
  assert.equal((await api('/api/print/prepare', { cookie: operator, json: { jobIds: [job.id] } })).response.status, 409);
  const alreadyUsedAttemptIds = sqlite.prepare('SELECT id FROM attempts WHERE job_id=?').all(job.id).map(value => value.id);
  const competingPendingCopies = await Promise.all([api('/api/print/prepare', { cookie: operator, json: { jobIds: [job.id], reprint: true } }), api('/api/print/prepare', { cookie: operator, json: { jobIds: [job.id], reprint: true } })]);
  assert.deepEqual(competingPendingCopies.map(value => value.response.status).sort(), [200, 409]);
  const activeAgain = competingPendingCopies.find(value => value.response.status === 200);
  assert.equal(activeAgain.response.status, 200);
  assert.equal(activeAgain.json.jobs[0].hasPrintHistory, true);
  assert.notEqual(activeAgain.json.jobs[0].attemptId, requeued.json.job.attemptId);
  assert(!alreadyUsedAttemptIds.includes(activeAgain.json.jobs[0].attemptId));
  assert.equal((await api('/api/jobs/' + job.id + '/pdf?requestId=' + activeAgain.json.requestId + '&attemptId=' + requeued.json.job.attemptId, { cookie: operator })).response.status, 403);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM attempts WHERE job_id=?').get(job.id).count, alreadyUsedAttemptIds.length + 1);
  checked('A printed file reset to pending keeps persistent print history, stays outside default batches and requires explicit reprint with an unused attempt ID.');
  sqlite.prepare('UPDATE print_requests SET lease_until=? WHERE id=?').run('2000-01-01T00:00:00.000Z', activeAgain.json.requestId);
  const afterTimeout = await api('/api/jobs', { cookie: operator });
  assert.equal(afterTimeout.json.jobs.find(value => value.id === job.id).status, 'uncertain');
  assert.equal((await api('/api/print/prepare', { cookie: operator, json: {} })).json.jobs.length, 0);
  assert.equal((await api('/api/print/finish', { cookie: operator, json: { requestId: activeAgain.json.requestId, status: 'print_requested' } })).response.status, 409);
  checked('Queue reset stays administrator-only; expired claims become uncertain and never retry automatically.');

  assert.equal((await api('/api/print/prepare', { cookie: operator, json: { reprint: true } })).response.status, 400);
  assert.equal((await api('/api/print/prepare', { json: { jobIds: [job.id], reprint: true } })).response.status, 401);
  const preservedAttempts = sqlite.prepare('SELECT * FROM attempts WHERE job_id=? ORDER BY started_at,id').all(job.id).map(value => ({ ...value }));
  const manualCopies = await Promise.all([api('/api/print/prepare', { cookie: operator, json: { jobIds: [job.id], reprint: true } }), api('/api/print/prepare', { cookie: operator, json: { jobIds: [job.id], reprint: true } })]);
  assert.deepEqual(manualCopies.map(value => value.response.status).sort(), [200, 409]);
  const manual = manualCopies.find(value => value.response.status === 200).json;
  assert.notEqual(manual.requestId, activeAgain.json.requestId);
  assert.notEqual(manual.jobs[0].attemptId, requeued.json.job.attemptId);
  assert.equal(manual.jobs[0].id, job.id);
  assert.equal(manual.jobs[0].sha256, job.sha256);
  assert.equal(manual.jobs[0].createdAt, job.createdAt);
  assert.equal(manual.jobs[0].dueAt, job.dueAt);
  for (const oldAttempt of preservedAttempts) assert.deepEqual({ ...sqlite.prepare('SELECT * FROM attempts WHERE id=?').get(oldAttempt.id) }, oldAttempt);
  // A delayed duplicate acknowledgment from the first print must not finish
  // the freshly claimed copy. A no-op idempotent reply or explicit 409 is valid.
  const staleAck = await api('/api/print/finish', { cookie: operator, json: { requestId: prepared.requestId, status: 'print_requested' } });
  assert([200, 409].includes(staleAck.response.status));
  const stillPrinting = sqlite.prepare('SELECT status,request_id,attempt_id FROM jobs WHERE id=?').get(job.id);
  assert.equal(stillPrinting.status, 'printing');
  assert.equal(stillPrinting.request_id, manual.requestId);
  assert.equal(stillPrinting.attempt_id, manual.jobs[0].attemptId);
  assert.equal(sqlite.prepare('SELECT status FROM attempts WHERE id=?').get(stillPrinting.attempt_id).status, 'printing');
  assert.equal((await api('/api/print/finish', { cookie: operator, json: { requestId: manual.requestId, status: 'print_requested' } })).response.status, 200);
  for (let copy = 0; copy < 3; copy++) {
    assert.equal((await api('/api/print/prepare', { cookie: operator, json: {} })).json.jobs.length, 0);
    const next = await api('/api/print/prepare', { cookie: operator, json: { jobIds: [job.id], reprint: true } });
    assert.equal(next.response.status, 200, JSON.stringify(next.json));
    assert.equal((await api('/api/print/finish', { cookie: operator, json: { requestId: next.json.requestId, status: 'print_requested' } })).response.status, 200);
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM attempts WHERE job_id=?').get(job.id).count, preservedAttempts.length + 4);
  assert.equal((await api('/api/print/prepare', { cookie: operator, json: {} })).json.jobs.length, 0);
  for (const oldAttempt of preservedAttempts) assert.deepEqual({ ...sqlite.prepare('SELECT * FROM attempts WHERE id=?').get(oldAttempt.id) }, oldAttempt);
  checked('Explicit operator reprints create fresh attempts, preserve file dates and history, block competing copies and ignore stale acknowledgments without automatic repeats.');

  const uploadReplacement = async mark => api('/api/jobs', { method: 'POST', cookie: admin, headers: { ...uploadHeaders, 'X-Title': encodeURIComponent('TESTE ATUAL ' + mark) }, body: Buffer.concat([fixture, Buffer.from('\n% SYNTHETIC REPLACEMENT ' + mark + '\n')]) });
  const originalHistory = sqlite.prepare('SELECT * FROM attempts WHERE job_id=? ORDER BY started_at,id').all(job.id).map(value => ({ ...value }));
  const replacement = await uploadReplacement('SECOND');
  assert.equal(replacement.response.status, 201, JSON.stringify(replacement.json));
  const currentSecond = replacement.json.job;
  assert.notEqual(currentSecond.id, job.id);
  for (const cookie of [admin, operator]) assert.deepEqual((await api('/api/jobs', { cookie })).json.jobs.map(value => value.id), [currentSecond.id]);
  for (const oldAttempt of originalHistory) assert.deepEqual({ ...sqlite.prepare('SELECT * FROM attempts WHERE id=?').get(oldAttempt.id) }, oldAttempt);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM pdf_chunks WHERE job_id=?').get(job.id).count, 0);
  assert.equal(sqlite.prepare('SELECT purged FROM jobs WHERE id=?').get(job.id).purged, 1);
  assert([403, 404, 409].includes((await api('/api/print/prepare', { cookie: operator, json: { jobIds: [job.id], reprint: true } })).response.status));
  assert([403, 404, 409].includes((await api('/api/print/prepare', { cookie: admin, json: { jobIds: [job.id], reprint: true } })).response.status));
  assert([403, 404, 409].includes((await api('/api/jobs/' + job.id + '/pdf?requestId=' + prepared.requestId + '&attemptId=' + job.attemptId, { cookie: operator })).response.status));
  const beforeBadUpload = sqlite.prepare('SELECT COUNT(*) AS count FROM jobs').get().count;
  assert.equal((await api('/api/jobs', { method: 'POST', cookie: admin, headers: uploadHeaders, body: Buffer.from('THIS IS NOT A PDF') })).response.status, 400);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM jobs').get().count, beforeBadUpload);
  assert.deepEqual((await api('/api/jobs', { cookie: operator })).json.jobs.map(value => value.id), [currentSecond.id]);
  checked('Uploading a new current PDF hides the prior file from the queue and printing, preserves private history, and a failed upload leaves the current PDF intact.');

  let replacementDuringClaim = null;
  beforeBatch = async batch => {
    if (!batch.some(value => /\bINSERT\s+INTO\s+print_requests\b/i.test(value.sql))) return;
    beforeBatch = null;
    replacementDuringClaim = await uploadReplacement('THIRD');
    assert.equal(replacementDuringClaim.response.status, 201);
  };
  const staleClaim = await api('/api/print/prepare', { cookie: operator, json: { jobIds: [currentSecond.id] } });
  assert.equal(beforeBatch, null, 'The claim-race hook was not exercised.');
  assert.equal(staleClaim.response.status, 409, JSON.stringify(staleClaim.json));
  const currentThird = replacementDuringClaim.json.job;
  assert.deepEqual((await api('/api/jobs', { cookie: operator })).json.jobs.map(value => value.id), [currentThird.id]);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM print_requests WHERE status='printing'").get().count, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM attempts WHERE job_id=?').get(currentSecond.id).count, 0);
  assert([403, 404, 409].includes((await api('/api/print/prepare', { cookie: operator, json: { jobIds: [currentSecond.id], reprint: true } })).response.status));

  let claimedBeforeReplacement = null;
  const jobsBeforeConflict = sqlite.prepare('SELECT COUNT(*) AS count FROM jobs').get().count;
  beforeBatch = async batch => {
    if (!batch.some(value => /\bINSERT\s+INTO\s+jobs\b/i.test(value.sql))) return;
    beforeBatch = null;
    claimedBeforeReplacement = await api('/api/print/prepare', { cookie: operator, json: { jobIds: [currentThird.id] } });
    assert.equal(claimedBeforeReplacement.response.status, 200);
  };
  const blockedReplacement = await uploadReplacement('FOURTH');
  assert.equal(beforeBatch, null, 'The replacement-race hook was not exercised.');
  assert.equal(blockedReplacement.response.status, 409, JSON.stringify(blockedReplacement.json));
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM jobs').get().count, jobsBeforeConflict);
  assert.deepEqual((await api('/api/jobs', { cookie: operator })).json.jobs.map(value => value.id), [currentThird.id]);
  assert.equal(sqlite.prepare('SELECT request_id FROM jobs WHERE id=?').get(currentThird.id).request_id, claimedBeforeReplacement.json.requestId);
  const keptPdf = await api('/api/jobs/' + currentThird.id + '/pdf?requestId=' + claimedBeforeReplacement.json.requestId + '&attemptId=' + claimedBeforeReplacement.json.jobs[0].attemptId, { cookie: operator });
  assert.equal(keptPdf.response.status, 200);
  assert.equal(createHash('sha256').update(Buffer.from(await keptPdf.response.arrayBuffer())).digest('hex'), currentThird.sha256);
  await api('/api/print/finish', { cookie: operator, json: { requestId: prepared.requestId, status: 'print_requested' } });
  assert.equal(sqlite.prepare('SELECT status FROM jobs WHERE id=?').get(currentThird.id).status, 'printing');
  assert.equal((await api('/api/print/finish', { cookie: operator, json: { requestId: claimedBeforeReplacement.json.requestId, status: 'print_requested' } })).response.status, 200);
  for (let copy = 0; copy < 3; copy++) {
    assert.equal((await api('/api/print/prepare', { cookie: operator, json: {} })).json.jobs.length, 0);
    const copyRequest = await api('/api/print/prepare', { cookie: operator, json: { jobIds: [currentThird.id], reprint: true } });
    assert.equal(copyRequest.response.status, 200);
    assert.equal((await api('/api/print/finish', { cookie: operator, json: { requestId: copyRequest.json.requestId, status: 'print_requested' } })).response.status, 200);
  }
  assert.equal((await api('/api/print/prepare', { cookie: operator, json: {} })).json.jobs.length, 0);
  assert.deepEqual((await api('/api/jobs', { cookie: operator })).json.jobs.map(value => value.id), [currentThird.id]);
  sqlite.prepare("DELETE FROM settings WHERE key='current_job_id'").run();
  assert.deepEqual((await api('/api/jobs', { cookie: operator })).json.jobs.map(value => value.id), [currentThird.id]);
  checked('Forced replacement-versus-print interleavings fail closed in both orders; old IDs and acknowledgments cannot print or complete the new current PDF, while current manual copies remain repeatable.');

  const restored = await api('/api/jobs', { method: 'POST', cookie: admin, headers: { ...uploadHeaders, 'X-Title': encodeURIComponent('RESTAURADO — TESTE SINTÉTICO') }, body: fixture });
  assert.equal(restored.response.status, 201);
  assert.equal(restored.json.job.id, job.id);
  assert.equal(restored.json.job.hasPrintHistory, true);
  assert.equal(restored.json.job.sha256, job.sha256);
  assert.deepEqual((await api('/api/jobs', { cookie: operator })).json.jobs.map(value => value.id), [job.id]);
  assert.equal((await api('/api/print/prepare', { cookie: operator, json: {} })).json.jobs.length, 0);
  const restoredCopy = await api('/api/print/prepare', { cookie: operator, json: { jobIds: [job.id], reprint: true } });
  assert.equal(restoredCopy.response.status, 200);
  const restoredDownload = await api('/api/jobs/' + job.id + '/pdf?requestId=' + restoredCopy.json.requestId + '&attemptId=' + restoredCopy.json.jobs[0].attemptId, { cookie: operator });
  assert.equal(restoredDownload.response.status, 200);
  assert(Buffer.from(await restoredDownload.response.arrayBuffer()).equals(fixture));
  await api('/api/print/finish', { cookie: operator, json: { requestId: prepared.requestId, status: 'print_requested' } });
  assert.equal(sqlite.prepare('SELECT status FROM jobs WHERE id=?').get(job.id).status, 'printing');
  assert.equal(sqlite.prepare('SELECT request_id FROM jobs WHERE id=?').get(job.id).request_id, restoredCopy.json.requestId);
  assert.equal((await api('/api/print/finish', { cookie: operator, json: { requestId: restoredCopy.json.requestId, status: 'print_requested' } })).response.status, 200);
  for (const oldAttempt of originalHistory) assert.deepEqual({ ...sqlite.prepare('SELECT * FROM attempts WHERE id=?').get(oldAttempt.id) }, oldAttempt);
  checked('Reuploading a replaced hash restores only that current PDF with its private attempt history intact and explicit reprint required; an old acknowledgment still cannot complete the restored attempt.');

  sqlite.prepare('UPDATE jobs SET updated_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z', job.id);
  await worker.scheduled({}, env);
  assert.equal(sqlite.prepare('SELECT purged FROM jobs WHERE id=?').get(job.id).purged, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM pdf_chunks WHERE job_id=?').get(job.id).count, 1);
  checked('Scheduled maintenance preserves the current PDF indefinitely by default.');

  delete env.ADMIN_PASSWORD;
  env.SETUP_TOKEN = randomBytes(32).toString('hex');
  assert.equal((await api('/api/session')).json.setupRequired, true);
  const beforeSetup = sqlite.prepare("SELECT COUNT(*) AS count FROM sessions WHERE role='admin'").get().count;
  const candidates = ['SYNTHETIC-FIRST-' + randomBytes(16).toString('hex'), 'SYNTHETIC-SECOND-' + randomBytes(16).toString('hex')];
  const setups = await Promise.all(candidates.map(password => api('/api/setup', { json: { token: env.SETUP_TOKEN, password } })));
  assert.deepEqual(setups.map(value => value.response.status).sort(), [201, 409]);
  const winner = setups.findIndex(value => value.response.status === 201);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM sessions WHERE role='admin'").get().count, beforeSetup + 1);
  const stored = JSON.parse(sqlite.prepare("SELECT value FROM settings WHERE key='admin_password_hash'").get().value);
  assert.equal(stored.algorithm, 'PBKDF2-SHA256');
  assert.equal(stored.iterations, 100000);
  assert(!JSON.stringify(stored).includes(candidates[winner]));
  assert.equal((await api('/api/login', { json: { password: candidates[winner] } })).response.status, 200);
  assert.equal((await api('/api/login', { json: { password: candidates[1 - winner] } })).response.status, 401);
  assert.equal((await api('/api/setup', { json: { token: env.SETUP_TOKEN, password: candidates[1 - winner] } })).response.status, 409);
  checked('Concurrent one-time setup stores one salted PBKDF2 credential, grants no losing session and cannot reset the chosen password.');

  console.log(JSON.stringify({ ok: true, checks: observations.length, observations, maxD1CallsPerInvocation: maxD1Calls, maxSqlStatementsPerInvocation: maxStatements, adapter: 'SQLite in memory with real worker handler', cloudflareRuntimeTested: false, publicNetworkTouched: false, browserExecutionTested: false, physicalPrintingTested: false }, null, 2));
} finally { sqlite.close(); }
