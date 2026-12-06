(() => {
  const menu = document.querySelector('.menu-toggle');
  const navigation = document.getElementById('navigation');
  const header = document.querySelector('.header');
  const mobile = window.matchMedia('(max-width: 760px)');

  function showMenu(open, restoreFocus = false) {
    navigation.dataset.open = String(open);
    menu.setAttribute('aria-expanded', String(open));
    menu.setAttribute('aria-label', open ? 'Fechar menu' : 'Abrir menu');
    if (restoreFocus) menu.focus();
  }

  function syncMenu() {
    menu.hidden = !mobile.matches;
    showMenu(false);
  }

  document.documentElement.classList.add('js');
  syncMenu();
  mobile.addEventListener('change', syncMenu);
  menu.addEventListener('click', () => showMenu(menu.getAttribute('aria-expanded') !== 'true'));
  navigation.addEventListener('click', (event) => {
    if (mobile.matches && event.target.closest('a')) {
      showMenu(false);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
      showMenu(false, true);
    }
  });
  document.addEventListener('click', (event) => {
    if (menu.getAttribute('aria-expanded') === 'true' && !header.contains(event.target)) {
      showMenu(false);
    }
  });

  const brief = document.getElementById('brief');
  const buildLink = document.getElementById('build-link');
  const originalBuildLink = new URL(buildLink.href);
  const buildMessage = originalBuildLink.searchParams.get('text');

  function syncBrief() {
    const description = brief.value.trim();
    const url = new URL(originalBuildLink);
    if (description) url.searchParams.set('text', buildMessage + '\n\n' + description);
    buildLink.href = url.href;
  }
  brief.addEventListener('input', syncBrief);
  window.addEventListener('pageshow', syncBrief);
  syncBrief();

  const copyButton = document.getElementById('copy-phone');
  const copyStatus = document.getElementById('copy-status');
  const displayPhone = '(18) 99778-0209';

  function fallbackCopy() {
    const input = document.createElement('textarea');
    input.value = displayPhone;
    input.setAttribute('readonly', '');
    input.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.append(input);
    input.select();
    let success = false;
    try {
      success = document.execCommand('copy');
    } finally {
      input.remove();
      copyButton.focus();
    }
    if (!success) throw new Error('Clipboard unavailable');
  }

  copyButton.hidden = false;
  copyButton.addEventListener('click', async () => {
    try {
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(displayPhone);
        } catch {
          fallbackCopy();
        }
      } else {
        fallbackCopy();
      }
      copyStatus.textContent = 'Número copiado.';
    } catch {
      copyStatus.textContent = 'Selecione o número acima para copiar.';
    }
  });
})();
