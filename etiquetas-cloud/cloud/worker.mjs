import pdfLib from '../vendor/pdf-lib.cjs';

const { PDFDocument } = pdfLib;
const MAX_PDF = 20 * 1024 * 1024, CHUNK = 512 * 1024, BATCH_BYTES = 40 * 1024 * 1024;
const LEASE_MS = 5 * 60 * 1000, ADMIN_MS = 8 * 60 * 60 * 1000, OPERATOR_MS = 180 * 24 * 60 * 60 * 1000;
const COOKIE = '__Host-durvex_session';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();
class HttpError extends Error { constructor(status, message, code='request_error') { super(message); this.status=status; this.code=code; } }
const fail = (status,message,code) => { throw new HttpError(status,message,code); };
const nowIso = () => new Date().toISOString();
const digest = async value => [...new Uint8Array(await crypto.subtle.digest('SHA-256', typeof value==='string'?encoder.encode(value):value))].map(n=>n.toString(16).padStart(2,'0')).join('');
const randomToken = () => [...crypto.getRandomValues(new Uint8Array(32))].map(n=>n.toString(16).padStart(2,'0')).join('');
const equalText = async (left,right) => {const first=await digest(left),second=await digest(right);let different=0;for(let i=0;i<first.length;i++)different|=first.charCodeAt(i)^second.charCodeAt(i);return different===0;};
const bytesHex = bytes => [...bytes].map(value=>value.toString(16).padStart(2,'0')).join('');
const fromHex = value => Uint8Array.from(value.match(/.{2}/g)||[],part=>parseInt(part,16));
async function passwordHash(password,salt=crypto.getRandomValues(new Uint8Array(32))) {
 const key=await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveBits']);
 const hash=new Uint8Array(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt,iterations:100000},key,256));
 return {algorithm:'PBKDF2-SHA256',iterations:100000,salt:bytesHex(salt),hash:bytesHex(hash)};
}
async function verifyPassword(password,stored,fallback) {
 if(!stored)return typeof fallback==='string'&&await equalText(password,fallback);
 let value;try{value=JSON.parse(stored);}catch{fail(503,'A configuração de acesso precisa de atenção.','invalid_auth_config');}
 if(value.algorithm!=='PBKDF2-SHA256'||value.iterations!==100000||!/^[a-f0-9]{64}$/.test(value.salt||'')||!/^[a-f0-9]{64}$/.test(value.hash||''))fail(503,'A configuração de acesso precisa de atenção.','invalid_auth_config');
 return equalText((await passwordHash(password,fromHex(value.salt))).hash,value.hash);
}
const cookie = (token,ms) => `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.floor(ms/1000)}`;
const rows = value => value?.results || [];
const JOBS_SELECT='SELECT j.*, EXISTS(SELECT 1 FROM attempts a WHERE a.job_id=j.id) AS has_print_history FROM jobs j';
const CURRENT_ID_SQL="COALESCE((SELECT value FROM settings WHERE key='current_job_id'),(SELECT id FROM jobs WHERE purged=0 ORDER BY created_at DESC,rowid DESC LIMIT 1))";
const toJob = row => ({id:row.id,title:row.title,filename:row.filename,bytes:row.bytes,pages:row.pages,sha256:row.sha256,dueAt:row.due_at,status:row.status,createdAt:row.created_at,updatedAt:row.updated_at,requestedAt:row.requested_at,attemptId:row.attempt_id,error:row.error,purged:Boolean(row.purged),hasPrintHistory:Boolean(row.has_print_history),printedAt:null,submittedAt:null});

function response(value,status=200,extra={}) { return new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',...extra}}); }
function decodeHeader(request,name,fallback='') { try { return decodeURIComponent(request.headers.get(name)||fallback).normalize('NFC'); } catch { fail(400,'O nome do arquivo não pôde ser lido.','invalid_header'); } }
function filename(value) { const name=value.replaceAll('\\','/').split('/').pop().replace(/[\u0000-\u001f\u007f]/g,'').slice(0,180); if(!name||!/^.+\.pdf$/i.test(name))fail(400,'Selecione um arquivo PDF.','invalid_filename'); return name; }
function dueAt(value) { if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(value)||!Number.isFinite(Date.parse(value)))fail(400,'Informe a data e o horário de envio.','invalid_due_at'); return new Date(value).toISOString(); }
async function readBytes(request,limit) {
 const advertised=Number(request.headers.get('Content-Length'));
 if(Number.isFinite(advertised)&&advertised>limit)fail(413,'O arquivo passa do limite permitido.','too_large');
 const reader=request.body?.getReader(); if(!reader)return new Uint8Array();
 const chunks=[];let length=0;
 try { for(;;) { const {done,value}=await reader.read();if(done)break;length+=value.byteLength;if(length>limit){await reader.cancel();fail(413,'O arquivo passa do limite permitido.','too_large');}chunks.push(value); } } finally { reader.releaseLock(); }
 const output=new Uint8Array(length);let at=0;for(const chunk of chunks){output.set(chunk,at);at+=chunk.length;}return output;
}
async function readJson(request) { if(!/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type')||''))fail(415,'Envie os dados no formato JSON.','content_type');const bytes=await readBytes(request,16384);try{return JSON.parse(new TextDecoder().decode(bytes)||'{}');}catch{fail(400,'Os dados enviados são inválidos.','invalid_json');} }
async function inspectPdf(bytes) {
 let document;try{document=await PDFDocument.load(bytes,{ignoreEncryption:false,updateMetadata:false});}catch{fail(400,'Não consegui ler este PDF. Envie uma etiqueta sem senha.','PDF_INVALID');}
 if(document.isEncrypted)fail(400,'Envie o PDF sem senha.','PDF_ENCRYPTED');
 const pages=document.getPages();if(!pages.length||pages.length>500)fail(400,'O PDF deve ter de 1 a 500 páginas.','PDF_PAGES');
 for(let i=0;i<pages.length;i++){const page=pages[i],size=page.getSize(),rotation=((page.getRotation()?.angle||0)%360+360)%360;if(Math.abs(size.width-100*72/25.4)>2.8||Math.abs(size.height-150*72/25.4)>2.8||rotation!==0)fail(400,`A página ${i+1} não está em 100 × 150 mm na posição vertical. O sistema não reduz arquivos A4.`,'PDF_BAD_LABEL_SIZE');}
 return pages.length;
}
async function expire(db) {
 const at=nowIso(),message='O navegador não confirmou o pedido de impressão. Confira o papel antes de liberar outra tentativa.';
 await db.batch([
 db.prepare("UPDATE attempts SET status='uncertain',finished_at=?,error=? WHERE status='printing' AND request_id IN (SELECT id FROM print_requests WHERE status='printing' AND lease_until<=?)").bind(at,message,at),
 db.prepare("UPDATE jobs SET status='uncertain',updated_at=?,error=? WHERE status='printing' AND request_id IN (SELECT id FROM print_requests WHERE status='printing' AND lease_until<=?)").bind(at,message,at),
 db.prepare("UPDATE print_requests SET status='uncertain',updated_at=?,error=?,lease_until=NULL WHERE status='printing' AND lease_until<=?").bind(at,message,at)
 ]);
}
async function session(request,db) {
 const token=(request.headers.get('Cookie')||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(COOKIE+'='))?.slice(COOKIE.length+1);
 if(!token||!/^[a-f0-9]{64}$/.test(token))return null;
 const row=await db.prepare('SELECT * FROM sessions WHERE token_hash=? AND expires_at>?').bind(await digest(token),nowIso()).first();
 if(!row)return null;if(row.role==='operator'&&!await db.prepare('SELECT id FROM devices WHERE id=? AND active=1').bind(row.device_id).first())return null;
 return row;
}
async function device(db) { const row=await db.prepare('SELECT * FROM devices WHERE active=1 ORDER BY created_at DESC LIMIT 1').first();return row?{id:row.id,name:row.name,lastSeenAt:row.last_seen_at,createdAt:row.created_at}:null; }
async function currentJob(db) { return db.prepare(JOBS_SELECT+` WHERE j.id=(${CURRENT_ID_SQL}) AND j.purged=0`).first(); }
async function listJobs(db) { const job=await currentJob(db);return job?[toJob(job)]:[]; }
function requireRole(current,role) { if(!current)fail(401,'Entre para continuar.','unauthenticated');if(role&&current.role!==role)fail(403,'Esta ação precisa da área de administração.','forbidden'); }
const actor = current => current.role==='admin'?'admin':current.device_id;
async function throttleKey(request,action) { const address=request.headers.get('CF-Connecting-IP')||'local';return digest(`${action}:${address}:${Math.floor(Date.now()/600000)}`); }
async function checkThrottle(db,key) { const row=await db.prepare('SELECT count FROM auth_failures WHERE key=? AND expires_at>?').bind(key,nowIso()).first();if(row?.count>=10)fail(429,'Muitas tentativas. Aguarde alguns minutos e tente novamente.','rate_limited'); }
async function badAuth(db,key) { await db.prepare('INSERT INTO auth_failures(key,count,expires_at) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1').bind(key,new Date(Date.now()+600000).toISOString()).run(); }
async function loadPdf(db,job) {
 const parts=Math.ceil(job.bytes/CHUNK),metadata=await db.prepare('SELECT COUNT(*) AS parts,COALESCE(SUM(LENGTH(bytes)),0) AS bytes FROM pdf_chunks WHERE job_id=?').bind(job.id).first();
 if(metadata.parts!==parts||metadata.bytes!==job.bytes)fail(409,'O PDF armazenado está incompleto.','pdf_integrity');
 const output=new Uint8Array(job.bytes);let offset=0;
 // D1 may expose BLOBs as arrays of numbers. Bound temporary decoded responses
 // to four chunks rather than materializing a full 20 MiB PDF as JS arrays.
 for(let start=0;start<parts;start+=4){
  const group=await db.batch(Array.from({length:Math.min(4,parts-start)},(_,n)=>db.prepare('SELECT part,bytes FROM pdf_chunks WHERE job_id=? AND part=?').bind(job.id,start+n)));
  for(let n=0;n<group.length;n++){
   const index=start+n,row=rows(group[n])[0];if(!row||row.part!==index)fail(409,'O PDF precisa ser conferido antes da impressão.','pdf_integrity');
   let bytes=row.bytes;if(Array.isArray(bytes))bytes=Uint8Array.from(bytes);else if(bytes instanceof ArrayBuffer)bytes=new Uint8Array(bytes);else if(ArrayBuffer.isView(bytes))bytes=new Uint8Array(bytes.buffer,bytes.byteOffset,bytes.byteLength);else fail(409,'O PDF armazenado está incompleto.','pdf_integrity');
   const expected=Math.min(CHUNK,job.bytes-index*CHUNK);if(bytes.byteLength!==expected||offset+bytes.byteLength>output.byteLength)fail(409,'O PDF armazenado está incompleto.','pdf_integrity');output.set(bytes,offset);offset+=bytes.byteLength;
  }
 }
 if(offset!==job.bytes||await digest(output)!==job.sha256)fail(409,'O PDF precisa ser conferido antes da impressão.','pdf_integrity');return output;
}

async function route(request,env) {
 const url=new URL(request.url),path=url.pathname.replace(/\/$/,'')||'/',db=env.DB;
 if(!path.startsWith('/api/'))return env.ASSETS.fetch(request);
 if(path==='/api/health'&&request.method==='GET')return response({ok:true,storage:'cloud'});
 if(!db)fail(503,'A central online ainda está sendo configurada.','not_configured');
 if(!['GET','HEAD'].includes(request.method)) { if(request.headers.get('Origin')!==url.origin)fail(403,'Abra esta ação pela central de etiquetas.','origin_not_allowed'); }
 const credential=(await db.prepare("SELECT value FROM settings WHERE key='admin_password_hash'").first())?.value||null;
 const fallbackConfigured=typeof env.ADMIN_PASSWORD==='string'&&env.ADMIN_PASSWORD.length>=12;
 const setupConfigured=typeof env.SETUP_TOKEN==='string'&&env.SETUP_TOKEN.length>=32;
 if(!credential&&!fallbackConfigured&&!setupConfigured)fail(503,'A central online ainda está sendo configurada.','not_configured');
 const setupRequired=!credential&&!fallbackConfigured;
 const pairPepper=credential||env.ADMIN_PASSWORD||env.SETUP_TOKEN;
 await expire(db);
 if(path==='/api/setup'&&request.method==='POST') {
  const key=await throttleKey(request,'setup');await checkThrottle(db,key);const input=await readJson(request);
  if(!setupConfigured||typeof input.token!=='string'||!await equalText(input.token,env.SETUP_TOKEN)){await badAuth(db,key);fail(401,'O link de configuração é inválido.','invalid_setup_token');}
  if(credential)fail(409,'O acesso da central já foi configurado. Entre com sua senha.','already_configured');
  if(typeof input.password!=='string'||input.password.length<12||input.password.length>256)fail(400,'Crie uma senha com 12 a 256 caracteres.','invalid_password');
  const value=JSON.stringify(await passwordHash(input.password)),token=randomToken(),tokenHash=await digest(token),until=new Date(Date.now()+ADMIN_MS).toISOString();
  const result=await db.batch([
   db.prepare("INSERT INTO settings(key,value) VALUES('admin_password_hash',?) ON CONFLICT(key) DO NOTHING RETURNING key").bind(value),
   db.prepare("INSERT INTO sessions(token_hash,role,device_id,expires_at) SELECT ?,'admin',NULL,? WHERE EXISTS(SELECT 1 FROM settings WHERE key='admin_password_hash' AND value=?)").bind(tokenHash,until,value)
  ]);
  if(!rows(result[0]).length)fail(409,'O acesso da central já foi configurado. Entre com sua senha.','already_configured');
  return response({authenticated:true,role:'admin',setupRequired:false},201,{'Set-Cookie':cookie(token,ADMIN_MS)});
 }
 if(path==='/api/login'&&request.method==='POST') {
  if(setupRequired)fail(409,'Crie sua senha pelo link privado de configuração.','setup_required');
  const key=await throttleKey(request,'login');await checkThrottle(db,key);const input=await readJson(request),password=typeof input.password==='string'&&input.password.length<=256?input.password:'';
  if(!await verifyPassword(password,credential,env.ADMIN_PASSWORD)){await badAuth(db,key);fail(401,'Senha incorreta.','invalid_credentials');}
  const token=randomToken();await db.prepare("INSERT INTO sessions(token_hash,role,device_id,expires_at) VALUES(?,'admin',NULL,?)").bind(await digest(token),new Date(Date.now()+ADMIN_MS).toISOString()).run();
  return response({authenticated:true,role:'admin'},200,{'Set-Cookie':cookie(token,ADMIN_MS)});
 }
 const current=await session(request,db);
 if(path==='/api/session'&&request.method==='GET')return response({authenticated:Boolean(current),role:current?.role||null,setupRequired,device:current?.role==='operator'?await device(db):null});
 if(path==='/api/logout'&&request.method==='POST'){if(current)await db.prepare('DELETE FROM sessions WHERE token_hash=?').bind(current.token_hash).run();return response({ok:true},200,{'Set-Cookie':cookie('',0)});}
 if(path==='/api/operator/pair'&&request.method==='POST') {
  const key=await throttleKey(request,'pair');await checkThrottle(db,key);const input=await readJson(request),code=String(input.code||'');if(!/^\d{6}$/.test(code)){await badAuth(db,key);fail(400,'Digite o código de seis números.','invalid_code');}
  const codeHash=await digest(pairPepper+':pair:'+code),at=nowIso(),id=crypto.randomUUID(),token=randomToken(),tokenHash=await digest(token),name=String(input.name||'Computador do Osmir').trim().slice(0,80)||'Computador do Osmir';
  const result=await db.batch([
   db.prepare('INSERT INTO devices(id,name,active,created_at,last_seen_at) SELECT ?,?,1,?,? FROM pair_codes WHERE code_hash=? AND expires_at>? AND (replace_device=1 OR NOT EXISTS(SELECT 1 FROM devices WHERE active=1)) RETURNING id').bind(id,name,at,at,codeHash,at),
   db.prepare("DELETE FROM sessions WHERE role='operator' AND EXISTS(SELECT 1 FROM devices WHERE id=?)").bind(id),
   db.prepare('UPDATE devices SET active=0 WHERE id!=? AND EXISTS(SELECT 1 FROM devices WHERE id=?)').bind(id,id),
   db.prepare("INSERT INTO sessions(token_hash,role,device_id,expires_at) SELECT ?,'operator',?,? WHERE EXISTS(SELECT 1 FROM devices WHERE id=?)").bind(tokenHash,id,new Date(Date.now()+OPERATOR_MS).toISOString(),id),
   db.prepare('DELETE FROM pair_codes WHERE code_hash=? AND EXISTS(SELECT 1 FROM devices WHERE id=?)').bind(codeHash,id)
  ]);
  if(!rows(result[0]).length){await badAuth(db,key);fail(401,'Código inválido, já usado ou vencido. Peça um novo código.','invalid_code');}
  return response({authenticated:true,role:'operator',device:await device(db)},200,{'Set-Cookie':cookie(token,OPERATOR_MS)});
 }
 requireRole(current);
 if(path==='/api/jobs'&&request.method==='GET')return response({jobs:await listJobs(db),device:await device(db),transportError:null});
 if(path==='/api/transport'&&request.method==='GET')return response({mode:'cloud',configured:true});
 if(path==='/api/pair-codes'&&request.method==='POST') {
  requireRole(current,'admin');const input=await readJson(request);if(await db.prepare("SELECT id FROM print_requests WHERE status='printing'").first())fail(409,'Espere a impressão atual terminar antes de conectar outro computador.','print_in_progress');
  if(await device(db)&&input.replaceDevice!==true)fail(409,'Já existe um computador conectado. Confirme a substituição.','replace_device_required');
  const code=String(100000+crypto.getRandomValues(new Uint32Array(1))[0]%900000),expiresAt=new Date(Date.now()+LEASE_MS).toISOString();
  await db.batch([db.prepare('DELETE FROM pair_codes'),db.prepare('INSERT INTO pair_codes(code_hash,expires_at,replace_device) VALUES(?,?,?)').bind(await digest(pairPepper+':pair:'+code),expiresAt,input.replaceDevice===true?1:0)]);
  return response({code,expiresAt});
 }
 if(path==='/api/operator/heartbeat'&&request.method==='POST') {if(current.role==='operator')await db.prepare('UPDATE devices SET last_seen_at=? WHERE id=? AND active=1').bind(nowIso(),current.device_id).run();return response({device:await device(db)});}
 if(path==='/api/jobs'&&request.method==='POST') {
  requireRole(current,'admin');if(!/^application\/pdf(?:;|$)/i.test(request.headers.get('Content-Type')||''))fail(415,'Envie um PDF de etiquetas.','content_type');
  if(await db.prepare("SELECT id FROM print_requests WHERE status='printing'").first())fail(409,'Aguarde a impressão atual terminar antes de substituir o arquivo.','printing_active');
  const name=filename(decodeHeader(request,'X-Filename')),title=decodeHeader(request,'X-Title',name.replace(/\.pdf$/i,'')).trim().slice(0,180)||name,date=dueAt(request.headers.get('X-Due-At')),bytes=await readBytes(request,MAX_PDF);
  if(!bytes.length)fail(400,'O PDF está vazio.','PDF_EMPTY');const pages=await inspectPdf(bytes),sha=await digest(bytes),existing=await db.prepare('SELECT id FROM jobs WHERE sha256=?').bind(sha).first();
  if(existing&&existing.id===(await currentJob(db))?.id)fail(409,'Este já é o arquivo atual. Use Imprimir ou Reimprimir na tela de impressão.','duplicate_pdf');
  const id=existing?.id||crypto.randomUUID(),at=nowIso(),attempt=crypto.randomUUID(),statements=existing?[
   db.prepare("UPDATE jobs SET title=?,filename=?,bytes=?,pages=?,due_at=?,status='pending',created_at=?,updated_at=?,attempt_id=?,request_id=NULL,requested_at=NULL,error=NULL,purged=0 WHERE id=?").bind(title,name,bytes.length,pages,date,at,at,attempt,id),
   db.prepare('DELETE FROM pdf_chunks WHERE job_id=?').bind(id)
  ]:[db.prepare("INSERT INTO jobs(id,title,filename,bytes,pages,sha256,due_at,status,created_at,updated_at,attempt_id) VALUES(?,?,?,?,?,?,?,'pending',?,?,?)").bind(id,title,name,bytes.length,pages,sha,date,at,at,attempt)];
  for(let start=0,part=0;start<bytes.length;start+=CHUNK,part++)statements.push(db.prepare('INSERT INTO pdf_chunks(job_id,part,bytes) VALUES(?,?,?)').bind(id,part,bytes.buffer.slice(bytes.byteOffset+start,bytes.byteOffset+Math.min(start+CHUNK,bytes.length))));
  statements.push(db.prepare("INSERT INTO settings(key,value) VALUES('current_job_id',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(id));
  // Replace the previous PDF only after the new source and pointer are ready.
  // D1 rolls the entire batch back if any write or active-print guard fails.
  statements.push(db.prepare('DELETE FROM pdf_chunks WHERE job_id!=?').bind(id),db.prepare('UPDATE jobs SET purged=1 WHERE id!=? AND purged=0').bind(id));
  await db.batch(statements);return response({job:toJob(await db.prepare(JOBS_SELECT+' WHERE j.id=?').bind(id).first())},201);
 }
 const jobMatch=path.match(/^\/api\/jobs\/([0-9a-f-]{36})(?:\/(cancel|requeue|pdf|archive))?$/);
 if(jobMatch) {
  const [,id,action]=jobMatch;if(!UUID.test(id))fail(404,'Arquivo não encontrado.','not_found');const job=await db.prepare(JOBS_SELECT+' WHERE j.id=?').bind(id).first();if(!job)fail(404,'Arquivo não encontrado.','not_found');
  if(action==='pdf'&&request.method==='GET') {
   if(current.role!=='admin'&&(await currentJob(db))?.id!==id)fail(409,'Este arquivo foi substituído. Atualize a tela para abrir o arquivo atual.','file_replaced');
   if(job.purged)fail(410,'Este PDF já foi arquivado.','pdf_archived');
   if(current.role!=='admin'){const requestId=url.searchParams.get('requestId'),attemptId=url.searchParams.get('attemptId');if(!UUID.test(requestId||'')||job.request_id!==requestId||job.attempt_id!==attemptId||job.status!=='printing'||!await db.prepare("SELECT id FROM print_requests WHERE id=? AND actor_id=? AND status='printing'").bind(requestId,actor(current)).first())fail(403,'Esta tentativa de impressão não está liberada.','attempt_mismatch');}
   const bytes=await loadPdf(db,job);return new Response(bytes,{headers:{'Content-Type':'application/pdf','Content-Length':String(bytes.length),'Content-Disposition':"inline; filename*=UTF-8''"+encodeURIComponent(job.filename),'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','X-Content-SHA256':job.sha256}});
  }
  requireRole(current,'admin');const input=await readJson(request);if(request.method!=='POST')fail(405,'Ação não disponível.','method_not_allowed');const at=nowIso();
  if(action==='cancel'){const updated=rows(await db.prepare("UPDATE jobs SET status='cancelled',updated_at=? WHERE id=? AND status='pending' RETURNING *").bind(at,id).all());if(!updated.length)fail(409,'Este arquivo já saiu da fila. Confira a impressão.','already_started');return response({job:toJob({...updated[0],has_print_history:job.has_print_history})});}
  if(action==='requeue'){
   if(job.purged)fail(410,'O PDF foi arquivado e não pode ser reimpresso.','pdf_archived');if(!['cancelled','uncertain','print_requested','failed'].includes(job.status))fail(409,'Este arquivo já está na fila ou em impressão.','already_queued');if(['uncertain','print_requested'].includes(job.status)&&input.confirmReprint!==true)fail(409,'Confira o papel e confirme a reimpressão.','confirm_reprint_required');await loadPdf(db,job);
   const updated=rows(await db.prepare("UPDATE jobs SET status='pending',updated_at=?,attempt_id=?,request_id=NULL,requested_at=NULL,error=NULL WHERE id=? AND attempt_id=? AND status=? AND purged=0 RETURNING *").bind(at,crypto.randomUUID(),id,job.attempt_id,job.status).all());if(!updated.length)fail(409,'A tentativa já mudou ou o PDF foi arquivado. Atualize a fila.','attempt_mismatch');return response({job:toJob({...updated[0],has_print_history:job.has_print_history})});
  }
  if(action==='archive'){
   if(input.confirmDelete!==true)fail(409,'Confirme a remoção do PDF.','confirm_delete_required');if(['pending','printing'].includes(job.status))fail(409,'Retire o arquivo da fila antes de arquivar.','already_started');
   const archived=await db.batch([
    db.prepare("DELETE FROM pdf_chunks WHERE job_id=? AND EXISTS(SELECT 1 FROM jobs WHERE id=? AND attempt_id=? AND status=? AND status NOT IN ('pending','printing'))").bind(id,id,job.attempt_id,job.status),
    db.prepare("UPDATE jobs SET purged=1,updated_at=? WHERE id=? AND attempt_id=? AND status=? AND status NOT IN ('pending','printing') RETURNING *").bind(at,id,job.attempt_id,job.status)
   ]);if(!rows(archived[1]).length)fail(409,'A fila mudou. Confira a tentativa antes de arquivar.','attempt_mismatch');return response({job:toJob({...rows(archived[1])[0],has_print_history:job.has_print_history})});
  }
 }
 if(path==='/api/print/prepare'&&request.method==='POST') {
  const input=await readJson(request);if(input.jobIds!==undefined&&(!Array.isArray(input.jobIds)||input.jobIds.length>20||input.jobIds.some(id=>!UUID.test(id))))fail(400,'Seleção de arquivos inválida.','invalid_job_ids');
  if(input.reprint!==undefined&&typeof input.reprint!=='boolean')fail(400,'Informe corretamente a intenção de reimpressão.','invalid_reprint');
  const manualReprint=input.reprint===true;
  if(manualReprint&&(!Array.isArray(input.jobIds)||!input.jobIds.length))fail(400,'Escolha explicitamente os arquivos que deseja reimprimir.','explicit_reprint_selection_required');
  if(await db.prepare("SELECT id FROM print_requests WHERE status='printing'").first())fail(409,'Uma impressão já está sendo preparada. Aguarde e confira o papel.','printing_active');
  // due_at is the posting deadline, not a release date. Every pending file is
  // printable immediately so tomorrow's orders can be packed the day before.
  const activeFile=await currentJob(db);
  if(input.jobIds?.some(id=>id!==activeFile?.id))fail(409,'Este arquivo foi substituído. Atualize a tela para abrir o arquivo atual.','file_replaced');
  const eligible=activeFile&&(manualReprint?['pending','print_requested','failed','uncertain'].includes(activeFile.status):activeFile.status==='pending');
  const selected=eligible&&(!input.jobIds||input.jobIds.includes(activeFile.id))&&(!activeFile.has_print_history||manualReprint||Boolean(input.jobIds))?[activeFile]:[];
  if(!manualReprint&&input.jobIds&&selected.some(job=>job.has_print_history))fail(409,'Este arquivo já tem histórico de impressão. Escolha Reimprimir para criar outra tentativa.','reprint_required');
  if(input.jobIds&&selected.length!==new Set(input.jobIds).size)fail(409,'Algum arquivo já mudou de situação. Atualize a fila antes de imprimir.','selection_changed');
  if(!selected.length)return response({requestId:crypto.randomUUID(),preparedAt:nowIso(),jobs:[]});
  if(selected.length>20||selected.reduce((n,j)=>n+j.bytes,0)>BATCH_BYTES||selected.reduce((n,j)=>n+j.pages,0)>500)fail(413,'O lote passa de 40 MB, 500 etiquetas ou 20 arquivos. Peça para preparar um PDF com o lote completo ou reduzir a seleção.','batch_too_large');
  // Validate every stored source before reserving any job; do not silently skip a damaged PDF.
  for(const job of selected)await loadPdf(db,job);
  const requestId=crypto.randomUUID(),at=nowIso(),until=new Date(Date.now()+LEASE_MS).toISOString();
  const conditions=selected.map(()=>'(id=? AND attempt_id=? AND status=? AND purged=0)').join(' OR '),identities=selected.flatMap(job=>[job.id,job.attempt_id,job.status]);
  // Validate the complete old selection inside the transaction. A concurrent
  // archive, cancellation, requeue or manual request makes the whole claim fail.
  // Every explicit manual reprint gets a fresh ID, even when an administrator
  // previously requeued the file. Existing attempt rows remain untouched.
  const result=await db.batch([
   db.prepare(`INSERT INTO print_requests(id,actor_id,status,created_at,updated_at,lease_until) SELECT ?,?,'printing',?,?,? WHERE (SELECT COUNT(*) FROM jobs WHERE (${conditions}) AND id=(${CURRENT_ID_SQL}))=?`).bind(requestId,actor(current),at,at,until,...identities,selected.length),
   ...selected.map(job=>db.prepare("UPDATE jobs SET status='printing',request_id=?,updated_at=?,error=NULL,attempt_id=? WHERE id=? AND attempt_id=? AND status=? AND purged=0 AND EXISTS(SELECT 1 FROM print_requests WHERE id=?) RETURNING *").bind(requestId,at,manualReprint?crypto.randomUUID():job.attempt_id,job.id,job.attempt_id,job.status,requestId)),
   db.prepare("INSERT INTO attempts(id,job_id,request_id,status,started_at) SELECT attempt_id,id,?,'printing',? FROM jobs WHERE request_id=? AND status='printing'").bind(requestId,at,requestId)
  ]);
  const claimed=result.slice(1,1+selected.length).flatMap(rows);if(claimed.length!==selected.length){if((await currentJob(db))?.id!==selected[0]?.id)fail(409,'Este arquivo foi substituído. Atualize a tela para abrir o arquivo atual.','file_replaced');fail(409,'A fila mudou. Atualize antes de imprimir.','selection_changed');}
  return response({requestId,preparedAt:at,jobs:claimed.map(job=>toJob({...job,has_print_history:1}))});
 }
 if(path==='/api/print/finish'&&request.method==='POST') {
  const input=await readJson(request);if(!UUID.test(input.requestId||'')||!['print_requested','uncertain'].includes(input.status))fail(400,'Resultado de impressão inválido.','invalid_result');
  const print=await db.prepare('SELECT * FROM print_requests WHERE id=?').bind(input.requestId).first();if(!print||print.actor_id!==actor(current))fail(403,'Esta solicitação pertence a outro computador.','attempt_mismatch');
  if(print.status!=='printing'){if(print.status!==input.status)fail(409,'Esta tentativa já foi encerrada. Confira o papel.','attempt_mismatch');return response({jobs:rows(await db.prepare(JOBS_SELECT+' WHERE j.request_id=?').bind(print.id).all()).map(toJob)});}
  const at=nowIso(),error=input.status==='uncertain'?String(input.error||'Confira a impressão antes de tentar novamente.').slice(0,1000):null;
  await db.batch([
   db.prepare("UPDATE jobs SET status=?,updated_at=?,requested_at=?,error=? WHERE request_id=? AND status='printing' AND EXISTS(SELECT 1 FROM print_requests WHERE id=? AND status='printing')").bind(input.status,at,input.status==='print_requested'?at:null,error,print.id,print.id),
   db.prepare("UPDATE attempts SET status=?,finished_at=?,error=? WHERE request_id=? AND status='printing' AND EXISTS(SELECT 1 FROM print_requests WHERE id=? AND status='printing')").bind(input.status,at,error,print.id,print.id),
   db.prepare("UPDATE print_requests SET status=?,updated_at=?,lease_until=NULL,error=? WHERE id=? AND status='printing'").bind(input.status,at,error,print.id)
  ]);return response({jobs:rows(await db.prepare(JOBS_SELECT+' WHERE j.request_id=?').bind(print.id).all()).map(toJob)});
 }
 fail(404,'Ação não encontrada.','not_found');
}

export default {
 async fetch(request,env) {
  try{return await route(request,env);}catch(error){
   if(error instanceof HttpError)return response({error:error.message,code:error.code},error.status);
   const message=String(error?.message||error);
   if(/storage_capacity/.test(message))return response({error:'O espaço privado está cheio. Arquive PDFs antigos na central antes de enviar mais.',code:'storage_capacity'},507);
   if(/one_active_print_request|UNIQUE constraint failed:.*print_requests|print_in_progress/.test(message))return response({error:'Uma impressão já está em andamento. Confira antes de repetir.',code:'printing_active'},409);
   if(/UNIQUE constraint failed: jobs.sha256/.test(message))return response({error:'Este PDF já foi enviado. Confira a fila.',code:'duplicate_pdf'},409);
   console.error('DURVEX API error',error?.name||'Error');return response({error:'A central não conseguiu concluir a operação. Atualize e confira a fila antes de repetir.',code:'server_error'},500);
  }
 },
 async scheduled(_event,env){if(env.DB){
  await expire(env.DB);const at=nowIso(),configuredDays=Number(env.PDF_RETENTION_DAYS);
  const cleanup=[
   env.DB.prepare('DELETE FROM sessions WHERE expires_at<=?').bind(at),env.DB.prepare('DELETE FROM pair_codes WHERE expires_at<=?').bind(at),env.DB.prepare('DELETE FROM auth_failures WHERE expires_at<=?').bind(at),
  ];
  // PDFs have no automatic expiry by default. Optional retention must be an
  // explicit positive runtime setting; the storage quota still applies.
  if(Number.isFinite(configuredDays)&&configuredDays>0){
   const cutoff=new Date(Date.now()-Math.min(configuredDays,3650)*86400000).toISOString();
   cleanup.push(env.DB.prepare("DELETE FROM pdf_chunks WHERE job_id IN (SELECT id FROM jobs WHERE purged=0 AND status IN ('print_requested','cancelled','failed') AND updated_at<?)").bind(cutoff),env.DB.prepare("UPDATE jobs SET purged=1 WHERE purged=0 AND status IN ('print_requested','cancelled','failed') AND updated_at<?").bind(cutoff));
  }
  await env.DB.batch(cleanup);
 }}
};
export const limits=Object.freeze({maxPdf:MAX_PDF,chunk:CHUNK,maxBatchBytes:BATCH_BYTES,leaseMs:LEASE_MS});
