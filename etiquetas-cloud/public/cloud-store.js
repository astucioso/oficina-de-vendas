(function (global) {
  'use strict';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const HASH = /^[0-9a-f]{64}$/;
  const MAX_BATCH_BYTES = 40 * 1024 * 1024;
  const MAX_FILE_BYTES = 20 * 1024 * 1024;
  const MAX_PAGES = 500;
  function issue(message, status, code) { const error = new Error(message); if (status) error.status = status; if (code) error.code = code; return error; }
  async function request(path, { method = 'GET', json, body, headers = {} } = {}) {
    const fields = new Headers(headers);
    if (json !== undefined) fields.set('Content-Type', 'application/json');
    const response = await global.fetch(path, { method, headers: fields, body: json !== undefined ? JSON.stringify(json) : body, credentials: 'same-origin', cache: 'no-store' });
    let result;
    try { result = await response.json(); } catch { result = null; }
    if (!response.ok) throw issue(typeof result?.error === 'string' ? result.error : result?.error?.message || result?.message || 'A central não respondeu. Confira a internet e tente novamente.', response.status, result?.code);
    return result;
  }
  class DurvexCloudStore {
    constructor() { this.role = null; this.device = null; }
    async session() { return request('/api/session'); }
    async init() {
      const session = await this.session();
      if (!session?.authenticated || !['admin', 'operator'].includes(session.role)) throw issue('Conecte este computador com o código da central.', 401, 'not_connected');
      this.role = session.role; this.device = session.device || null;
      return this;
    }
    async pair(code, name = 'Computador da impressão') {
      if (!/^\d{6}$/.test(String(code))) throw issue('Digite o código de 6 dígitos da central.', 400, 'invalid_pair_code');
      const result = await request('/api/operator/pair', { method: 'POST', json: { code: String(code), name } });
      await this.init();
      return result;
    }
    async listJobs() { return request('/api/jobs'); }
    async upload({ filename, title, dueAt, bytes }) { const result = await request('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-Filename': encodeURIComponent(filename), 'X-Title': encodeURIComponent(title || filename), 'X-Due-At': dueAt }, body: bytes }); return result.job; }
    async cancel(id) { const result = await request(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', json: {} }); return result.job; }
    async requeue(id, options = {}) { const result = await request(`/api/jobs/${encodeURIComponent(id)}/requeue`, { method: 'POST', json: options }); return result.job; }
    async browserHeartbeat() { const result = await request('/api/operator/heartbeat', { method: 'POST', json: {} }); this.device = result.device || this.device; return this.device; }
    async prepareBrowserPrint(options = {}) {
      const prepared = await request('/api/print/prepare', { method: 'POST', json: options });
      if (prepared && Array.isArray(prepared.jobs) && prepared.jobs.length === 0) return prepared;
      try {
        if (!prepared || !UUID.test(prepared.requestId || '') || !Array.isArray(prepared.jobs) || !prepared.jobs.length || prepared.jobs.length > 500) throw issue('A solicitação de impressão está incompleta. Atualize a central.', 400, 'invalid_print_request');
        let totalBytes = 0, totalPages = 0;
        const ids = new Set();
        for (const job of prepared.jobs) {
          if (!UUID.test(job.id || '') || !UUID.test(job.attemptId || '') || !HASH.test(job.sha256 || '') || !Number.isInteger(job.bytes) || job.bytes < 1 || job.bytes > MAX_FILE_BYTES || !Number.isInteger(job.pages) || job.pages < 1 || ids.has(job.id)) throw issue('Um arquivo da solicitação não passou na conferência. Peça revisão na central.', 400, 'invalid_print_file');
          ids.add(job.id); totalBytes += job.bytes; totalPages += job.pages;
          if (totalBytes > MAX_BATCH_BYTES || totalPages > MAX_PAGES) throw issue('O envio passa de 500 páginas ou 40 MB. Divida os arquivos na central.', 400, 'batch_too_large');
        }
        for (const job of prepared.jobs) {
          const expectedBytes = job.bytes;
          const query = new URLSearchParams({ attemptId: job.attemptId, requestId: prepared.requestId });
          const response = await global.fetch(`/api/jobs/${encodeURIComponent(job.id)}/pdf?${query}`, { credentials: 'same-origin', cache: 'no-store' });
          if (!response.ok) throw issue('Não foi possível receber um PDF da central. Confira a internet antes de repetir.', response.status, 'pdf_download_failed');
          const contentType = response.headers.get('content-type') || '';
          const declared = Number(response.headers.get('content-length') || 0);
          if (!contentType.includes('application/pdf') || declared > MAX_FILE_BYTES) throw issue('O arquivo recebido não é um PDF válido para esta impressão.', 400, 'pdf_download_invalid');
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.byteLength !== expectedBytes || bytes.byteLength > MAX_FILE_BYTES) throw issue('Um PDF chegou incompleto. A impressão foi interrompida para conferência.', 400, 'pdf_download_incomplete');
          const hash = [...new Uint8Array(await global.crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
          if (hash !== job.sha256) throw issue('Um PDF mudou durante o envio. Peça revisão na central antes de imprimir.', 400, 'pdf_integrity_error');
          job.bytes = bytes;
        }
        return prepared;
      } catch (error) {
        if (prepared && UUID.test(prepared.requestId || '')) {
          try { await this.finishBrowserPrints(prepared, { status: 'uncertain', error: error.message || 'A recepção dos PDFs foi interrompida.' }); } catch { /* The server keeps the claim blocked for review if this acknowledgment cannot arrive. */ }
        }
        throw error;
      }
    }
    async finishBrowserPrints(prepared, options = {}) {
      if (!prepared || !UUID.test(prepared.requestId || '') || !['print_requested', 'uncertain'].includes(options.status)) throw issue('O resultado desta solicitação está inválido.', 400, 'invalid_print_result');
      return request('/api/print/finish', { method: 'POST', json: { requestId: prepared.requestId, status: options.status, error: options.error ? String(options.error).slice(0, 1000) : undefined } });
    }
  }
  global.DurvexCloudStore = DurvexCloudStore;
})(typeof window !== 'undefined' ? window : globalThis);
