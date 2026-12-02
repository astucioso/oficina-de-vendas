'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const demoMode = new URLSearchParams(location.search).get('demo');
  const isDemo = demoMode === 'admin' || demoMode === 'osmir';
  const isCloud = window.DURVEX_CLOUD_MODE !== false;
  const isStatic = !isCloud && window.DURVEX_STATIC_MODE === true;
  let setupToken = null;
  const MAX_FILE_BYTES = 20 * 1024 * 1024;
  const POLL_MS = 30000;
  const ATTENTION = new Set(['failed', 'uncertain', 'expired']);
  const STATUS = {
    pending: { label: 'Para imprimir', className: 'pending' },
    printing: { label: 'Enviando à impressora', className: 'printing' },
    submitted: { label: 'Enviado à impressora', className: 'submitted' },
    print_requested: { label: 'Solicitado ao navegador', className: 'submitted' },
    failed: { label: 'Falha na impressão', className: 'failed' },
    uncertain: { label: 'Conferir impressão', className: 'uncertain' },
    expired: { label: 'Prazo a conferir', className: 'expired' },
    cancelled: { label: 'Cancelado', className: 'cancelled' },
  };
  const state = { jobs: [], device: null, transport: null, transportError: null, files: [], busy: false, authenticated: false, setupRequired: false, poller: null, lastSuccess: null, folderStore: null, directoryHandle: null, connecting: false };

  function consumeSetupToken() {
    if (!isCloud) return;
    const fragment = new URLSearchParams(String(location.hash || '').replace(/^#/, ''));
    if (!fragment.has('configurar')) return;
    const candidate = fragment.get('configurar') || '';
    if (/^[A-Za-z0-9_-]{32,256}$/.test(candidate)) setupToken = candidate;
    try { window.history.replaceState(null, '', `${location.pathname || './'}${location.search || ''}`); } catch { /* Never persist a setup token if history is unavailable. */ }
  }

  function escapeHTML(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(Number(bytes)) || Number(bytes) < 0) return '';
    return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  function saoPauloDate(value = new Date()) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
    const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${p.year}-${p.month}-${p.day}`;
  }

  function dueISO(date, time) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) throw new Error('Informe a data e o horário de postagem.');
    const value = new Date(`${date}T${time}:00-03:00`);
    if (Number.isNaN(value.getTime())) throw new Error('A data ou o horário informado não é válido.');
    return value.toISOString();
  }

  function formatTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).format(date);
  }

  function formatDay(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Data a conferir';
    const day = saoPauloDate(date);
    const today = saoPauloDate();
    const tomorrow = saoPauloDate(new Date(Date.now() + 86400000));
    if (day === today) return 'Hoje';
    if (day === tomorrow) return 'Amanhã';
    return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' }).format(date);
  }

  function isLate(job) {
    return (job.status === 'pending' || ATTENTION.has(job.status)) && new Date(job.dueAt).getTime() < Date.now();
  }

  function getReadyJobs() {
    const today = saoPauloDate();
    return state.jobs.filter((job) => job.status === 'pending' && saoPauloDate(job.dueAt) <= today);
  }

  function hasFolderTransport() {
    if (isCloud) return state.authenticated && state.transport?.mode === 'cloud' && state.transport.configured === true;
    return state.transport?.mode === 'folder' && state.transport.configured === true && typeof state.transport.folderPath === 'string' && state.transport.folderPath.trim().length > 0;
  }

  function setupCloudUI() {
    $('login-badge').textContent = 'ACESSO DO ADMINISTRADOR';
    $('login-title').textContent = 'Entrar na central online';
    $('login-description').textContent = 'Entre com sua senha para enviar os PDFs. Eles ficam na central online e aparecem na tela de impressão da madeireira.';
    $('password-fields').hidden = false;
    $('password').disabled = false;
    $('password').required = true;
    $('password').minLength = 0;
    $('password').maxLength = 256;
    $('password').autocomplete = 'current-password';
    $('password-label').textContent = 'Senha';
    $('password-confirm-fields').hidden = true;
    $('password-confirm').required = false;
    $('login-submit').disabled = false;
    $('login-submit').textContent = 'Entrar na central';
    $('choose-another-folder').hidden = true;
    $('static-help').hidden = true;
    $('login-note').textContent = 'Você envia por aqui. O Osmir abre a tela de impressão e aperta “IMPRIMIR TUDO”. Nenhuma pasta compartilhada é necessária.';
    $('folder-settings').hidden = true;
    $('folder-path').required = false;
    $('logout').title = 'Sair da central';
    $('logout').setAttribute('aria-label', 'Sair da central');
    if (state.setupRequired) {
      $('login-badge').textContent = 'PRIMEIRO ACESSO';
      $('login-title').textContent = setupToken ? 'Crie sua senha' : 'Prepare o primeiro acesso';
      $('login-description').textContent = setupToken ? 'Escolha uma senha com pelo menos 12 caracteres para administrar sua central de etiquetas.' : 'Abra o link privado de configuração fornecido a quem administra esta central.';
      $('password-fields').hidden = !setupToken;
      $('password').required = Boolean(setupToken);
      $('password').minLength = 12;
      $('password').autocomplete = 'new-password';
      $('password-label').textContent = 'Nova senha';
      $('password-confirm-fields').hidden = !setupToken;
      $('password-confirm').required = Boolean(setupToken);
      $('password-confirm').minLength = 12;
      $('login-submit').textContent = setupToken ? 'Criar senha e entrar' : 'Abra seu link privado de configuração';
      $('login-submit').disabled = !setupToken;
      $('login-note').textContent = 'A senha é criada por você e fica protegida na central. O computador da impressão usa um código próprio de conexão.';
    }
  }

  function showToast(message, type = 'success', duration = 7000) {
    const toast = document.createElement('div');
    toast.className = `toast${type === 'error' ? ' error' : type === 'warning' ? ' warning' : ''}`;
    toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
    toast.textContent = message;
    $('toast-region').appendChild(toast);
    while ($('toast-region').children.length > 4) $('toast-region').firstElementChild.remove();
    setTimeout(() => toast.remove(), duration);
  }

  function canPickDirectory() {
    return typeof window.showDirectoryPicker === 'function' && window.isSecureContext !== false;
  }

  function savedDirectory(action, handle) {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('Este navegador não pode lembrar a pasta de envio.'));
      const opening = window.indexedDB.open('durvex-private-folder', 1);
      opening.onupgradeneeded = () => {
        if (!opening.result.objectStoreNames.contains('handles')) opening.result.createObjectStore('handles');
      };
      opening.onerror = () => reject(opening.error || new Error('Não foi possível lembrar a pasta de envio.'));
      opening.onsuccess = () => {
        const db = opening.result;
        const transaction = db.transaction('handles', action === 'get' ? 'readonly' : 'readwrite');
        const store = transaction.objectStore('handles');
        const request = action === 'get' ? store.get('outbox') : action === 'delete' ? store.delete('outbox') : store.put(handle, 'outbox');
        let value;
        request.onsuccess = () => { value = request.result; };
        transaction.oncomplete = () => { db.close(); resolve(value || null); };
        transaction.onerror = () => { db.close(); reject(transaction.error || new Error('Não foi possível lembrar a pasta de envio.')); };
        transaction.onabort = () => { db.close(); reject(transaction.error || new Error('A operação de pasta foi interrompida.')); };
      };
    });
  }

  function setupStaticWelcome() {
    $('login-badge').textContent = 'CONECTE SUA PASTA PRIVADA';
    $('login-title').textContent = 'Conectar pasta de envio';
    $('login-description').textContent = 'Escolha a pasta do OneDrive ou Google Drive compartilhada com o computador da madeireira. Seus PDFs ficam nessa pasta.';
    $('password-fields').hidden = true;
    $('password').required = false;
    $('password').disabled = true;
    $('login-submit').textContent = state.directoryHandle ? 'Reconectar pasta de envio' : 'Conectar pasta de envio';
    $('login-submit').disabled = !canPickDirectory();
    $('choose-another-folder').hidden = !state.directoryHandle || !canPickDirectory();
    $('static-help').hidden = false;
    $('login-note').textContent = 'Você escolhe a pasta uma vez. O Osmir abre a tela de impressão deste site e aperta “IMPRIMIR TUDO”.';
    $('logout').title = 'Desconectar pasta deste navegador';
    $('logout').setAttribute('aria-label', 'Desconectar pasta deste navegador');
    $('folder-path-label').textContent = 'Pasta conectada neste navegador';
    $('folder-path').readOnly = true;
    $('folder-path').required = false;
    $('folder-path').placeholder = 'Selecione sua pasta compartilhada';
    $('folder-save').textContent = 'Escolher outra pasta';
    if (!canPickDirectory()) {
      $('login-error').hidden = false;
      $('login-error').textContent = 'Abra este site no Chrome ou Edge do computador para conectar sua pasta de envio.';
    }
  }

  async function activateStaticStore(handle) {
    if (typeof window.DurvexFolderStore !== 'function') throw new Error('Não foi possível carregar a central de arquivos. Atualize esta página.');
    const store = new window.DurvexFolderStore(handle);
    await store.init();
    state.directoryHandle = handle;
    state.folderStore = store;
    state.transport = { mode: 'folder', configured: true, folderPath: handle.name };
    state.transportError = null;
    showAdmin();
    await refreshJobs();
    startPolling();
  }

  async function connectStaticFolder(forceNew = false) {
    if (state.connecting) return;
    if (!canPickDirectory()) return showToast('Use o Chrome ou Edge no computador para conectar sua pasta.', 'warning');
    state.connecting = true;
    $('login-error').hidden = true;
    $('login-submit').disabled = true;
    $('folder-save').disabled = true;
    try {
      let handle;
      if (!forceNew && state.directoryHandle && typeof state.directoryHandle.requestPermission === 'function') {
        // This permission call is made directly in the click/submit event, before any await.
        const permission = await state.directoryHandle.requestPermission({ mode: 'readwrite' });
        if (permission !== 'granted') throw new Error('O acesso à pasta não foi autorizado. Clique em “Escolher outra pasta” para selecionar a pasta de envio.');
        handle = state.directoryHandle;
      } else {
        // The picker must be the first asynchronous operation of the user gesture.
        const picking = window.showDirectoryPicker({ mode: 'readwrite', id: 'durvex-etiquetas', startIn: 'documents' });
        handle = await picking;
      }
      await activateStaticStore(handle);
      try { await savedDirectory('put', handle); } catch { showToast('Pasta conectada. Este navegador não conseguiu lembrar o acesso; conecte novamente na próxima abertura.', 'warning'); }
      showToast('Pasta de envio conectada. Agora você pode preparar os PDFs por esta tela.');
    } catch (error) {
      if (error.name !== 'AbortError') {
        const message = error.name === 'NotAllowedError' || error.name === 'SecurityError' ? 'Autorize o acesso à pasta no Chrome ou Edge e tente novamente.' : error.message || 'Não foi possível conectar a pasta de envio.';
        $('login-error').textContent = message;
        $('login-error').hidden = false;
        showToast(message, 'error');
      }
    } finally {
      state.connecting = false;
      $('login-submit').disabled = !canPickDirectory();
      $('folder-save').disabled = false;
      $('choose-another-folder').hidden = !state.directoryHandle;
    }
  }

  async function restoreStaticFolder() {
    setupStaticWelcome();
    if (!canPickDirectory()) return showLogin();
    try {
      const handle = await savedDirectory('get');
      state.directoryHandle = handle;
      if (handle && typeof handle.queryPermission === 'function' && await handle.queryPermission({ mode: 'readwrite' }) === 'granted') {
        await activateStaticStore(handle);
        return;
      }
      showLogin();
    } catch (error) {
      showLogin();
      if (state.directoryHandle) {
        $('login-error').hidden = false;
        $('login-error').textContent = error.message || 'Reconecte sua pasta para continuar.';
      }
    }
  }

  async function staticApi(path, options = {}) {
    const method = options.method || 'GET';
    if (path === '/api/session') return { authenticated: Boolean(state.folderStore) };
    if (path === '/api/logout') {
      state.folderStore = null;
      state.directoryHandle = null;
      state.transport = null;
      state.jobs = [];
      try { await savedDirectory('delete'); } catch { /* A disconnected session remains disconnected in memory. */ }
      return { ok: true };
    }
    if (!state.folderStore) {
      const error = new Error('Conecte sua pasta de envio para continuar.');
      error.status = 401;
      throw error;
    }
    try {
      if (path === '/api/jobs' && method === 'GET') return await state.folderStore.listJobs();
      if (path === '/api/transport' && method === 'GET') return { mode: 'folder', configured: true, folderPath: state.directoryHandle.name };
      if (path === '/api/jobs' && method === 'POST') {
        const headers = new Headers(options.headers || {});
        const bytes = options.body instanceof Uint8Array ? options.body : new Uint8Array(await options.body.arrayBuffer());
        const job = await state.folderStore.upload({ filename: decodeURIComponent(headers.get('X-Filename') || ''), title: decodeURIComponent(headers.get('X-Title') || ''), dueAt: headers.get('X-Due-At'), bytes });
        return { job };
      }
      const action = path.match(/^\/api\/jobs\/([^/]+)\/(cancel|requeue)$/);
      if (action && method === 'POST') {
        const id = decodeURIComponent(action[1]);
        const job = action[2] === 'cancel' ? await state.folderStore.cancel(id) : await state.folderStore.requeue(id, options.json || {});
        return { job };
      }
      throw new Error('Esta versão usa a pasta privada de envio. Escolha a pasta no botão de configuração.');
    } catch (error) {
      if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
        state.folderStore = null;
        error.status = 401;
        showLogin();
        $('login-error').hidden = false;
        $('login-error').textContent = 'Reconecte e autorize a pasta de envio para continuar.';
      }
      throw error;
    }
  }

  async function api(path, options = {}) {
    if (isStatic) return staticApi(path, options);
    const headers = new Headers(options.headers || {});
    if (options.json !== undefined) headers.set('Content-Type', 'application/json');
    const response = await fetch(path, { ...options, headers, credentials: 'same-origin', cache: 'no-store', body: options.json !== undefined ? JSON.stringify(options.json) : options.body });
    const contentType = response.headers.get('content-type') || '';
    let result;
    if (contentType.includes('application/json')) {
      result = await response.json();
    } else {
      await response.text();
      result = null;
    }
    if (!response.ok) {
      const message = typeof result?.error === 'string' ? result.error : result?.error?.message || result?.message;
      const error = new Error(message || `Não foi possível concluir a operação (${response.status}).`);
      error.status = response.status;
      error.code = result?.code;
      if (response.status === 401 && path !== '/api/login' && path !== '/api/session') showLogin();
      throw error;
    }
    return result;
  }

  function showLogin() {
    state.authenticated = false;
    stopPolling();
    $('startup').hidden = true;
    $('admin-view').hidden = true;
    $('osmir-view').hidden = true;
    $('login-view').hidden = false;
    $('password').value = '';
    $('password-confirm').value = '';
    if (isStatic) setupStaticWelcome();
    if (isCloud) setupCloudUI();
  }

  function showAdmin() {
    state.authenticated = true;
    $('startup').hidden = true;
    $('login-view').hidden = true;
    $('osmir-view').hidden = true;
    $('admin-view').hidden = false;
    $('due-date').value = saoPauloDate();
    if (isStatic) {
      $('folder-path').readOnly = true;
      $('folder-path').required = false;
      $('folder-save').textContent = 'Escolher outra pasta';
      $('folder-path-label').textContent = 'Pasta conectada neste navegador';
    }
    if (isDemo) {
      $('demo-banner').hidden = false;
      $('logout').hidden = true;
      $('folder-path').value = 'C:\\Users\\Administrador\\OneDrive\\DURVEX - Etiquetas';
    }
  }

  function setPage(page) {
    const chosen = ['queue', 'history', 'device'].includes(page) ? page : 'queue';
    for (const name of ['queue', 'history', 'device']) {
      const element = $(`${name}-page`);
      element.hidden = name !== chosen;
      element.classList.toggle('active-page', name === chosen);
    }
    for (const button of document.querySelectorAll('[data-nav]')) {
      const active = button.dataset.nav === chosen;
      button.classList.toggle('active', active);
      if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
    }
    $('breadcrumb-current').textContent = { queue: 'Expedição', history: 'Histórico', device: 'Computador do Osmir' }[chosen];
    if (window.innerWidth < 801) window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function renderDevice() {
    const device = state.device;
    const lastSeenValue = device?.lastSeenAt || device?.updatedAt;
    const lastSeen = lastSeenValue ? new Date(lastSeenValue).getTime() : NaN;
    const online = Number.isFinite(lastSeen) && Date.now() - lastSeen < 3 * 60 * 1000;
    const pill = $('device-pill');
    pill.classList.toggle('offline', !online);
    pill.innerHTML = `<i></i>${device ? online ? 'Computador do Osmir conectado' : 'Computador do Osmir sem sinal recente' : 'Computador ainda não conectado'}`;
    $('device-setting-status').className = `status-badge ${online ? 'submitted' : 'neutral'}`;
    $('device-setting-status').textContent = online ? 'Conectado' : device ? 'Sem sinal recente' : 'Aguardando configuração';
    $('device-name').textContent = device?.name || 'Computador do Osmir';
    if (isCloud) {
      $('folder-settings').hidden = true;
      $('pair-button').hidden = false;
      $('pair-button').textContent = device ? 'Conectar outro computador' : 'Gerar código para o Osmir';
      $('device-detail').textContent = device ? (online ? 'A tela de impressão está conectada à central online e recebe os arquivos enviados por você.' : `Último sinal: ${lastSeenValue ? `${formatDay(lastSeenValue).toLowerCase()}, às ${formatTime(lastSeenValue)}` : 'ainda não recebido'}. Abra a tela de impressão no computador da madeireira.`) : 'Gere um código de 6 dígitos e digite esse código na tela de impressão do computador da madeireira. A conexão fica lembrada nesse navegador.';
      $('device-steps').innerHTML = '<li>Abra “Abrir tela de impressão” no computador da madeireira.</li><li>Na primeira vez, digite o código de 6 dígitos gerado nesta central.</li><li>Defina a Knup como impressora padrão do Windows, com papel 100 × 150 mm, e faça um teste.</li><li>Para dispensar a janela de confirmação, use o atalho do Chrome preparado em Configurações na tela de impressão.</li>';
      return;
    }
    // The Windows application shipped in this release reads the shared folder.
    // HTTP pairing remains a server capability, not an operator setup option.
    if (device) {
      $('device-detail').textContent = online ? 'A tela de impressão está aberta. Os arquivos chegam quando a pasta compartilhada sincroniza.' : (lastSeenValue ? `Último sinal: ${formatDay(lastSeenValue).toLowerCase()}, às ${formatTime(lastSeenValue)}. Abra a tela de impressão no computador da madeireira.` : 'Abra a tela de impressão no computador da madeireira.');
    } else {
      $('device-detail').textContent = 'Abra a tela de impressão deste site no computador da madeireira e conecte a mesma pasta compartilhada. A Knup deve estar como impressora padrão no Windows.';
    }
    $('pair-button').hidden = true;
    $('pair-button').textContent = device ? 'Conectar outro computador' : 'Gerar código de conexão';
    $('folder-settings').hidden = false;
    if (hasFolderTransport() && document.activeElement !== $('folder-path')) $('folder-path').value = state.transport.folderPath;
    $('folder-status').textContent = hasFolderTransport() ? 'Pasta configurada. Os novos arquivos serão enviados por ela.' : 'Configure esta pasta antes do primeiro envio à madeireira.';
    $('folder-status').classList.toggle('configured', hasFolderTransport());
    $('device-steps').innerHTML = '<li>Abra “Abrir tela de impressão” no computador da madeireira.</li><li>Conecte a mesma pasta compartilhada de etiquetas nesse computador.</li><li>Defina a Knup como impressora padrão do Windows, com papel 100 × 150 mm, e faça um teste.</li><li>Para dispensar a janela de confirmação, use o atalho do Chrome preparado em Configurações na tela de impressão.</li>';
  }

  function jobRow(job) {
    const status = STATUS[job.status] || { label: 'Conferir situação', className: 'neutral' };
    const late = isLate(job);
    const pending = job.status === 'pending';
    const canRetry = ['failed', 'uncertain', 'submitted', 'print_requested'].includes(job.status);
    const id = escapeHTML(job.id);
    const action = pending ? `<button class="text-action danger" data-action="cancel" data-id="${id}">Cancelar</button>` : canRetry ? `<button class="text-action" data-action="requeue" data-id="${id}">${['submitted', 'print_requested'].includes(job.status) ? 'Reimprimir' : 'Revisar'}</button>` : '';
    const additional = job.status === 'uncertain' ? 'A impressão foi interrompida. Confira o papel antes de reenviar este arquivo.' : job.error ? String(job.error) : '';
    return `<article class="job-row"><div class="pdf-badge" aria-hidden="true">PDF</div><div class="job-main"><div class="job-name" title="${escapeHTML(job.title || job.filename)}">${escapeHTML(job.title || job.filename || 'Arquivo PDF')}</div><div class="job-file" title="${escapeHTML(job.filename)}">${escapeHTML(job.filename || 'etiquetas.pdf')} · ${escapeHTML(formatBytes(job.bytes))}</div></div><div class="job-deadline${late ? ' late' : ''}"><strong>${escapeHTML(formatDay(job.dueAt))} até ${escapeHTML(formatTime(job.dueAt))}</strong><span>${late ? 'Prazo ultrapassado' : 'Postagem prevista'}</span></div><div class="job-status"><span class="status-badge ${status.className}">${status.label}</span></div><div class="job-actions">${action}</div>${additional ? `<p class="job-error">${escapeHTML(additional)}</p>` : ''}</article>`;
  }

  function emptyHTML(title, description) {
    return `<div class="empty-state"><span class="empty-symbol" aria-hidden="true">✓</span><strong>${escapeHTML(title)}</strong><p>${escapeHTML(description)}</p></div>`;
  }

  function renderJobs() {
    const pendingJobs = state.jobs.filter((job) => job.status === 'pending');
    const ready = getReadyJobs();
    const today = saoPauloDate();
    const submittedToday = state.jobs.filter((job) => ['submitted', 'print_requested'].includes(job.status) && saoPauloDate(job.requestedAt || job.printedAt || job.updatedAt || job.createdAt) === today);
    const attentionJobs = state.jobs.filter((job) => ATTENTION.has(job.status));
    const lateJobs = pendingJobs.filter(isLate);
    $('pending-count').textContent = pendingJobs.length;
    $('nav-pending').textContent = pendingJobs.length;
    $('submitted-count').textContent = submittedToday.length;
    $('attention-count').textContent = attentionJobs.length;
    $('attention-caption').textContent = attentionJobs.length ? 'Confira antes de reenviar' : 'Nenhum problema encontrado';
    $('pending-caption').textContent = pendingJobs.length !== ready.length ? `${ready.length} liberados para hoje · ${pendingJobs.length - ready.length} para outra data` : 'Arquivos prontos na fila';
    const banner = $('attention-banner');
    if (state.transportError) {
      banner.hidden = false;
      $('attention-title').textContent = isCloud ? 'A conexão com a central precisa de atenção.' : 'A pasta de envio precisa de atenção.';
      $('attention-description').textContent = isCloud ? 'Confira a internet e atualize a fila antes de enviar mais arquivos.' : `Os arquivos ficam salvos na central, mas o envio à pasta não foi confirmado. ${typeof state.transportError === 'string' ? state.transportError : 'Confira o caminho e a sincronização da pasta.'}`;
    } else if (!hasFolderTransport()) {
      banner.hidden = false;
      $('attention-title').textContent = isCloud ? 'Conectando à central de etiquetas…' : 'Falta escolher a pasta de envio.';
      $('attention-description').textContent = isCloud ? 'Aguarde a atualização da fila. Se a conexão não voltar, confira a internet.' : 'Abra “Computador do Osmir” e configure a pasta compartilhada uma vez antes de enviar as etiquetas.';
    } else if (attentionJobs.length) {
      banner.hidden = false;
      $('attention-title').textContent = `${attentionJobs.length} ${attentionJobs.length === 1 ? 'arquivo precisa' : 'arquivos precisam'} de conferência.`;
      $('attention-description').textContent = 'Confira a impressora e o papel que já saiu antes de liberar uma nova impressão.';
    } else if (lateJobs.length) {
      banner.hidden = false;
      $('attention-title').textContent = `${lateJobs.length} ${lateJobs.length === 1 ? 'arquivo está' : 'arquivos estão'} com o prazo de postagem ultrapassado.`;
      $('attention-description').textContent = 'Confira a validade das etiquetas no Mercado Livre. Imprimir não confirma a postagem dos pacotes.';
    } else {
      banner.hidden = true;
    }
    const filter = $('queue-filter').value;
    let jobs = state.jobs.filter((job) => filter === 'all' || (filter === 'pending' ? job.status === 'pending' : filter === 'attention' ? ATTENTION.has(job.status) : ['pending', 'printing'].includes(job.status) || ATTENTION.has(job.status)));
    jobs.sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime() || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    $('list-count').textContent = jobs.length;
    $('queue-list').innerHTML = jobs.length ? jobs.map(jobRow).join('') : emptyHTML(filter === 'all' ? 'Nenhum arquivo enviado ainda.' : 'Tudo organizado por aqui.', filter === 'all' ? 'Escolha os PDFs acima para preparar o primeiro envio.' : 'Os próximos arquivos prontos aparecerão nesta fila.');
    const history = [...state.jobs].filter((job) => !['pending', 'printing'].includes(job.status)).sort((a, b) => new Date(b.requestedAt || b.updatedAt || b.printedAt || b.createdAt).getTime() - new Date(a.requestedAt || a.updatedAt || a.printedAt || a.createdAt).getTime());
    $('history-list').innerHTML = history.length ? history.map(jobRow).join('') : emptyHTML('O histórico aparece depois do primeiro envio.', 'Você verá aqui as solicitações de impressão, sem confirmação de saída do papel.');
  }

  async function refreshJobs({ silent = false } = {}) {
    if (isDemo) {
      renderJobs();
      renderDevice();
      renderSelectedFiles();
      $('last-update').textContent = 'Prévia com arquivos de exemplo';
      return;
    }
    if (!state.authenticated) return;
    const requestedStore = state.folderStore;
    $('refresh').disabled = true;
    try {
      const result = await api('/api/jobs');
      if (!state.authenticated || (isStatic && requestedStore !== state.folderStore)) return;
      if (!result || !Array.isArray(result.jobs)) throw new Error('A central retornou uma fila inválida. Tente atualizar.');
      state.jobs = result.jobs;
      state.device = result.device || null;
      state.transportError = result.transportError || null;
      try { state.transport = await api('/api/transport'); } catch (error) { if (error.status === 401) throw error; }
      state.lastSuccess = new Date();
      renderJobs();
      renderDevice();
      renderSelectedFiles();
      $('last-update').textContent = `Atualizado às ${formatTime(state.lastSuccess)}`;
    } catch (error) {
      $('last-update').textContent = 'Sem atualização recente. Confira a conexão.';
      if (error.status !== 401 && !silent) showToast(error.message || 'Não foi possível atualizar a fila.', 'error');
      if (error.status !== 401 && state.lastSuccess && Date.now() - state.lastSuccess.getTime() > 60000) {
        $('device-pill').classList.add('offline');
        $('device-pill').innerHTML = '<i></i>Central sem conexão';
      }
    } finally {
      $('refresh').disabled = false;
    }
  }

  function startPolling() {
    stopPolling();
    if (!isDemo) state.poller = setInterval(() => { if (!document.hidden) refreshJobs({ silent: true }); }, POLL_MS);
  }

  function stopPolling() {
    if (state.poller) clearInterval(state.poller);
    state.poller = null;
  }

  function addFiles(files) {
    if (state.busy) return;
    const rejected = [];
    for (const file of files) {
      if (!/\.pdf$/i.test(file.name) || !['', 'application/pdf', 'application/octet-stream'].includes(file.type)) {
        rejected.push(`${file.name}: escolha um PDF.`);
      } else if (file.size > MAX_FILE_BYTES) {
        rejected.push(`${file.name}: o limite é 20 MB por arquivo.`);
      } else if (file.size < 8) {
        rejected.push(`${file.name}: o arquivo está vazio ou incompleto.`);
      } else if (!state.files.some((existing) => existing.name === file.name && existing.size === file.size && existing.lastModified === file.lastModified)) {
        state.files.push(file);
      }
    }
    if (rejected.length) showToast(rejected.slice(0, 3).join(' ') + (rejected.length > 3 ? ` Mais ${rejected.length - 3} arquivos não foram adicionados.` : ''), 'error', 10000);
    renderSelectedFiles();
  }

  function renderSelectedFiles() {
    const list = $('selected-files');
    list.hidden = !state.files.length;
    list.innerHTML = state.files.map((file, index) => `<li class="selected-file"><span class="filename">${escapeHTML(file.name)}</span><span class="filesize">${escapeHTML(formatBytes(file.size))}</span><button type="button" class="icon-button" data-remove="${index}" aria-label="Remover ${escapeHTML(file.name)}"${state.busy ? ' disabled' : ''}>×</button></li>`).join('');
    $('upload-submit').disabled = state.busy || !state.files.length || !hasFolderTransport();
    $('pdf-files').disabled = state.busy;
    $('batch-title').disabled = state.busy;
    $('due-date').disabled = state.busy;
    $('due-time').disabled = state.busy;
    $('upload-submit').innerHTML = state.busy ? 'Enviando…' : `Enviar para o Osmir <span aria-hidden="true">→</span>`;
  }

  async function uploadFiles(event) {
    event.preventDefault();
    if (state.busy || !state.files.length) return;
    if (isDemo) return showToast('Esta é uma simulação. Nenhum arquivo foi enviado.', 'warning');
    if (!hasFolderTransport()) {
      if (isCloud) return showToast('Aguarde a conexão com a central online e tente novamente.', 'warning');
      setPage('device');
      $('folder-path').focus();
      return showToast('Escolha a pasta compartilhada antes do primeiro envio.', 'warning');
    }
    let dueAt;
    try { dueAt = dueISO($('due-date').value, $('due-time').value); } catch (error) { return showToast(error.message, 'error'); }
    if (new Date(dueAt).getTime() < Date.now() && !window.confirm('O prazo de postagem informado já passou. Você conferiu no Mercado Livre se estas etiquetas ainda são válidas e quer enviá-las mesmo assim?')) return;
    const files = [...state.files];
    const title = $('batch-title').value.trim();
    const failures = [];
    const remaining = [];
    let succeeded = 0;
    state.busy = true;
    renderSelectedFiles();
    $('upload-progress').hidden = false;
    $('upload-progress-bar').max = files.length;
    $('upload-progress-bar').value = 0;
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      $('upload-progress-label').textContent = `Enviando ${index + 1} de ${files.length}: ${file.name}`;
      try {
        const result = await api('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-Filename': encodeURIComponent(file.name), 'X-Title': encodeURIComponent(title || file.name.replace(/\.pdf$/i, '')), 'X-Due-At': dueAt }, body: file });
        succeeded += 1;
        if (result?.transportError) failures.push(`${file.name}: salvo na central, mas o envio à pasta não foi confirmado. ${typeof result.transportError === 'string' ? result.transportError : 'Confira a pasta de envio.'}`);
      } catch (error) {
        failures.push(`${file.name}: ${error.message}`);
        remaining.push(file);
        if (error.status === 401) {
          remaining.push(...files.slice(index + 1));
          break;
        }
      }
      $('upload-progress-bar').value = index + 1;
    }
    state.files = remaining;
    state.busy = false;
    $('pdf-files').value = '';
    $('upload-progress').hidden = true;
    renderSelectedFiles();
    if (succeeded) showToast(isCloud ? `${succeeded} ${succeeded === 1 ? 'arquivo salvo' : 'arquivos salvos'} na fila online de impressão.` : `${succeeded} ${succeeded === 1 ? 'arquivo adicionado' : 'arquivos adicionados'} à central. A chegada na madeireira depende da sincronização da pasta.`);
    if (failures.length) showToast(failures.slice(0, 2).join(' ') + (failures.length > 2 ? ` Mais ${failures.length - 2} arquivos precisam de conferência.` : ''), 'error', 14000);
    await refreshJobs({ silent: true });
  }

  async function jobAction(event) {
    const button = event.target.closest('button[data-action]');
    if (!button || state.busy) return;
    const job = state.jobs.find((candidate) => String(candidate.id) === button.dataset.id);
    if (!job) return;
    if (isDemo) return showToast('Esta é uma simulação. Os arquivos de exemplo não são alterados.', 'warning');
    const reprint = button.dataset.action === 'requeue';
    const submitted = ['submitted', 'print_requested'].includes(job.status);
    const confirmation = reprint ? (submitted ? `O arquivo “${job.filename}” já teve uma impressão solicitada. Imprimir outra vez pode gerar etiquetas duplicadas. Você conferiu o papel e quer criar uma nova tentativa?` : `Confira o papel que já saiu da impressora antes de reenviar “${job.filename}”. Deseja criar uma nova tentativa de impressão?`) : `Cancelar o arquivo “${job.filename}” que ainda está na fila? Uma impressão já iniciada não pode ser desfeita.`;
    if (!window.confirm(confirmation)) return;
    button.disabled = true;
    try {
      const result = await api(`/api/jobs/${encodeURIComponent(job.id)}/${reprint ? 'requeue' : 'cancel'}`, { method: 'POST', json: reprint && ['submitted', 'uncertain', 'print_requested'].includes(job.status) ? { confirmReprint: true } : {} });
      showToast(reprint ? 'Uma nova tentativa foi liberada. O site não repete a impressão sozinho; o Osmir precisa apertar o botão.' : isCloud ? 'Arquivo cancelado na central online.' : 'Arquivo cancelado na central. Aguarde a sincronização no outro computador.');
      if (result?.transportError) showToast('A alteração foi salva, mas o envio à pasta não foi confirmado. Confira a pasta compartilhada.', 'warning');
      await refreshJobs({ silent: true });
    } catch (error) {
      showToast(error.message, 'error');
      button.disabled = false;
    }
  }

  async function saveFolder(event) {
    event.preventDefault();
    if (isCloud) return;
    if (isDemo) return showToast('Esta é uma simulação. Nenhuma pasta foi configurada.', 'warning');
    if (isStatic) return connectStaticFolder(true);
    const folderPath = $('folder-path').value.trim();
    if (!folderPath) return showToast('Informe o caminho da pasta compartilhada.', 'error');
    const button = $('folder-save');
    button.disabled = true;
    try {
      state.transport = await api('/api/transport', { method: 'POST', json: { folderPath } });
      renderDevice();
      renderJobs();
      renderSelectedFiles();
      showToast('Pasta de envio configurada. Escolha a mesma pasta compartilhada no computador do Osmir.');
      await refreshJobs({ silent: true });
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function pairDevice() {
    if (isDemo) return showToast('Esta é uma simulação. Nenhum computador foi conectado.', 'warning');
    const replace = Boolean(state.device);
    if (replace && !window.confirm('Conectar outro computador substituirá o acesso da estação atual quando o novo código for usado. Quer gerar um código de substituição?')) return;
    const button = $('pair-button');
    button.disabled = true;
    try {
      const result = await api('/api/pair-codes', { method: 'POST', json: replace ? { replaceDevice: true } : {} });
      $('pair-code').textContent = result.code;
      $('pair-expiry').textContent = `Válido até ${formatTime(result.expiresAt)} · use uma vez.`;
      $('pair-dialog').showModal();
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  }

  function setDemoFixtures() {
    const today = saoPauloDate();
    const dateAt = (time) => dueISO(today, time);
    state.jobs = [
      { id: 'demo-1', title: 'Pedidos de terça-feira', filename: 'etiquetas-mercado-livre-01.pdf', bytes: 263400, dueAt: dateAt('13:00'), status: 'pending', createdAt: dateAt('08:02') },
      { id: 'demo-2', title: 'Kits de 2 cabos', filename: 'etiquetas-kits-2-cabos.pdf', bytes: 146200, dueAt: dateAt('13:00'), status: 'pending', createdAt: dateAt('08:10') },
      { id: 'demo-3', title: 'Desempenadeiras', filename: 'etiquetas-desempenadeiras.pdf', bytes: 195700, dueAt: dateAt('13:00'), status: 'pending', createdAt: dateAt('08:17') },
      { id: 'demo-4', title: 'Conferir uma impressão', filename: 'etiquetas-envio-anterior.pdf', bytes: 185100, dueAt: dateAt('13:00'), status: 'uncertain', createdAt: dateAt('07:50'), error: '' },
      { id: 'demo-5', title: 'Primeiro envio da manhã', filename: 'etiquetas-primeiro-envio.pdf', bytes: 341100, dueAt: dateAt('13:00'), status: 'submitted', createdAt: dateAt('07:40'), printedAt: dateAt('08:03') },
      { id: 'demo-6', title: 'Pedidos conferidos', filename: 'etiquetas-pedidos-conferidos.pdf', bytes: 168900, dueAt: dateAt('13:00'), status: 'submitted', createdAt: dateAt('07:42'), printedAt: dateAt('08:06') },
    ];
    state.device = { id: 'demo-computer', name: 'Computador do Osmir', lastSeenAt: new Date().toISOString() };
    state.transport = isCloud ? { mode: 'cloud', configured: true } : { mode: 'folder', configured: true, folderPath: 'C:\\Users\\Administrador\\OneDrive\\DURVEX - Etiquetas' };
  }

  function bindEvents() {
    document.querySelectorAll('[data-nav]').forEach((button) => button.addEventListener('click', () => setPage(button.dataset.nav)));
    $('login-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (isStatic) return connectStaticFolder(false);
      $('login-submit').disabled = true;
      $('login-error').hidden = true;
      try {
        if (isCloud && state.setupRequired) {
          if (!setupToken) throw new Error('Abra o link privado de configuração para criar sua senha.');
          if ($('password').value.length < 12) throw new Error('Escolha uma senha com pelo menos 12 caracteres.');
          if ($('password').value !== $('password-confirm').value) throw new Error('As duas senhas precisam ser iguais.');
          await api('/api/setup', { method: 'POST', json: { token: setupToken, password: $('password').value } });
          setupToken = null;
          state.setupRequired = false;
        } else await api('/api/login', { method: 'POST', json: { password: $('password').value } });
        $('password').value = '';
        $('password-confirm').value = '';
        showAdmin();
        await refreshJobs();
        startPolling();
      } catch (error) {
        $('login-error').textContent = error.message || 'Não foi possível entrar. Confira a senha.';
        $('login-error').hidden = false;
      } finally {
        $('login-submit').disabled = isCloud && state.setupRequired && !setupToken;
      }
    });
    $('logout').addEventListener('click', async () => {
      try { await api('/api/logout', { method: 'POST', json: {} }); showLogin(); } catch (error) { showToast(error.message, 'error'); }
    });
    $('choose-another-folder').addEventListener('click', () => connectStaticFolder(true));
    $('refresh').addEventListener('click', () => refreshJobs());
    $('queue-filter').addEventListener('change', renderJobs);
    $('pdf-files').addEventListener('change', (event) => addFiles(event.target.files));
    $('selected-files').addEventListener('click', (event) => {
      const button = event.target.closest('button[data-remove]');
      if (!button || state.busy) return;
      state.files.splice(Number(button.dataset.remove), 1);
      renderSelectedFiles();
    });
    const dropZone = $('drop-zone');
    for (const type of ['dragenter', 'dragover']) dropZone.addEventListener(type, (event) => { event.preventDefault(); if (!state.busy) dropZone.classList.add('drag-over'); });
    for (const type of ['dragleave', 'drop']) dropZone.addEventListener(type, (event) => { event.preventDefault(); dropZone.classList.remove('drag-over'); });
    dropZone.addEventListener('drop', (event) => addFiles(event.dataTransfer.files));
    window.addEventListener('dragover', (event) => { if (event.dataTransfer?.types?.includes('Files')) event.preventDefault(); });
    window.addEventListener('drop', (event) => { if (event.dataTransfer?.types?.includes('Files')) event.preventDefault(); });
    $('upload-form').addEventListener('submit', uploadFiles);
    $('queue-list').addEventListener('click', jobAction);
    $('history-list').addEventListener('click', jobAction);
    $('folder-form').addEventListener('submit', saveFolder);
    $('pair-button').addEventListener('click', pairDevice);
    $('copy-code').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText($('pair-code').textContent); showToast('Código copiado.'); } catch { showToast('Selecione o código exibido e copie manualmente.', 'warning'); }
    });
    $('osmir-print').addEventListener('click', () => showToast('Esta é uma prévia. Nenhum arquivo foi enviado à impressora.', 'warning'));
    document.addEventListener('visibilitychange', () => { if (!document.hidden && state.authenticated) refreshJobs({ silent: true }); });
    window.addEventListener('online', () => { if (state.authenticated) refreshJobs({ silent: true }); });
  }

  async function init() {
    consumeSetupToken();
    bindEvents();
    if (isCloud) setupCloudUI();
    if (isDemo) {
      setDemoFixtures();
      $('demo-banner').hidden = false;
      $('startup').hidden = true;
      if (demoMode === 'osmir') {
        $('osmir-view').hidden = false;
        $('osmir-file-count').textContent = getReadyJobs().length;
      } else {
        showAdmin();
        renderJobs();
        renderDevice();
        $('last-update').textContent = 'Prévia com arquivos de exemplo';
      }
      return;
    }
    if (isStatic) {
      await restoreStaticFolder();
      return;
    }
    try {
      const session = await api('/api/session');
      if (isCloud) {
        state.setupRequired = session?.setupRequired === true;
        if (!state.setupRequired) setupToken = null;
      }
      if (!session?.authenticated) return showLogin();
      if (isCloud && session.role === 'operator') { window.location.replace('./imprimir/'); return; }
      showAdmin();
      await refreshJobs();
      startPolling();
    } catch (error) {
      showLogin();
      if (error.status !== 401) {
        $('login-error').hidden = false;
        $('login-error').textContent = 'Não foi possível conectar à central. Confira se ela está aberta no seu computador.';
      }
    }
  }

  init();
})();
