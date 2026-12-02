import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = path.join(project, 'cloud/assets');
const originIndex = process.argv.indexOf('--origin');
const origin = originIndex < 0 ? null : new URL(process.argv[originIndex + 1]).origin;
const configuration = JSON.parse(await readFile(path.join(project, 'cloud/wrangler.jsonc'), 'utf8'));
assert.equal(path.resolve(project, 'cloud', configuration.assets.directory), assets, 'Wrangler must serve the audited cloud/assets directory.');
assert(configuration.assets.run_worker_first.includes('/api/*'), 'Private API routes must go to the Worker before static assets.');
assert(configuration.d1_databases.some(value => value.binding === 'DB' && !/SET_AFTER|PLACEHOLDER/i.test(value.database_id)), 'The private D1 database must be bound before deployment.');
assert((await stat(path.resolve(project, 'cloud', configuration.main))).isFile(), 'The Worker entry point is missing.');

const configSource = await readFile(path.join(assets, 'static-config.js'), 'utf8');
const context = { window: {} };
vm.runInNewContext(configSource, context, { timeout: 1000 });
assert.equal(context.window.DURVEX_CLOUD_MODE, true);
assert.equal(context.window.DURVEX_STATIC_MODE, false);
const files = [];
async function walk(directory, relative = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const resource = path.posix.join(relative, entry.name);
    assert(!entry.isSymbolicLink(), 'A public symbolic link is not permitted: ' + resource);
    if (entry.isDirectory()) { await walk(path.join(directory, entry.name), resource); continue; }
    assert(!/\.(?:pdf|pfx|pem|key|sqlite|db|zip|exe|bin)$/i.test(resource), 'A private/native file entered the static release: ' + resource);
    assert(!/(?:credential|transport\.key|settings\.json|\.env)/i.test(resource), 'A private configuration entered the static release: ' + resource);
    assert.notEqual(resource, 'downloads.js');
    files.push(resource);
  }
}
await walk(assets);
for (const dependency of ['cloud-store.js', 'pdf-lib.min.js', 'print.min.js', 'index.html', 'imprimir/index.html', 'imprimir/station.js']) assert(files.includes(dependency), 'A required cloud dependency is missing: ' + dependency);
const helper = await readFile(path.join(assets, 'Configurar-atalho-impressao.ps1'), 'utf8');
assert(helper.includes('--kiosk-printing') && helper.includes('DurvexChromeEtiquetas'));
assert(!helper.includes('conecte a pasta privada'), 'The cloud shortcut instructions still refer to the old shared folder.');
if (origin) assert(helper.includes(origin + '/imprimir/?direto=1'), 'The optional Chrome shortcut points to a different deployment. Rebuild with --origin.');
const staticAudit = spawnSync(process.execPath, [path.join(project, 'tools/check-pages-assets.mjs'), assets], { encoding: 'utf8', windowsHide: true });
if (staticAudit.status !== 0) throw new Error(staticAudit.stderr || staticAudit.stdout || 'Static dependency validation failed.');
const audit = JSON.parse(staticAudit.stdout);
console.log(JSON.stringify({ ok: true, cloudOnly: true, assets, origin, files: files.length, localHtmlDependencies: audit.localHtmlDependencies, javascriptSyntaxChecks: audit.javascriptSyntaxChecks, privatePdfFilesIncluded: false, cloudflareRuntimeTested: false, physicalPrintingTested: false }, null, 2));
