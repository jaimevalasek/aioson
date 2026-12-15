'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { runSystemPackage } = require('../src/commands/store-system');
const { collectSystemFiles, runtimeSourceFingerprint, createZipBuffer, MAX_FILE_BYTES, MAX_FILE_BYTES_BUILD, MAX_PACKAGE_BYTES, MAX_ZIP_BYTES } = require('../src/lib/system-runtime-package');
const { captureInputs } = require('../src/lib/system-runtime-inputs');

const logger = { log() {} };
const t = (key, values = {}) => `${key} ${JSON.stringify(values)}`;

async function app() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-runtime-artifact-'));
  const manifest = { slug: 'runtime-probe', name: 'Runtime Probe', version: '1.0.0', build_command: 'node build.cjs' };
  const files = {
    'system.json': JSON.stringify(manifest),
    'manifest.json': JSON.stringify({ ...manifest, compatibility: { min_play_version: '0.1.98', min_runtime_version: '1.0.0', max_runtime_version: '1.x', sidecar_contract: 'ndjson-v1', schema_version: 1, requires_migration: false } }),
    'package.json': JSON.stringify({ name: manifest.slug, version: manifest.version, scripts: { start: 'node dist/index.cjs' } }),
    'build.cjs': "const fs = require('node:fs'); fs.mkdirSync('dist', {recursive:true}); fs.writeFileSync('dist/index.cjs', 'const runtimeProbeValue = 42; console.log(runtimeProbeValue);'); console.log('BUILD_OUTPUT_SENTINEL');",
    'src/development.ts': 'const developmentSourceSentinel = true;',
    '.env': 'LOCAL_SECRET_SENTINEL=never-publish',
    'dist/source.js.map': '{"sourcesContent":["never-publish"]}',
    'uploads/customer.json': '{"privateStateSentinel":true}',
    'data/customer.db': 'privateDatabaseSentinel'
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x80, 0x00]);
  await fs.writeFile(path.join(dir, 'dist/asset.png'), binary);
  return { dir, binary };
}

test('AC-012/014: compiled assets retain binary bytes and exclude local state', async () => {
  const { dir, binary } = await app();
  const result = await collectSystemFiles(dir, { buildMode: true });
  assert.deepEqual(result.files['dist/asset.png'], binary);
  for (const forbidden of ['src/development.ts', '.env', 'dist/source.js.map', 'uploads/customer.json', 'data/customer.db']) {
    assert.equal(result.files[forbidden], undefined, forbidden);
    assert.ok(result.excluded.some((item) => forbidden === item.path || forbidden.startsWith(item.path + '/')), forbidden);
  }
});

test('AC-015: runtime capabilities probe reports the installed engine without a project or login', () => {
  const result = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', '--capabilities', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.protocolVersion, 1);
  assert.equal(output.capabilities.typeScript, typeof require('node:module').stripTypeScriptTypes === 'function');
  assert.equal(output.capabilities.binaryAssets, true);
  assert.equal(output.node, process.versions.node);
});

test('runtime snapshots retain opted-in .aioson files and fingerprint their contents', async (ctx) => {
  const { dir } = await app();
  ctx.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = {
    '.aioson/build-options.json': JSON.stringify({ include: ['docs/guide.md', 'skills\\helper'] }),
    '.aioson/docs/guide.md': 'Runtime guide',
    '.aioson/skills/helper/SKILL.md': 'Runtime skill',
    '.aioson/context/private.md': 'Unselected project context',
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  const result = await runSystemPackage({ args: [dir], options: { build: true, json: true, 'dry-run': true }, logger, t });
  assert.equal(result.ok, true);
  const paths = result.inventory.map((file) => file.path);
  assert.ok(paths.includes('.aioson/docs/guide.md'), 'the runtime needs the opted-in guide');
  assert.ok(paths.includes('.aioson/skills/helper/SKILL.md'), 'Windows separators identify the same runtime folder');
  assert.ok(!paths.includes('.aioson/context/private.md'));
  const fingerprint = await runtimeSourceFingerprint(dir);
  await fs.writeFile(path.join(dir, '.aioson/docs/guide.md'), 'Updated runtime guide');
  assert.notEqual(await runtimeSourceFingerprint(dir), fingerprint, 'editing a packaged input invalidates its review');
});

test('AC-007/011/015/016: staged version is explicit, source changes invalidate review, and build credentials are absent', async () => {
  const { dir } = await app();
  await fs.writeFile(path.join(dir, 'build.cjs'), "const fs = require('node:fs'); fs.mkdirSync('dist',{recursive:true}); fs.writeFileSync('dist/index.cjs','console.log(42)'); fs.writeFileSync('dist/build-env.json',JSON.stringify({hasToken:!!process.env.AIOSON_TOKEN,hasNodeOptions:!!process.env.NODE_OPTIONS}));");
  const result = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json', '--runtime-version', '1.2.3'], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, AIOSON_TOKEN: 'PUBLISH_SECRET_SENTINEL', NODE_OPTIONS: '' }
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.manifest.version, '1.2.3');
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8')).version, '1.0.0');
  assert.equal(output.inventory.find(file => file.path === 'dist/build-env.json').sha256,
    crypto.createHash('sha256').update(JSON.stringify({ hasToken: false, hasNodeOptions: false })).digest('hex'));
  assert.equal(await fs.access(path.join(dir, 'dist/build-env.json')).then(() => true, () => false), false);
  assert.equal(output.sourceFingerprint, await runtimeSourceFingerprint(dir));
  await fs.writeFile(path.join(dir, 'src/development.ts'), 'const changedBuildInput = true;');
  assert.notEqual(output.sourceFingerprint, await runtimeSourceFingerprint(dir));
});

test('AC-010/011/012/015/016: system:package --build --json is a local protected ZIP with a verifiable inventory and digest', async () => {
  const { dir, binary } = await app();
  const result = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, AIOSON_LIVE_SESSION: '', AIOSON_LIVE_SESSION_ID: '' }
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.protocolVersion, 1);
  assert.equal(output.runtime.entrypoint, 'node dist/index.cjs');
  const zip = await fs.readFile(output.path);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(output.sha256, crypto.createHash('sha256').update(zip).digest('hex'));
  assert.equal(output.zipBytes, zip.length);
  assert.equal(output.inventory.find((item) => item.path === 'dist/asset.png').bytes, binary.length);
  assert.ok(output.excluded.some((item) => item.path === 'uploads'));
  assert.ok(!result.stdout.includes('BUILD_OUTPUT_SENTINEL'));
});

test('AC-012, AC-013, AC-015: protection failure cannot be bypassed in runtime packaging', async () => {
  const { dir } = await app();
  await fs.mkdir(path.join(dir, 'server'));
  await fs.writeFile(path.join(dir, 'server/broken.ts'), 'interface Unclosed {');
  await assert.rejects(runSystemPackage({ args: [dir], options: { build: true, 'allow-raw-source': true }, logger, t }), /system.error_raw_source/);
});

test('OBS-6b041b: a manifest.json holding null, a list, a number or text gets the manifest error, never a TypeError', async (ctx) => {
  const { dir } = await app();
  ctx.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const content of ['null', '[]', '42', '"runtime-probe"']) {
    await fs.writeFile(path.join(dir, 'manifest.json'), content);
    await assert.rejects(runSystemPackage({ args: [dir], options: { build: true, json: true, 'dry-run': true }, logger, t }), (error) => {
      assert.ok(!(error instanceof TypeError), `${content}: ${error.message}`);
      assert.match(error.message, /^manifest\.json must match system\.json identity\/version/, content);
      return true;
    });
  }
});

test('AC-010/012/014: installed build dependency works through the snapshot without shipping its cache', async () => {
  const { dir } = await app();
  const dependency = path.join(dir, 'node_modules', 'qa-build-dependency');
  await fs.mkdir(dependency, { recursive: true });
  await fs.writeFile(path.join(dependency, 'package.json'), JSON.stringify({ name: 'qa-build-dependency', version: '1.0.0', main: 'index.cjs' }));
  await fs.writeFile(path.join(dependency, 'index.cjs'), 'module.exports = () => 42;');
  await fs.writeFile(path.join(dir, 'build.cjs'), "const fs=require('node:fs'),value=require('qa-build-dependency')();fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.cjs','console.log('+value+')');");
  const result = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const report = JSON.parse(result.stdout);
  const zip = await fs.readFile(report.path);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0);
  let offset = zip.readUInt32LE(end + 16);
  const names = [];
  let compiled;
  // Read the standard central directory independently of the ZIP writer.
  for (let index = 0; index < zip.readUInt16LE(end + 10); index++) {
    assert.equal(zip.readUInt32LE(offset), 0x02014b50);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    names.push(name);
    if (name === 'dist/index.cjs') {
      const local = zip.readUInt32LE(offset + 42);
      assert.equal(zip.readUInt32LE(local), 0x04034b50);
      const data = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const compressed = zip.subarray(data, data + zip.readUInt32LE(offset + 20));
      const method = zip.readUInt16LE(offset + 10);
      assert.ok(method === 0 || method === 8);
      compiled = (method === 0 ? compressed : require('node:zlib').inflateRawSync(compressed)).toString('utf8');
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  assert.ok(!names.some(file => file === 'node_modules' || file.startsWith('node_modules/')));
  assert.ok(report.excluded.some(file => file.path === 'node_modules'));
  assert.equal(typeof compiled, 'string');
  const execution = spawnSync(process.execPath, ['-e', compiled], { encoding: 'utf8' });
  assert.equal(execution.status, 0, execution.stderr);
  assert.equal(execution.stdout.trim(), '42');
});

test('a nested project builds with its own installed dependencies through the snapshot', async () => {
  const { dir } = await app();
  // A web/ front end with its own package.json and node_modules, built from the root (npm --prefix web run build).
  const dependency = path.join(dir, 'web', 'node_modules', 'qa-web-dependency');
  await fs.mkdir(dependency, { recursive: true });
  await fs.writeFile(path.join(dir, 'web', 'package.json'), JSON.stringify({ name: 'runtime-probe-web', version: '1.0.0' }));
  await fs.writeFile(path.join(dependency, 'package.json'), JSON.stringify({ name: 'qa-web-dependency', version: '1.0.0', main: 'index.cjs' }));
  await fs.writeFile(path.join(dependency, 'index.cjs'), 'module.exports = () => 7;');
  await fs.writeFile(path.join(dir, 'web', 'build.cjs'), "const fs=require('node:fs'),value=require('qa-web-dependency')();fs.mkdirSync('../dist',{recursive:true});fs.writeFileSync('../dist/index.cjs','console.log('+value+')');");
  await fs.writeFile(path.join(dir, 'system.json'), JSON.stringify({ slug: 'runtime-probe', name: 'Runtime Probe', version: '1.0.0', build_command: 'cd web && node build.cjs' }));
  const result = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.excluded.some(file => file.path === 'web/node_modules'));
  const zip = (await fs.readFile(report.path)).toString('latin1');
  assert.ok(!zip.includes('web/node_modules/'));
  assert.ok(zip.includes('dist/index.cjs'));
  // Removing the snapshot unlinks the junction; the author's installed dependencies stay.
  assert.ok(await fs.stat(path.join(dependency, 'index.cjs')).then(() => true, () => false));
});

test('a file: dependency inside the app travels byte for byte; one outside the app stops the package', async () => {
  const { dir } = await app();
  const tarball = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]);
  await fs.mkdir(path.join(dir, 'vendor'), { recursive: true });
  await fs.writeFile(path.join(dir, 'vendor', 'local-sdk-1.0.0.tgz'), tarball);
  const pkg = { name: 'runtime-probe', version: '1.0.0', scripts: { start: 'node dist/index.cjs' }, dependencies: { 'local-sdk': 'file:vendor/local-sdk-1.0.0.tgz' } };
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg));
  const packaged = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(packaged.status, 0, packaged.stdout || packaged.stderr);
  const report = JSON.parse(packaged.stdout);
  const packagedTarball = report.inventory.find(file => file.path === 'vendor/local-sdk-1.0.0.tgz');
  assert.ok(packagedTarball, 'the tarball travels');
  // Byte for byte: same size and hash as the author's file (never decoded as text or protected).
  assert.equal(packagedTarball.bytes, tarball.length);
  assert.equal(packagedTarball.sha256, crypto.createHash('sha256').update(tarball).digest('hex'));
  assert.ok(!report.excluded.some(file => file.path === 'vendor/local-sdk-1.0.0.tgz'));

  pkg.dependencies['local-sdk'] = 'file:../outside-sdk';
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg));
  const refused = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(refused.status, 0);
  const error = JSON.parse(refused.stdout).error;
  assert.equal(error.code, 'runtime_collection_failed');
  assert.deepEqual(error.files, ['package.json']);
});

test("the app's package-lock.json travels so every install gets the same dependencies; an out-of-date one stops the package", async () => {
  const { dir } = await app();
  const pkg = { name: 'runtime-probe', version: '1.0.0', scripts: { start: 'node dist/index.cjs' }, dependencies: { 'left-pad': '^1.3.0' } };
  const lock = { name: 'runtime-probe', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'runtime-probe', version: '1.0.0', dependencies: { 'left-pad': '^1.3.0' } }, 'node_modules/left-pad': { version: '1.3.0' } } };
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg));
  await fs.writeFile(path.join(dir, 'package-lock.json'), JSON.stringify(lock, null, 2));
  await fs.mkdir(path.join(dir, 'web'), { recursive: true });
  await fs.writeFile(path.join(dir, 'web', 'package-lock.json'), '{}');
  const packaged = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(packaged.status, 0, packaged.stdout || packaged.stderr);
  const report = JSON.parse(packaged.stdout);
  const packagedLock = report.inventory.find(file => file.path === 'package-lock.json');
  assert.ok(packagedLock, 'the root lockfile travels');
  assert.equal(packagedLock.sha256, crypto.createHash('sha256').update(JSON.stringify(lock, null, 2)).digest('hex'));
  // Only the app's own lockfile: a nested project's lock is not what the consumer installs.
  assert.ok(!report.inventory.some(file => file.path === 'web/package-lock.json'));

  pkg.dependencies['new-dep'] = '^2.0.0';
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg));
  const refused = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(refused.status, 0);
  const error = JSON.parse(refused.stdout).error;
  assert.equal(error.code, 'runtime_collection_failed');
  assert.deepEqual(error.files, ['package-lock.json']);
});

test('AC-012: build-generated external links remain blocked outside the dependency cache', async () => {
  const { dir } = await app();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-external-private-'));
  await fs.writeFile(path.join(outside, 'customer.json'), 'PRIVATE_LINK_SENTINEL');
  await fs.writeFile(path.join(dir, 'build.cjs'), `const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.cjs','console.log(42)');fs.symlinkSync(${JSON.stringify(outside)},'dist/external',${JSON.stringify(process.platform === 'win32' ? 'junction' : 'dir')});`);
  const result = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.error.code, 'runtime_collection_failed');
  assert.ok(!result.stdout.includes('PRIVATE_LINK_SENTINEL'));
});

test('AC-012: a runtime link outside the project is refused instead of packaging its bytes', async () => {
  const { dir } = await app();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-private-data-'));
  await fs.writeFile(path.join(outside, 'customer.json'), '{"privateCustomer":true}');
  await fs.symlink(outside, path.join(dir, '.aioson'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.mkdir(path.join(outside, 'squads'));
  await fs.writeFile(path.join(outside, 'squads/private.json'), '{"privateCustomer":true}');
  await assert.rejects(runSystemPackage({ args: [dir], options: { build: true }, logger, t }), /outside|symlink|link|junction/i);
});

test('AC-014: protection cannot inflate a runtime file beyond its declared limit', async () => {
  const { dir } = await app();
  await fs.writeFile(path.join(dir, 'dist/index.js'), 'module.exports = 42;');
  const result = await collectSystemFiles(dir, {
    buildMode: true,
    protection: { level: 'max', obfuscator: { obfuscate: () => ({ getObfuscatedCode: () => 'x'.repeat(MAX_FILE_BYTES_BUILD + 1) }) } }
  });
  assert.equal(result.files['dist/index.js'], undefined);
  assert.ok(result.errors.some((item) => item.includes('dist/index.js') && item.includes('size limit')));
});

test('AC-011/012: packaging preserves author package metadata and reports only bounded failed filenames', async () => {
  const { dir } = await app();
  const packagePath = path.join(dir, 'package.json');
  const original = JSON.parse(await fs.readFile(packagePath, 'utf8'));
  original.version = '0.9.0';
  await fs.writeFile(packagePath, JSON.stringify(original));
  const result = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(await fs.readFile(packagePath, 'utf8')).version, '0.9.0');
  await fs.writeFile(path.join(dir, 'build.cjs'), "const fs=require('node:fs');fs.writeFileSync('dist/index.cjs', 'function { BROKEN_CODE_SECRET_SENTINEL');");
  const failed = spawnSync(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(failed.status, 0);
  const report = JSON.parse(failed.stdout);
  assert.equal(report.error.code, 'runtime_protection_failed');
  assert.deepEqual(report.error.files, ['dist/index.cjs']);
  assert.ok(!failed.stdout.includes('BROKEN_CODE_SECRET_SENTINEL'));
});

test('AC-011/016: editing an input after compilation starts cannot authorize an older artifact', async () => {
  const { dir } = await app();
  const control = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-build-control-'));
  const input = path.join(dir, 'src/input.cjs');
  await fs.writeFile(input, 'console.log("initial-input")');
  const started = path.join(control, 'started');
  const resume = path.join(control, 'resume');
  await fs.writeFile(path.join(dir, 'build.cjs'), `const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('src/input.cjs','dist/index.cjs');fs.writeFileSync(${JSON.stringify(started)},'ready');const deadline=Date.now()+10000;while(!fs.existsSync(${JSON.stringify(resume)})){if(Date.now()>deadline)throw Error('test deadline');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);}`);
  const child = spawn(process.execPath, [path.resolve('bin/aioson.js'), 'system:package', dir, '--build', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  try {
    const deadline = Date.now() + 10000;
    while (!await fs.access(started).then(() => true, () => false)) {
      if (Date.now() > deadline) throw Error('Build did not reach its input snapshot');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await fs.writeFile(input, 'console.log("changed-input")');
    await fs.writeFile(resume, 'continue');
    assert.equal(await exited, 1, stderr);
    assert.equal(JSON.parse(stdout).error.code, 'runtime_inputs_changed');
  } finally { if (child.exitCode === null) child.kill(); }
});

async function inventoryProject(ctx, files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-runtime-inventory-'));
  ctx.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  return dir;
}

async function listedFiles(root, prefix = '') {
  const found = [];
  for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...await listedFiles(root, relative));
    else found.push(relative);
  }
  return found;
}

test('source inventory follows .gitignore: ignored local state is not copied and does not change the fingerprint', async (ctx) => {
  const dir = await inventoryProject(ctx, {
    '.gitignore': 'scratch/\nresources/*.bin\n.env\ndist/\ndist-server/\n',
    'system.json': JSON.stringify({ slug: 'inventory-probe', version: '1.0.0', build_output_dirs: ['dist-server'] }),
    'src/index.ts': 'export const value = 1;',
    'resources/keep.json': '{}',
    'resources/model.bin': 'heavy',
    'scratch/notes.txt': 'local',
    '.env': 'LOCAL_SECRET_SENTINEL=build-only',
    'dist/index.html': 'built',
    'dist-server/index.js': 'built',
    'server/dist/index.js': 'built',
    'server/scratch/notes.txt': 'local',
  });
  const snapshot = await captureInputs(dir, { outputDirs: new Set(['dist-server']), aiosonIncludes: [] });
  try {
    const copied = await listedFiles(snapshot.directory);
    for (const kept of ['src/index.ts', 'resources/keep.json', 'system.json', '.gitignore', 'dist/index.html', 'dist-server/index.js', 'server/dist/index.js', '.env']) assert.ok(copied.includes(kept), kept);
    for (const left of ['scratch/notes.txt', 'server/scratch/notes.txt', 'resources/model.bin']) assert.ok(!copied.includes(left), left);
    assert.ok(snapshot.excluded.some(item => item.path === 'scratch' && item.reason === 'gitignore'));
  } finally { await snapshot.dispose(); }
  const before = await runtimeSourceFingerprint(dir);
  await fs.writeFile(path.join(dir, 'scratch/notes.txt'), 'changed');
  assert.equal(await runtimeSourceFingerprint(dir), before);
  await fs.writeFile(path.join(dir, 'src/index.ts'), 'export const value = 2;');
  assert.notEqual(await runtimeSourceFingerprint(dir), before);
});

test('the build reads a gitignored env file, and no env file reaches the package', async (ctx) => {
  const { dir } = await app();
  ctx.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, '.gitignore'), '.env\n.env.*\ndist/\n');
  await fs.writeFile(path.join(dir, '.env.production'), 'LOCAL_SECRET_SENTINEL=never-publish');
  await fs.writeFile(path.join(dir, 'build.cjs'), "const fs = require('node:fs'); fs.mkdirSync('dist',{recursive:true}); fs.writeFileSync('dist/index.cjs','console.log(42)'); fs.writeFileSync('dist/build-env.json',JSON.stringify({env:fs.existsSync('.env'),production:fs.existsSync('.env.production')}));");
  const result = await runSystemPackage({ args: [dir], options: { build: true, json: true, 'dry-run': true }, logger, t });
  assert.equal(result.ok, true);
  assert.equal(result.inventory.find(item => item.path === 'dist/build-env.json').sha256,
    crypto.createHash('sha256').update(JSON.stringify({ env: true, production: true })).digest('hex'), 'the build ran with both env files beside it');
  assert.deepEqual(result.inventory.filter(item => path.basename(item.path).startsWith('.env')), []);
  const fingerprint = await runtimeSourceFingerprint(dir);
  await fs.writeFile(path.join(dir, '.env'), 'LOCAL_SECRET_SENTINEL=changed');
  assert.notEqual(await runtimeSourceFingerprint(dir), fingerprint, 'a value the build inlines changes what was reviewed');
});

test('an ignored folder larger than the review limit does not block the package; real sources still do', async (ctx) => {
  const oversized = 1024 * 1024 * 1024 + 1;
  const dir = await inventoryProject(ctx, { '.gitignore': 'scratch/\n', 'system.json': JSON.stringify({ slug: 'inventory-limit', version: '1.0.0' }), 'src/index.ts': 'export {};', 'scratch/huge.bin': '' });
  await fs.truncate(path.join(dir, 'scratch/huge.bin'), oversized);
  await runtimeSourceFingerprint(dir);
  await fs.writeFile(path.join(dir, 'src/huge.bin'), '');
  await fs.truncate(path.join(dir, 'src/huge.bin'), oversized);
  await assert.rejects(captureInputs(dir, { outputDirs: new Set(), aiosonIncludes: [] }), /exceeds the review limit/);
});

async function withDeckDocuments(dir) {
  const files = {
    'docs/deck/combinados.md': '# Combinados\n\nDECK_DOCUMENT_SENTINEL\n',
    'docs/deck/Notas da Reuniao.md': '# Notas\n',
    'docs/deck/anexos/lista.md': '# Lista\n',
    'docs/guide.md': '# Guide that ships\n',
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  return ['docs/deck/combinados.md', 'docs/deck/Notas da Reuniao.md', 'docs/deck/anexos/lista.md'];
}

function deckExclusions(excluded) {
  return excluded.filter((item) => item.reason === 'Deck document (docs/deck/), kept out of the package').map((item) => item.path).sort();
}

test('AC-deck-work-breadth-25: code mode leaves every docs/deck file out and reports each one', async (ctx) => {
  const { dir } = await app();
  ctx.after(() => fs.rm(dir, { recursive: true, force: true }));
  const deckFiles = await withDeckDocuments(dir);
  const result = await collectSystemFiles(dir, { buildMode: false });
  assert.deepEqual(Object.keys(result.files).filter((file) => file.startsWith('docs/deck')), []);
  assert.ok(!Object.values(result.files).some((content) => String(content).includes('DECK_DOCUMENT_SENTINEL')));
  assert.equal(typeof result.files['docs/guide.md'], 'string', 'other Markdown still ships in code mode');
  assert.deepEqual(deckExclusions(result.excluded), [...deckFiles].sort());
});

test('AC-deck-work-breadth-25: build mode leaves every docs/deck file out of the inputs and the package and reports each one', async (ctx) => {
  const { dir } = await app();
  ctx.after(() => fs.rm(dir, { recursive: true, force: true }));
  const deckFiles = await withDeckDocuments(dir);
  await fs.writeFile(path.join(dir, 'build.cjs'), "const fs = require('node:fs'); fs.mkdirSync('dist',{recursive:true}); fs.writeFileSync('dist/index.cjs','console.log(42)'); fs.writeFileSync('dist/saw-deck.json', JSON.stringify(fs.existsSync('docs/deck')));");
  const result = await runSystemPackage({ args: [dir], options: { build: true, json: true, 'dry-run': true }, logger, t });
  assert.equal(result.ok, true);
  assert.deepEqual(result.inventory.filter((item) => item.path.startsWith('docs/deck')), []);
  assert.equal(result.inventory.find((item) => item.path === 'dist/saw-deck.json').sha256,
    crypto.createHash('sha256').update('false').digest('hex'), 'the build never saw the Deck documents');
  assert.deepEqual(deckExclusions(result.excluded), [...deckFiles].sort());
});

// ---------------------------------------------------------------- the AIOSON plans folder (plans/) at the app's root
async function withPlans(dir) {
  const files = {
    'plans/editor/intake.md': '# Intake\n\nPLANS_SENTINEL\n',
    'plans/editor/attachments/reference.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
    'plans/editor/manifest.json': '{"plansSentinel":true}',
  };
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  return Object.keys(files).sort();
}

function plansExclusions(excluded) {
  return excluded.filter((item) => item.reason === 'AIOSON plans (plans/), kept out of the package').map((item) => item.path).sort();
}

test('code mode leaves every file of the root plans/ folder out and reports each one; a plans folder inside the code still ships', async (ctx) => {
  const { dir } = await app();
  ctx.after(() => fs.rm(dir, { recursive: true, force: true }));
  const planFiles = await withPlans(dir);
  await fs.mkdir(path.join(dir, 'server/plans'), { recursive: true });
  await fs.writeFile(path.join(dir, 'server/plans/pricing.js'), 'module.exports = { pro: 10 };');
  const result = await collectSystemFiles(dir, { buildMode: false });
  assert.deepEqual(Object.keys(result.files).filter((file) => file.startsWith('plans/')), []);
  assert.ok(!Object.values(result.files).some((content) => String(content).includes('PLANS_SENTINEL')));
  assert.equal(typeof result.files['server/plans/pricing.js'], 'string', 'only the root plans/ folder is AIOSON tooling');
  assert.deepEqual(plansExclusions(result.excluded), planFiles);
});

test('build mode leaves the root plans/ folder out of the inputs and the package, and reports each file', async (ctx) => {
  const { dir } = await app();
  ctx.after(() => fs.rm(dir, { recursive: true, force: true }));
  const planFiles = await withPlans(dir);
  await fs.writeFile(path.join(dir, 'build.cjs'), "const fs = require('node:fs'); fs.mkdirSync('dist/plans',{recursive:true}); fs.writeFileSync('dist/index.cjs','console.log(42)'); fs.writeFileSync('dist/plans/page.json', JSON.stringify(fs.existsSync('plans')));");
  const result = await runSystemPackage({ args: [dir], options: { build: true, json: true, 'dry-run': true }, logger, t });
  assert.equal(result.ok, true);
  assert.deepEqual(result.inventory.filter((item) => item.path.startsWith('plans/')), []);
  assert.equal(result.inventory.find((item) => item.path === 'dist/plans/page.json').sha256,
    crypto.createHash('sha256').update('false').digest('hex'), 'the build never saw plans/, and its own output named plans still ships');
  assert.deepEqual(plansExclusions(result.excluded), planFiles);
});

// ---------------------------------------------------------------- data files (a SQLite database) and the size of a single file
async function dataApp(ctx, extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-data-app-'));
  ctx.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = { 'system.json': JSON.stringify({ slug: 'data-probe', version: '1.0.0' }), 'package.json': JSON.stringify({ name: 'data-probe', scripts: { start: 'node server.js' } }), 'server.js': 'console.log(1);', ...extra };
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  return dir;
}
// Bytes that are not valid UTF-8 text, so a decode as text would change them.
const databaseBytes = (size) => { const bytes = crypto.randomBytes(size); bytes.set([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0xff, 0xfe, 0x80, 0x00]); return bytes; };

test('a SQLite database travels byte for byte, in code mode and in build mode', async (ctx) => {
  const bytes = databaseBytes(3 * 1024 * 1024);
  const dir = await dataApp(ctx);
  await fs.mkdir(path.join(dir, 'base'), { recursive: true });
  await fs.writeFile(path.join(dir, 'base/knowledge.sqlite'), bytes);
  for (const buildMode of [false, true]) {
    const result = await collectSystemFiles(dir, { buildMode });
    assert.ok(Buffer.isBuffer(result.files['base/knowledge.sqlite']), `bytes, not text (buildMode ${buildMode})`);
    assert.ok(result.files['base/knowledge.sqlite'].equals(bytes), `identical bytes (buildMode ${buildMode})`);
    assert.deepEqual(result.errors, []);
  }
});

test('the ZIP of an app with a database carries it whole, and stays under the ZIP limit of the package', async (ctx) => {
  const bytes = databaseBytes(3 * 1024 * 1024);
  const dir = await dataApp(ctx, { 'base/knowledge.sqlite': bytes });
  const { files } = await collectSystemFiles(dir, { buildMode: false });
  const zip = await createZipBuffer(files);
  assert.ok(zip.length > bytes.length && zip.length < MAX_ZIP_BYTES, `zip is ${zip.length} bytes`);
});

test('a file between the old limit and the new one is packaged; one over the new limit is left out and reported', async (ctx) => {
  const dir = await dataApp(ctx, { 'data/two-megabytes.json': JSON.stringify({ text: 'x'.repeat(2 * 1024 * 1024) }), 'data/huge.json': 'x'.repeat(MAX_FILE_BYTES + 1) });
  for (const buildMode of [false, true]) {
    const result = await collectSystemFiles(dir, { buildMode });
    assert.ok(result.files['data/two-megabytes.json'], `2 MB is accepted (buildMode ${buildMode})`);
    assert.equal(result.files['data/huge.json'], undefined);
    assert.ok(result.errors.some((item) => item.includes('data/huge.json') && item.includes('too large')));
    assert.ok(result.excluded.some((item) => item.path === 'data/huge.json' && item.reason === 'file size limit'));
  }
  assert.ok(MAX_FILE_BYTES <= MAX_PACKAGE_BYTES, 'one file cannot be allowed to be larger than the whole package');
});

test('executables and libraries are still refused: only data was added to the types an app may carry', async (ctx) => {
  const dir = await dataApp(ctx, { 'bin/tool.exe': 'MZ', 'lib/native.dll': 'MZ', 'lib/native.node': 'MZ', 'base/ok.sqlite': databaseBytes(64) });
  for (const buildMode of [false, true]) {
    const result = await collectSystemFiles(dir, { buildMode });
    assert.ok(result.files['base/ok.sqlite']);
    for (const refused of ['bin/tool.exe', 'lib/native.dll', 'lib/native.node']) {
      assert.equal(result.files[refused], undefined, `${refused} stays out (buildMode ${buildMode})`);
      assert.ok(result.excluded.some((item) => item.path === refused && item.reason === 'not a supported runtime file'));
    }
  }
});

test('an icon is read as bytes in code mode too, so it is not corrupted by a text decode', async (ctx) => {
  const icon = Buffer.from([0x00, 0x00, 0x01, 0x00, 0xff, 0xfe, 0x80, 0x81]);
  const dir = await dataApp(ctx, { 'public/favicon.ico': icon });
  const result = await collectSystemFiles(dir, { buildMode: false });
  assert.ok(Buffer.isBuffer(result.files['public/favicon.ico']) && result.files['public/favicon.ico'].equals(icon));
});

test('a database of one installation never travels: local-state folders and .aioson, in both modes', async (ctx) => {
  const local = ['.data/app.sqlite', 'uploads/users.sqlite3', 'server/.runtime/state.sqlite', 'Backups/old.SQLITE', '.aioson/squads/sales/memory.sqlite'];
  const shipped = ['base/knowledge.sqlite', 'src/logs/format.js', '.aioson/squads/sales/agent.md'];
  const dir = await dataApp(ctx, Object.fromEntries([...local, ...shipped].map((name) => [name, /sqlite/i.test(name) ? databaseBytes(64) : 'const a = 1;'])));
  for (const buildMode of [false, true]) {
    const { files } = await collectSystemFiles(dir, { buildMode });
    for (const name of local) assert.equal(files[name], undefined, `${name} stays out (buildMode ${buildMode})`);
    assert.ok(files['base/knowledge.sqlite'], 'the data the app ships still travels');
    assert.ok(files['.aioson/squads/sales/agent.md'], 'the squad itself still travels');
  }
  const code = await collectSystemFiles(dir, { buildMode: false });
  assert.ok(code.files['src/logs/format.js'], 'a source folder named logs is still source in code mode');
  assert.ok(code.excluded.some((item) => item.path === '.data/app.sqlite' && item.reason === 'local installation database'));
});
