import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(project, 'public');
const destination = path.join(project, 'cloud/assets');
const originFlag = process.argv.indexOf('--origin');
const originValue = originFlag < 0 ? null : process.argv[originFlag + 1];
let origin = null;
if (originValue) {
  const value = new URL(originValue);
  if (value.protocol !== 'https:' || value.username || value.password || value.pathname !== '/' || value.search || value.hash) throw new Error('Use --origin https://HOST, sem caminho ou credenciais.');
  origin = value.origin;
}
const sha256 = value => createHash('sha256').update(value).digest('hex');
const allowed = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.png', '.jpg', '.jpeg', '.ico', '.webmanifest', '.woff', '.woff2', '.txt']);
const skipped = new Set(['downloads.js', 'downloads']);
const files = new Map();

async function copyPublic(directory, relative = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!relative && skipped.has(entry.name)) continue;
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) throw new Error('Unexpected public asset: ' + entry.name);
    const resource = path.posix.join(relative, entry.name), from = path.join(directory, entry.name), to = path.join(destination, resource);
    if (entry.isDirectory()) { await copyPublic(from, resource); continue; }
    const setupHelper = resource === 'Configurar-atalho-impressao.ps1';
    if ((!allowed.has(path.extname(entry.name).toLowerCase()) && !setupHelper) || /(?:credential|transport\.key|settings\.json|secret|\.env)/i.test(entry.name)) throw new Error('Non-public artifact refused: ' + resource);
    const bytes = await readFile(from);
    await mkdir(path.dirname(to), { recursive: true });
    await writeFile(to, bytes);
    files.set(resource, bytes);
  }
}
await mkdir(destination, { recursive: true });
await copyPublic(source);
const pdf = await readFile(path.join(project, 'vendor/pdf-lib.cjs'));
if (sha256(pdf) !== '0f9a5cad07941f0826586c94e089d89b918c46e5c17cf2d5a3c6f666e3bc694f') throw new Error('The verified pdf-lib 1.17.1 distribution changed.');
if (sha256(files.get('print.min.js') || Buffer.alloc(0)) !== '33874a03750cae0cd775c0645abd00c32799260b8e8a191cb06ac07fb1a5c307') throw new Error('The verified Print.js 1.6.0 distribution changed.');
async function put(resource, bytes) {
  const contents = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
  await writeFile(path.join(destination, resource), contents);
  files.set(resource, contents);
}
await put('pdf-lib.min.js', pdf);
await put('pdf-lib-LICENSE.txt', await readFile(path.join(project, 'vendor/pdf-lib-LICENSE.md')));
await put('static-config.js', '// Online central: same-origin private API; no local shared folder.\nwindow.DURVEX_CLOUD_MODE = true;\nwindow.DURVEX_STATIC_MODE = false;\n');
await put('third-party-notices.txt', 'pdf-lib 1.17.1 - MIT. See pdf-lib-LICENSE.txt.\nhttps://github.com/Hopding/pdf-lib/tree/v1.17.1\nPrint.js 1.6.0 - MIT. See print-js-LICENSE.txt and print-js-SOURCE.txt.\nhttps://github.com/crabbly/Print.js/tree/v1.6.0\nBoth standalone files are unchanged and were checked against official npm SHA-512 integrity.\n');
if (origin) {
  const helper = files.get('Configurar-atalho-impressao.ps1');
  if (!helper) throw new Error('Missing optional Chrome shortcut helper.');
  await put('Configurar-atalho-impressao.ps1', helper.toString('utf8').replace('https://astucioso.github.io/oficina-de-vendas/etiquetas/imprimir/?direto=1', origin + '/imprimir/?direto=1'));
}
for (const name of ['index.html', 'app.js', 'cloud-store.js', 'imprimir/index.html', 'imprimir/station.js', 'imprimir/station.css', 'pdf-lib.min.js', 'print.min.js']) {
  if (!files.has(name)) throw new Error('Missing cloud dependency: ' + name);
}
async function checkNoExtra(directory, relative = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const resource = path.posix.join(relative, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Unexpected stage symlink: ' + resource);
    if (entry.isDirectory()) { await checkNoExtra(path.join(directory, entry.name), resource); continue; }
    if (!files.has(resource) || /\.(?:bin|zip|exe|pdf|pfx|pem|key|db|sqlite)$/i.test(resource)) throw new Error('Unexpected stale/private stage asset: ' + resource);
  }
}
await checkNoExtra(destination);
const evidence = { cloudOnly: true, assetsDirectory: destination, wranglerAssetsDirectory: './assets', origin, privatePdfFilesIncluded: false, physicalPrintingTested: false, files: [...files].map(([file, bytes]) => ({ file, bytes: bytes.length, sha256: sha256(bytes) })) };
const output = path.resolve(project, '../../outputs/durvex-etiquetas');
await mkdir(output, { recursive: true });
await writeFile(path.join(output, 'cloud-assets-build-evidence.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({ assetsDirectory: destination, wranglerAssetsDirectory: './assets', files: files.size, bytes: [...files.values()].reduce((total, bytes) => total + bytes.length, 0), origin, privatePdfFilesIncluded: false }, null, 2));
