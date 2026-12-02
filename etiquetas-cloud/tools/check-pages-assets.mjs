import { readFile, readdir, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = path.resolve(process.argv[2] || path.join(project, '../../outputs/durvex-etiquetas/github-pages-web/etiquetas'));
const files = [];
async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Unexpected symbolic link: ' + full);
    if (entry.isDirectory()) await walk(full); else files.push(full);
  }
}
await walk(stage);
let localReferences = 0, syntaxChecks = 0;
for (const file of files) {
  if (file.endsWith('.js') || file.endsWith('.mjs')) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', windowsHide: true });
    if (result.status !== 0) throw new Error('JavaScript parse failed: ' + file + '\n' + result.stderr);
    syntaxChecks++;
  }
  if (!file.endsWith('.html')) continue;
  const html = await readFile(file, 'utf8');
  for (const match of html.matchAll(/\b(?:src|href)\s*=\s*(["'])(.*?)\1/gi)) {
    const reference = match[2];
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference)) continue;
    const resource = decodeURIComponent(reference.split(/[?#]/, 1)[0]);
    let target = path.resolve(path.dirname(file), resource || '.');
    if (!target.startsWith(stage + path.sep) && target !== stage) throw new Error('A link leaves the deployment subfolder: ' + reference);
    let info;
    try { info = await stat(target); } catch { throw new Error('Missing local dependency in ' + path.relative(stage, file) + ': ' + reference); }
    if (info.isDirectory()) { target = path.join(target, 'index.html'); await stat(target); }
    localReferences++;
  }
}
console.log(JSON.stringify({ stage, files: files.length, localHtmlDependencies: localReferences, javascriptSyntaxChecks: syntaxChecks, ok: true, browserExecutionTested: false, physicalPrintingTested: false }, null, 2));
