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
  assert.notEqual(requeued.json.job.attemptId, job.attemptId);
  const activeAgain = await api('/api/print/prepare', { cookie: operator, json: {} });
  assert.equal(activeAgain.response.status, 200);
  sqlite.prepare('UPDATE print_requests SET lease_until=? WHERE id=?').run('2000-01-01T00:00:00.000Z', activeAgain.json.requestId);
  const afterTimeout = await api('/api/jobs', { cookie: operator });
  assert.equal(afterTimeout.json.jobs.find(value => value.id === job.id).status, 'uncertain');
  assert.equal((await api('/api/print/prepare', { cookie: operator, json: {} })).json.jobs.length, 0);
  assert.equal((await api('/api/print/finish', { cookie: operator, json: { requestId: activeAgain.json.requestId, status: 'print_requested' } })).response.status, 409);
  checked('Reprints require administrator confirmation; expired claims become uncertain and remain blocked.');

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
