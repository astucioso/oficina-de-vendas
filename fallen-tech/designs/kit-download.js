(() => {
  const button = document.getElementById('download-kit');
  const status = document.getElementById('download-kit-status');
  const progress = document.getElementById('download-kit-progress');
  const fileName = 'FalleN-tech-Kit-Completo.zip';
  const max16 = 0xffff;
  const max32 = 0xffffffff;
  const utf8 = new TextEncoder();
  const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function zipHeaders(file, offset, time, date) {
    const name = utf8.encode(file.name);
    const size = file.bytes.byteLength;
    const crc = crc32(file.bytes);
    const local = new DataView(new ArrayBuffer(30 + name.length));
    const central = new DataView(new ArrayBuffer(46 + name.length));

    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.length, true);
    new Uint8Array(local.buffer).set(name, 30);

    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    central.setUint16(6, 20, true);
    central.setUint16(8, 0x0800, true);
    central.setUint16(12, time, true);
    central.setUint16(14, date, true);
    central.setUint32(16, crc, true);
    central.setUint32(20, size, true);
    central.setUint32(24, size, true);
    central.setUint16(28, name.length, true);
    central.setUint32(42, offset, true);
    new Uint8Array(central.buffer).set(name, 46);
    return [local.buffer, central.buffer];
  }

  function createArchive(files) {
    const now = new Date();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >>> 1);
    const year = Math.min(2107, Math.max(1980, now.getFullYear()));
    const date = ((year - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const parts = [];
    const centralDirectory = [];
    let offset = 0;
    let directorySize = 0;

    for (const file of files) {
      const [local, central] = zipHeaders(file, offset, time, date);
      offset += local.byteLength + file.bytes.byteLength;
      directorySize += central.byteLength;
      if (offset + directorySize + 22 >= max32) throw new Error('O kit excede o tamanho de um ZIP comum.');
      parts.push(local, file.bytes);
      centralDirectory.push(central);
    }

    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, directorySize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...centralDirectory, end.buffer], { type: 'application/zip' });
  }

  function checkPlan(records, directory) {
    if (!Array.isArray(records) || !records.length || records.length >= max16) throw new Error('A lista de arquivos do kit está indisponível.');
    const names = new Set();
    return records.map((record) => {
      const { url, name } = record || {};
      if (typeof name !== 'string' || !name || name.includes('\\') || /[:\u0000-\u001f]/.test(name)
          || name.split('/').some((part) => part === '' || part === '..' || part === '.')
          || utf8.encode(name).length > max16 || names.has(name) || typeof url !== 'string' || !url) {
        throw new Error('A lista contém um arquivo inválido.');
      }
      const resource = new URL(url, directory);
      if (resource.origin !== directory.origin || !resource.pathname.startsWith(directory.pathname)) {
        throw new Error('A lista contém um endereço de arquivo inválido.');
      }
      names.add(name);
      return { name, url: resource.href };
    });
  }

  async function fetchArchive(plan, signal) {
    const files = new Array(plan.length);
    let next = 0;
    let completed = 0;
    progress.max = plan.length;
    progress.value = 0;
    progress.hidden = false;
    status.textContent = 'Preparando ' + plan.length + ' arquivos…';

    async function worker() {
      while (next < plan.length) {
        const index = next++;
        const entry = plan[index];
        try {
          const response = await fetch(entry.url, { signal, cache: 'no-store' });
          if (!response.ok) throw new Error('HTTP ' + response.status);
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.byteLength >= max32) throw new Error('Arquivo grande demais');
          files[index] = { name: entry.name, bytes };
        } catch (error) {
          if (signal.aborted) throw error;
          throw new Error('Não foi possível obter ' + entry.name.split('/').pop() + '.');
        }
        completed++;
        progress.value = completed;
        if (completed % 6 === 0 || completed === plan.length) {
          status.textContent = 'Preparando ' + completed + ' de ' + plan.length + ' arquivos…';
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(4, plan.length) }, worker));
    return createArchive(files);
  }

  function save(blob) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }

  if (location.protocol === 'file:') {
    status.textContent = 'O ZIP completo está disponível na galeria online. Os materiais individuais podem ser abertos localmente.';
    return;
  }

  button.disabled = false;
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    status.textContent = 'Carregando a lista de arquivos…';
    const controller = new AbortController();
    const directory = new URL('./', location.href);

    try {
      const response = await fetch(new URL('download-plan.json', directory), { signal: controller.signal, cache: 'no-store' });
      if (!response.ok) throw new Error('A lista de arquivos do kit está indisponível.');
      const plan = checkPlan(await response.json(), directory);
      const zip = await fetchArchive(plan, controller.signal);
      save(zip);
      status.textContent = 'ZIP pronto. O download foi iniciado.';
    } catch (error) {
      controller.abort();
      status.textContent = (error instanceof Error ? error.message : 'O ZIP não pôde ser preparado.')
        + ' Tente novamente ou baixe as peças individualmente.';
    } finally {
      progress.hidden = true;
      button.removeAttribute('aria-busy');
      button.disabled = false;
    }
  });
})();
