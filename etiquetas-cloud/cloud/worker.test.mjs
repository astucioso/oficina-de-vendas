import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import pdfLib from '../vendor/pdf-lib.cjs';
import worker from './worker.mjs';

const ORIGIN='https://labels.example.test',PASSWORD='test-only-strong-password-123456';
class D1Statement {
 constructor(db,sql,args=[]){this.db=db;this.sql=sql;this.args=args;}
 bind(...args){return new D1Statement(this.db,this.sql,args);}
 execute(){if(this.db.beforeExecute)this.db.beforeExecute(this);const statement=this.db.raw.prepare(this.sql);return statement.all(...this.args).map(row=>({...row}));}
 async all(){return{results:this.execute(),success:true};}
 async first(column){const row=this.execute()[0]||null;return column?row?.[column]:row;}
 async run(){return{results:this.execute(),success:true};}
}
class FakeD1 {
 constructor(schema){this.raw=new DatabaseSync(':memory:');this.raw.exec(schema);this.beforeBatch=null;this.queries=0;}
 prepare(sql){this.queries++;return new D1Statement(this,sql);}
 async batch(statements){if(this.beforeBatch){const fn=this.beforeBatch;this.beforeBatch=null;fn(statements);}this.raw.exec('BEGIN IMMEDIATE');try{const result=statements.map(s=>({results:s.execute(),success:true}));this.raw.exec('COMMIT');return result;}catch(error){this.raw.exec('ROLLBACK');throw error;}}
 close(){this.raw.close();}
}
const schema=await readFile(new URL('./schema.sql',import.meta.url),'utf8');
async function fixture(){const db=new FakeD1(schema),env={DB:db,ADMIN_PASSWORD:PASSWORD,ASSETS:{fetch:()=>new Response('<h1>Site</h1>',{headers:{'Content-Type':'text/html'}})}};return{db,env};}
async function api(env,path,{method='GET',cookie,json,body,headers={}}={}){
 const all={...headers};if(cookie)all.Cookie=cookie;if(method!=='GET')all.Origin??=ORIGIN;if(json!==undefined){all['Content-Type']='application/json';body=JSON.stringify(json);}return worker.fetch(new Request(ORIGIN+path,{method,headers:all,body}),env);
}
const token=response=>response.headers.get('Set-Cookie')?.split(';')[0];
async function login(env){const response=await api(env,'/api/login',{method:'POST',json:{password:PASSWORD}});assert.equal(response.status,200);return token(response);}
async function pdf(title='Label',width=100,height=150,pages=1){const doc=await pdfLib.PDFDocument.create();doc.setTitle(title);for(let n=0;n<pages;n++)doc.addPage([width*72/25.4,height*72/25.4]);return doc.save({useObjectStreams:false});}
async function upload(env,cookie,bytes,{dueAt=new Date().toISOString(),name='etiquetas.pdf'}={}){return api(env,'/api/jobs',{method:'POST',cookie,body:bytes,headers:{'Content-Type':'application/pdf','X-Filename':encodeURIComponent(name),'X-Title':encodeURIComponent('Envio da manhã'),'X-Due-At':dueAt}});}
async function pair(env,admin){const minted=await api(env,'/api/pair-codes',{method:'POST',cookie:admin,json:{}});assert.equal(minted.status,200);const{code}=await minted.json();const paired=await api(env,'/api/operator/pair',{method:'POST',json:{code}});assert.equal(paired.status,200);return{code,cookie:token(paired)};}

test('private API and PDFs need a session, same-origin mutations and a configured secret',async()=>{
 const{db,env}=await fixture();try{
 assert.equal((await api(env,'/api/jobs')).status,401);
 assert.equal((await api(env,'/api/login',{method:'POST',json:{password:PASSWORD},headers:{Origin:'https://evil.test'}})).status,403);
 assert.equal((await api({...env,ADMIN_PASSWORD:undefined},'/api/session')).status,503);
 const admin=await login(env);assert.match(admin,/^__Host-durvex_session=[a-f0-9]{64}$/);
 const response=await api(env,'/api/login',{method:'POST',json:{password:PASSWORD}});assert.match(response.headers.get('Set-Cookie'),/HttpOnly; Secure; SameSite=Strict/);
 assert.equal((await api(env,'/api/session',{cookie:admin})).status,200);
 const logout=await api(env,'/api/logout',{method:'POST',cookie:admin,json:{}});assert.equal(logout.status,200);assert.equal((await(await api(env,'/api/session',{cookie:admin})).json()).authenticated,false);
 }finally{db.close();}
});
test('PDF storage preserves exact bytes, deduplicates and refuses mixed or A4 geometry',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),bytes=await pdf();const uploaded=await upload(env,admin,bytes);assert.equal(uploaded.status,201);const{job}=await uploaded.json();assert.equal(job.status,'pending');assert.equal(job.pages,1);
 const privatePdf=await api(env,`/api/jobs/${job.id}/pdf`,{cookie:admin});assert.equal(privatePdf.status,200);assert.deepEqual(new Uint8Array(await privatePdf.arrayBuffer()),bytes);assert.match(privatePdf.headers.get('Cache-Control'),/no-store/);
 assert.equal((await upload(env,admin,bytes,{name:'outro-nome.pdf'})).status,409);
 assert.equal((await upload(env,admin,await pdf('A4',210,297))).status,400);
 assert.equal((await upload(env,admin,new TextEncoder().encode('not a PDF'))).status,400);
 assert.equal((await api(env,`/api/jobs/${job.id}/pdf`)).status,401);
 }finally{db.close();}
});
test('operator pairing is single use and role cannot upload, cancel or requeue',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),paired=await pair(env,admin);assert.equal((await api(env,'/api/operator/pair',{method:'POST',json:{code:paired.code}})).status,401);
 const status=await(await api(env,'/api/session',{cookie:paired.cookie})).json();assert.equal(status.role,'operator');
 const uploadResponse=await upload(env,admin,await pdf('operator'));const{job}=await uploadResponse.json();
 assert.equal((await upload(env,paired.cookie,await pdf('forbidden'))).status,403);
 assert.equal((await api(env,`/api/jobs/${job.id}/cancel`,{method:'POST',cookie:paired.cookie,json:{}})).status,403);
 assert.equal((await api(env,`/api/jobs/${job.id}/pdf`,{cookie:paired.cookie})).status,403);
 assert.equal((await api(env,'/api/pair-codes',{method:'POST',cookie:admin,json:{}})).status,409);
 const replacement=await api(env,'/api/pair-codes',{method:'POST',cookie:admin,json:{replaceDevice:true}});const{code}=await replacement.json();assert.equal((await api(env,'/api/operator/pair',{method:'POST',json:{code}})).status,200);
 assert.equal((await(await api(env,'/api/session',{cookie:paired.cookie})).json()).authenticated,false);
 }finally{db.close();}
});
test('durable claims block double clicks and require exact request and attempt for PDFs',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),operator=(await pair(env,admin)).cookie;const uploaded=await upload(env,admin,await pdf('claim'));const{job}=await uploaded.json();
 const prepared=await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{}});assert.equal(prepared.status,200);const batch=await prepared.json();assert.equal(batch.jobs.length,1);assert.equal(batch.jobs[0].id,job.id);
 assert.equal((await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{}})).status,409);
 assert.equal((await api(env,`/api/jobs/${job.id}/pdf?requestId=${batch.requestId}&attemptId=${batch.jobs[0].attemptId}`,{cookie:operator})).status,200);
 assert.equal((await api(env,`/api/jobs/${job.id}/pdf?requestId=${crypto.randomUUID()}&attemptId=${batch.jobs[0].attemptId}`,{cookie:operator})).status,403);
 assert.equal((await api(env,`/api/jobs/${job.id}/cancel`,{method:'POST',cookie:admin,json:{}})).status,409);
 assert.equal((await api(env,'/api/pair-codes',{method:'POST',cookie:admin,json:{replaceDevice:true}})).status,409);
 assert.equal((await api(env,'/api/print/finish',{method:'POST',cookie:operator,json:{requestId:batch.requestId,status:'submitted'}})).status,400);
 const finish=await api(env,'/api/print/finish',{method:'POST',cookie:operator,json:{requestId:batch.requestId,status:'print_requested'}});assert.equal(finish.status,200);const finished=await finish.json();assert.equal(finished.jobs[0].status,'print_requested');assert.ok(finished.jobs[0].requestedAt);assert.equal(finished.jobs[0].printedAt,null);assert.equal(finished.jobs[0].submittedAt,null);
 assert.equal((await api(env,'/api/print/finish',{method:'POST',cookie:operator,json:{requestId:batch.requestId,status:'print_requested'}})).status,200);
 const empty=await(await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{}})).json();assert.equal(empty.jobs.length,0);
 assert.equal((await api(env,`/api/jobs/${job.id}/requeue`,{method:'POST',cookie:admin,json:{}})).status,409);
 const requeued=await api(env,`/api/jobs/${job.id}/requeue`,{method:'POST',cookie:admin,json:{confirmReprint:true}});assert.equal(requeued.status,200);assert.notEqual((await requeued.json()).job.attemptId,batch.jobs[0].attemptId);
 }finally{db.close();}
});
test('abandoned print requests become uncertain without an automatic retry',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env);await upload(env,admin,await pdf('abandoned'));const batch=await(await api(env,'/api/print/prepare',{method:'POST',cookie:admin,json:{}})).json();
 db.raw.prepare('UPDATE print_requests SET lease_until=? WHERE id=?').run(new Date(Date.now()-1).toISOString(),batch.requestId);
 const state=await(await api(env,'/api/jobs',{cookie:admin})).json();assert.equal(state.jobs[0].status,'uncertain');
 assert.equal((await(await api(env,'/api/print/prepare',{method:'POST',cookie:admin,json:{}})).json()).jobs.length,0);
 assert.equal((await api(env,'/api/print/finish',{method:'POST',cookie:admin,json:{requestId:batch.requestId,status:'print_requested'}})).status,409);
 }finally{db.close();}
});
test('a corrupt current PDF cannot be claimed, including a future posting deadline',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env);const current=await(await upload(env,admin,await pdf('corrupt-current'),{dueAt:new Date(Date.now()+48*3600000).toISOString()})).json();
 db.raw.prepare('UPDATE pdf_chunks SET bytes=? WHERE job_id=?').run(new Uint8Array([1,2,3]),current.job.id);
 assert.equal((await api(env,'/api/print/prepare',{method:'POST',cookie:admin,json:{}})).status,409);
 assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='printing'").get().n,0);
 assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM print_requests').get().n,0);
 }finally{db.close();}
});
test('a future posting deadline is immediately printable in the normal unfiltered queue',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),deadline=new Date(Date.now()+48*3600000).toISOString();const uploaded=await upload(env,admin,await pdf('pack-orders-in-advance'),{dueAt:deadline});assert.equal(uploaded.status,201);const{job}=await uploaded.json();
  const prepared=await api(env,'/api/print/prepare',{method:'POST',cookie:admin,json:{}});assert.equal(prepared.status,200);const batch=await prepared.json();assert.equal(batch.jobs.length,1);assert.equal(batch.jobs[0].id,job.id);assert.equal(batch.jobs[0].dueAt,deadline);assert.equal(batch.jobs[0].status,'printing');
  assert.equal((await api(env,'/api/print/prepare',{method:'POST',cookie:admin,json:{}})).status,409);
 }finally{db.close();}
});
test('archive cannot delete a PDF that another tab has requeued',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env);const{job}=await(await upload(env,admin,await pdf('archive-race'))).json();await api(env,`/api/jobs/${job.id}/cancel`,{method:'POST',cookie:admin,json:{}});
 db.beforeBatch=statements=>{if(!statements.some(statement=>statement.sql.startsWith('DELETE FROM pdf_chunks')))return;db.raw.prepare("UPDATE jobs SET status='pending',attempt_id=? WHERE id=?").run(crypto.randomUUID(),job.id);};
 // Expiry also has a batch; arrange the hook immediately before archive's own batch.
 const original=db.batch.bind(db);db.batch=async statements=>{if(statements.some(statement=>statement.sql.startsWith('DELETE FROM pdf_chunks')))db.raw.prepare("UPDATE jobs SET status='pending',attempt_id=? WHERE id=?").run(crypto.randomUUID(),job.id);return original(statements);};
 assert.equal((await api(env,`/api/jobs/${job.id}/archive`,{method:'POST',cookie:admin,json:{confirmDelete:true}})).status,409);
 assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM pdf_chunks WHERE job_id=?').get(job.id).n,1);assert.equal(db.raw.prepare('SELECT purged FROM jobs WHERE id=?').get(job.id).purged,0);
 }finally{db.close();}
});
test('failed pair codes and login attempts are rate limited in durable storage',async()=>{
 const{db,env}=await fixture();try{for(let n=0;n<10;n++)assert.equal((await api(env,'/api/login',{method:'POST',json:{password:'wrong'}})).status,401);assert.equal((await api(env,'/api/login',{method:'POST',json:{password:PASSWORD}})).status,429);for(let n=0;n<10;n++)assert.equal((await api(env,'/api/operator/pair',{method:'POST',json:{code:'111111'}})).status,401);assert.equal((await api(env,'/api/operator/pair',{method:'POST',json:{code:'111111'}})).status,429);}finally{db.close();}
});
test('one-time setup hashes the password and only one concurrent setup can create an admin session',async()=>{
 const{db,env:oldEnv}=await fixture();const env={...oldEnv,ADMIN_PASSWORD:undefined,SETUP_TOKEN:'test-only-bootstrap-token-00000000000000000000'};
 try{
  const before=await(await api(env,'/api/session')).json();assert.equal(before.setupRequired,true);assert.equal(before.authenticated,false);
  assert.equal((await api(env,'/api/setup',{method:'POST',json:{token:'wrong',password:PASSWORD}})).status,401);
  assert.equal((await api(env,'/api/setup',{method:'POST',json:{token:env.SETUP_TOKEN,password:'short'}})).status,400);
  const setup=await Promise.all([api(env,'/api/setup',{method:'POST',json:{token:env.SETUP_TOKEN,password:PASSWORD}}),api(env,'/api/setup',{method:'POST',json:{token:env.SETUP_TOKEN,password:PASSWORD}})]);
  assert.deepEqual(setup.map(response=>response.status).sort(),[201,409]);assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM sessions WHERE role='admin'").get().n,1);
  const stored=db.raw.prepare("SELECT value FROM settings WHERE key='admin_password_hash'").get().value;assert.ok(!stored.includes(PASSWORD));const parsed=JSON.parse(stored);assert.equal(parsed.algorithm,'PBKDF2-SHA256');assert.equal(parsed.iterations,100000);assert.equal(parsed.salt.length,64);assert.equal(parsed.hash.length,64);
  const admin=token(setup.find(response=>response.status===201));assert.equal((await(await api(env,'/api/session',{cookie:admin})).json()).setupRequired,false);
  assert.equal((await api(env,'/api/login',{method:'POST',json:{password:PASSWORD}})).status,200);
  assert.equal((await api(env,'/api/setup',{method:'POST',json:{token:env.SETUP_TOKEN,password:'another-password-12345'}})).status,409);
  const code=await api(env,'/api/pair-codes',{method:'POST',cookie:admin,json:{}});assert.equal(code.status,200);assert.equal((await api(env,'/api/operator/pair',{method:'POST',json:{code:(await code.json()).code}})).status,200);
 }finally{db.close();}
});
test('an upload transaction rollback never publishes half of a PDF',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env);db.raw.exec("CREATE TRIGGER reject_test_chunk BEFORE INSERT ON pdf_chunks BEGIN SELECT RAISE(ABORT,'test_write_failure'); END;");
  assert.equal((await upload(env,admin,await pdf('rollback'))).status,500);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM jobs').get().n,0);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM pdf_chunks').get().n,0);
 }finally{db.close();}
});
test('a competing print claim is rejected by the database unique active-request constraint',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env);await upload(env,admin,await pdf('parallel-one'));await upload(env,admin,await pdf('parallel-two'));
  const responses=await Promise.all([api(env,'/api/print/prepare',{method:'POST',cookie:admin,json:{}}),api(env,'/api/print/prepare',{method:'POST',cookie:admin,json:{}})]);assert.deepEqual(responses.map(response=>response.status).sort(),[200,409]);
  assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM print_requests WHERE status='printing'").get().n,1);assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM attempts WHERE status='printing'").get().n,1);
 }finally{db.close();}
});
test('PDFs never expire by default; explicit optional retention preserves pending and uncertain sources',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env);const{job}=await(await upload(env,admin,await pdf('old-current'))).json();const old=new Date(Date.now()-31*86400000).toISOString();
  for(const status of ['pending','uncertain']){db.raw.prepare('UPDATE jobs SET status=?,updated_at=? WHERE id=?').run(status,old,job.id);await worker.scheduled({},{...env,PDF_RETENTION_DAYS:'30'});assert.equal(db.raw.prepare('SELECT purged FROM jobs WHERE id=?').get(job.id).purged,0);}
  db.raw.prepare("UPDATE jobs SET status='cancelled',updated_at=? WHERE id=?").run(old,job.id);
  await worker.scheduled({},env);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM jobs WHERE purged=1').get().n,0);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM pdf_chunks').get().n,1);assert.equal((await api(env,`/api/jobs/${job.id}/pdf`,{cookie:admin})).status,200);
  await worker.scheduled({},{...env,PDF_RETENTION_DAYS:'0'});assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM jobs WHERE purged=1').get().n,0);
  await worker.scheduled({},{...env,PDF_RETENTION_DAYS:'30'});assert.equal(db.raw.prepare('SELECT purged FROM jobs WHERE id=?').get(job.id).purged,1);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM pdf_chunks').get().n,0);assert.equal((await api(env,`/api/jobs/${job.id}/pdf`,{cookie:admin})).status,410);
 }finally{db.close();}
});
test('multi-chunk PDF downloads use bounded groups and detect a missing or altered chunk',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),base=await pdf('multi-chunk');const bytes=new Uint8Array(512*1024*6+317);bytes.set(base);bytes.fill(32,base.length);
  const result=await upload(env,admin,bytes);assert.equal(result.status,201);const{job}=await result.json();assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM pdf_chunks WHERE job_id=?').get(job.id).n,7);
  const original=db.batch.bind(db);const groups=[];db.batch=async statements=>{if(statements.every(statement=>statement.sql.startsWith('SELECT part,bytes FROM pdf_chunks')))groups.push(statements.length);return original(statements);};
  const fetched=await api(env,`/api/jobs/${job.id}/pdf`,{cookie:admin});assert.equal(fetched.status,200);assert.deepEqual(new Uint8Array(await fetched.arrayBuffer()),bytes);assert.deepEqual(groups,[4,3]);
  db.raw.prepare('UPDATE pdf_chunks SET bytes=? WHERE job_id=? AND part=3').run(new Uint8Array(512*1024),job.id);assert.equal((await api(env,`/api/jobs/${job.id}/pdf`,{cookie:admin})).status,409);
  db.raw.prepare('DELETE FROM pdf_chunks WHERE job_id=? AND part=2').run(job.id);assert.equal((await api(env,`/api/jobs/${job.id}/pdf`,{cookie:admin})).status,409);
 }finally{db.close();}
});
test('requeue cannot publish a pending job after archival finishes during PDF validation',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),{job}=await(await upload(env,admin,await pdf('requeue-archive-race'))).json();await api(env,`/api/jobs/${job.id}/cancel`,{method:'POST',cookie:admin,json:{}});
  db.beforeExecute=statement=>{if(!statement.sql.startsWith("UPDATE jobs SET status='pending'"))return;db.beforeExecute=null;db.raw.prepare('DELETE FROM pdf_chunks WHERE job_id=?').run(job.id);db.raw.prepare('UPDATE jobs SET purged=1 WHERE id=?').run(job.id);};
  const retried=await api(env,`/api/jobs/${job.id}/requeue`,{method:'POST',cookie:admin,json:{confirmReprint:true}});assert.equal(retried.status,409);const after=db.raw.prepare('SELECT status,purged FROM jobs WHERE id=?').get(job.id);assert.equal(after.status,'cancelled');assert.equal(after.purged,1);assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM jobs WHERE purged=1 AND status='pending'").get().n,0);
 }finally{db.close();}
});
test('operator can explicitly reprint the same saved file repeatedly with fresh attempts and retained history',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),operator=(await pair(env,admin)).cookie,bytes=await pdf('persistent-manual-reprint');const{job}=await(await upload(env,admin,bytes)).json();const ids=[];
  for(let index=0;index<4;index++){
   const prepared=await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:index?{jobIds:[job.id],reprint:true}:{}});assert.equal(prepared.status,200);const batch=await prepared.json();assert.equal(batch.jobs.length,1);assert.equal(batch.jobs[0].id,job.id);assert.equal(batch.jobs[0].createdAt,job.createdAt);ids.push(batch.jobs[0].attemptId);
   const downloaded=await api(env,`/api/jobs/${job.id}/pdf?requestId=${batch.requestId}&attemptId=${batch.jobs[0].attemptId}`,{cookie:operator});assert.equal(downloaded.status,200);assert.deepEqual(new Uint8Array(await downloaded.arrayBuffer()),bytes);
   const finished=await api(env,'/api/print/finish',{method:'POST',cookie:operator,json:{requestId:batch.requestId,status:'print_requested'}});assert.equal(finished.status,200);assert.ok((await finished.json()).jobs[0].requestedAt);
   assert.equal((await(await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{}})).json()).jobs.length,0);
  }
  assert.equal(new Set(ids).size,4);assert.equal(ids[0],job.attemptId);const history=db.raw.prepare('SELECT id,status,finished_at FROM attempts WHERE job_id=?').all(job.id);assert.equal(history.length,4);assert.ok(history.every(attempt=>attempt.status==='print_requested'&&attempt.finished_at));assert.ok(history.some(attempt=>attempt.id===job.attemptId));assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM pdf_chunks WHERE job_id=?').get(job.id).n,1);
 }finally{db.close();}
});
test('manual reprint requires an explicit nonempty list and blocks cancelled or archived files',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),operator=(await pair(env,admin)).cookie;for(const input of [{reprint:true},{reprint:true,jobIds:[]}])assert.equal((await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:input})).status,400);
  const{job}=await(await upload(env,admin,await pdf('blocked-manual-file'))).json();await api(env,`/api/jobs/${job.id}/cancel`,{method:'POST',cookie:admin,json:{}});assert.equal((await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[job.id],reprint:true}})).status,409);
  await api(env,`/api/jobs/${job.id}/archive`,{method:'POST',cookie:admin,json:{confirmDelete:true}});assert.equal((await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[job.id],reprint:true}})).status,409);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM print_requests').get().n,0);
 }finally{db.close();}
});
test('concurrent manual reprints reserve once and stale callbacks cannot change the new attempt',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),operator=(await pair(env,admin)).cookie;const{job}=await(await upload(env,admin,await pdf('manual-double-click'))).json();const original=await(await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{}})).json();await api(env,'/api/print/finish',{method:'POST',cookie:operator,json:{requestId:original.requestId,status:'print_requested'}});
  const attempts=await Promise.all([api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[job.id],reprint:true}}),api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[job.id],reprint:true}})]);assert.deepEqual(attempts.map(response=>response.status).sort(),[200,409]);const current=await attempts.find(response=>response.status===200).json();assert.notEqual(current.jobs[0].attemptId,original.jobs[0].attemptId);
  assert.equal((await api(env,'/api/print/finish',{method:'POST',cookie:operator,json:{requestId:original.requestId,status:'print_requested'}})).status,200);assert.equal((await api(env,'/api/print/finish',{method:'POST',cookie:operator,json:{requestId:original.requestId,status:'uncertain'}})).status,409);
  assert.equal((await api(env,`/api/jobs/${job.id}/pdf?requestId=${original.requestId}&attemptId=${original.jobs[0].attemptId}`,{cookie:operator})).status,403);
  const row=db.raw.prepare('SELECT status,attempt_id,request_id FROM jobs WHERE id=?').get(job.id);assert.equal(row.status,'printing');assert.equal(row.attempt_id,current.jobs[0].attemptId);assert.equal(row.request_id,current.requestId);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM attempts WHERE job_id=?').get(job.id).n,2);
 }finally{db.close();}
});
test('a changed current source is never claimed using stale state',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env);const{job}=await(await upload(env,admin,await pdf('manual-cas-current'))).json();
  const original=db.batch.bind(db);db.batch=async statements=>{if(statements[0]?.sql.startsWith('INSERT INTO print_requests'))db.raw.prepare("UPDATE jobs SET status='cancelled' WHERE id=?").run(job.id);return original(statements);};
  const response=await api(env,'/api/print/prepare',{method:'POST',cookie:admin,json:{jobIds:[job.id],reprint:true}});assert.equal(response.status,409);assert.equal(db.raw.prepare('SELECT status FROM jobs WHERE id=?').get(job.id).status,'cancelled');assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM print_requests').get().n,0);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM attempts').get().n,0);
 }finally{db.close();}
});
test('a requeued file keeps its print-history marker and needs explicit manual reprinting',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),operator=(await pair(env,admin)).cookie;const{job}=await(await upload(env,admin,await pdf('history-survives-admin-requeue'))).json();assert.equal(job.hasPrintHistory,false);
  const original=await(await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[job.id]}})).json();assert.equal(original.jobs[0].hasPrintHistory,true);assert.equal(original.jobs[0].attemptId,job.attemptId);
  const finished=await(await api(env,'/api/print/finish',{method:'POST',cookie:operator,json:{requestId:original.requestId,status:'print_requested'}})).json();assert.equal(finished.jobs[0].hasPrintHistory,true);
  const requeued=await api(env,`/api/jobs/${job.id}/requeue`,{method:'POST',cookie:admin,json:{confirmReprint:true}});assert.equal(requeued.status,200);const afterRequeue=(await requeued.json()).job;assert.equal(afterRequeue.status,'pending');assert.equal(afterRequeue.hasPrintHistory,true);assert.equal(afterRequeue.requestedAt,null);
  const listed=await(await api(env,'/api/jobs',{cookie:operator})).json();assert.equal(listed.jobs.find(item=>item.id===job.id).hasPrintHistory,true);
  const automatic=await(await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{}})).json();assert.equal(automatic.jobs.length,0);
  const missingIntent=await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[job.id]}});assert.equal(missingIntent.status,409);assert.equal((await missingIntent.json()).code,'reprint_required');
  const manual=await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[job.id],reprint:true}});assert.equal(manual.status,200);const batch=await manual.json();assert.equal(batch.jobs[0].hasPrintHistory,true);assert.notEqual(batch.jobs[0].attemptId,original.jobs[0].attemptId);assert.notEqual(batch.jobs[0].attemptId,afterRequeue.attemptId);
  const history=db.raw.prepare('SELECT id FROM attempts WHERE job_id=?').all(job.id);assert.equal(history.length,2);assert.ok(history.some(attempt=>attempt.id===original.jobs[0].attemptId));assert.ok(history.some(attempt=>attempt.id===batch.jobs[0].attemptId));
 }finally{db.close();}
});
test('upload exposes only the current file and can restore an earlier hash without losing its history',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),operator=(await pair(env,admin)).cookie,firstBytes=await pdf('singleton-first');const first=(await(await upload(env,admin,firstBytes)).json()).job;
  const printed=await(await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{}})).json();await api(env,'/api/print/finish',{method:'POST',cookie:operator,json:{requestId:printed.requestId,status:'print_requested'}});
  const second=(await(await upload(env,admin,await pdf('singleton-second'))).json()).job;
  for(const cookie of [admin,operator]){const listed=await(await api(env,'/api/jobs',{cookie})).json();assert.deepEqual(listed.jobs.map(job=>job.id),[second.id]);}
  assert.equal(db.raw.prepare('SELECT purged FROM jobs WHERE id=?').get(first.id).purged,1);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM pdf_chunks WHERE job_id=?').get(first.id).n,0);
  const oldPrepare=await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[first.id],reprint:true}});assert.equal(oldPrepare.status,409);assert.equal((await oldPrepare.json()).code,'file_replaced');
  const oldDownload=await api(env,`/api/jobs/${first.id}/pdf?requestId=${printed.requestId}&attemptId=${printed.jobs[0].attemptId}`,{cookie:operator});assert.equal(oldDownload.status,409);assert.equal((await oldDownload.json()).code,'file_replaced');
  const deadline=new Date(Date.now()+72*3600000).toISOString();const restored=await upload(env,admin,firstBytes,{name:'arquivo-atual-restaurado.pdf',dueAt:deadline});assert.equal(restored.status,201);const current=(await restored.json()).job;assert.equal(current.id,first.id);assert.equal(current.filename,'arquivo-atual-restaurado.pdf');assert.equal(current.dueAt,deadline);assert.equal(current.hasPrintHistory,true);assert.equal(current.purged,false);
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM attempts WHERE job_id=?').get(first.id).n,1);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM pdf_chunks WHERE job_id=?').get(second.id).n,0);assert.equal(db.raw.prepare('SELECT purged FROM jobs WHERE id=?').get(second.id).purged,1);
  const currentDownload=await api(env,`/api/jobs/${first.id}/pdf`,{cookie:admin});assert.deepEqual(new Uint8Array(await currentDownload.arrayBuffer()),firstBytes);
  assert.equal((await(await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{}})).json()).jobs.length,0);const reprint=await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[first.id],reprint:true}});assert.equal(reprint.status,200);assert.notEqual((await reprint.json()).jobs[0].attemptId,printed.jobs[0].attemptId);
 }finally{db.close();}
});
test('invalid or partially failed replacement leaves the previous pointer and PDF untouched',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),bytes=await pdf('keep-current-on-failure'),{job}=await(await upload(env,admin,bytes)).json();assert.equal((await upload(env,admin,await pdf('bad-replacement',210,297))).status,400);
  const replacementId=crypto.randomUUID();db.raw.exec("CREATE TRIGGER reject_replacement_pointer BEFORE UPDATE OF value ON settings WHEN NEW.key='current_job_id' BEGIN SELECT RAISE(ABORT,'synthetic_pointer_failure'); END;");
  assert.equal((await upload(env,admin,await pdf('pointer-write-failure-'+replacementId))).status,500);assert.equal(db.raw.prepare('SELECT value FROM settings WHERE key=?').get('current_job_id').value,job.id);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM jobs').get().n,1);
  const listed=await(await api(env,'/api/jobs',{cookie:admin})).json();assert.deepEqual(listed.jobs.map(item=>item.id),[job.id]);const fetched=await api(env,`/api/jobs/${job.id}/pdf`,{cookie:admin});assert.deepEqual(new Uint8Array(await fetched.arrayBuffer()),bytes);assert.equal(db.raw.prepare('SELECT purged FROM jobs WHERE id=?').get(job.id).purged,0);
 }finally{db.close();}
});
test('replacement and print preparation cannot reserve or destroy the wrong current file',async()=>{
 const{db,env}=await fixture();try{const admin=await login(env),operator=(await pair(env,admin)).cookie;const first=(await(await upload(env,admin,await pdf('stale-current-before-claim'))).json()).job,newBytes=await pdf('new-current-wins-race');const original=db.batch.bind(db);let swapped=false,newId;
  db.batch=async statements=>{if(!swapped&&statements[0]?.sql.startsWith('INSERT INTO print_requests')){swapped=true;const response=await upload(env,admin,newBytes);assert.equal(response.status,201);newId=(await response.json()).job.id;}return original(statements);};
  const stale=await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[first.id]}});assert.equal(stale.status,409);assert.equal((await stale.json()).code,'file_replaced');assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM print_requests').get().n,0);
  const current=await(await api(env,'/api/jobs',{cookie:operator})).json();assert.deepEqual(current.jobs.map(job=>job.id),[newId]);
  const active=await api(env,'/api/print/prepare',{method:'POST',cookie:operator,json:{jobIds:[newId]}});assert.equal(active.status,200);const blocked=await upload(env,admin,await pdf('replacement-during-active-print'));assert.equal(blocked.status,409);assert.equal(db.raw.prepare('SELECT value FROM settings WHERE key=?').get('current_job_id').value,newId);assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM pdf_chunks WHERE job_id=?').get(newId).n,1);
 }finally{db.close();}
});
