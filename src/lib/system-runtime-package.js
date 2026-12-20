'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const ignore = require('ignore');
const { excludeWorkingFolder, workingFolderReason } = require('./working-folders');
const { exists } = require('../utils');
const { collectStagedSecretFindings } = require('./security/staged-secret-detector');
const { isInside, assertInstallSlug } = require('./store/install-containment');
const { isSquadProjectState } = require('./squad-package');
const { DatabaseRefusal, checkDatabase } = require('./store/database-declaration');
const { createHash } = require('node:crypto');

let _terser = null;
function getTerser() {
  if (!_terser) _terser = require('terser');
  return _terser;
}

// Top level só é renomeado em módulo: num script solto os nomes de topo são
// globais e outro arquivo pode depender deles. Em ESM os exports mantêm o nome
// público; em CommonJS `require`/`module.exports` são livres e não são tocados.
function detectModuleKind(code) {
  if (/(?:^|[;}\n])\s*(?:import\s*[\w{*'"]|export\s*[\w{*])/m.test(code)) return 'esm';
  if (/\brequire\s*\(|\bmodule\.exports\b|\bexports\.\w/.test(code)) return 'cjs';
  return 'script';
}

// Níveis de proteção do --build (system.json `build_protection` ou
// `--protection=`):
// - standard: terser com compressão e mangling inclusive de top level em módulos.
//   Nomes de classe ficam (erros e `instanceof` por nome dependem deles).
// - max: standard + javascript-obfuscator (strings cifradas em rc4, fluxo de
//   controle achatado). O ofuscador NÃO é dependência do CLI — cada release
//   trouxe risco de supply chain a todo usuário do aioson. Ele é carregado do
//   node_modules do app, com versão exata declarada no package.json do app.
const PROTECTION_LEVELS = ['standard', 'max'];
const OBFUSCATOR_PACKAGE = 'javascript-obfuscator';
const MAX_OBFUSCATION_OPTIONS = Object.freeze({
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.5,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: 'hexadecimal',
  numbersToExpressions: true,
  renameGlobals: false,
  selfDefending: false,
  simplify: true,
  sourceMap: false,
  splitStrings: true,
  splitStringsChunkLength: 8,
  stringArray: true,
  stringArrayCallsTransform: true,
  stringArrayEncoding: ['rc4'],
  stringArrayIndexShift: true,
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayThreshold: 1,
  stringArrayWrappersCount: 2,
  stringArrayWrappersType: 'function',
  transformObjectKeys: false,
  unicodeEscapeSequence: false
});

async function minifyForRuntime(code) {
  const kind = detectModuleKind(code);
  const result = await getTerser().minify(code, {
    module: kind === 'esm',
    toplevel: kind !== 'script',
    compress: { passes: 2 },
    mangle: { keep_classnames: true },
    keep_classnames: true,
    format: { comments: false }
  });
  if (typeof result.code !== 'string') throw new Error('terser returned no code');
  return result.code;
}

// Toda entrada JS passa pela transformação, inclusive bundles com linhas longas:
// o formato do arquivo não prova que ele não contenha fonte legível. No nível
// max, o ofuscador também recebe bundles de frontend.
// Devolve `{ code, protected, failed }`. O publish bloqueia falhas por padrão.
async function protectJs(code, { level = 'standard', obfuscator = null } = {}) {
  try {
    let out = await minifyForRuntime(code);
    if (level === 'max' && out.trim()) {
      out = obfuscator.obfuscate(out, MAX_OBFUSCATION_OPTIONS).getObfuscatedCode();
    }
    return { code: out, protected: true, failed: false };
  } catch {
    return { code, protected: false, failed: true };
  }
}

async function obfuscateJs(code, protection) {
  return (await protectJs(code, protection)).code;
}

function resolveProtectionLevel(options, manifest, t) {
  const raw = options.protection !== undefined ? options.protection : manifest && manifest.build_protection;
  if (raw === undefined || raw === null) return 'standard';
  const level = String(raw).trim().toLowerCase();
  if (!PROTECTION_LEVELS.includes(level)) {
    throw new Error(t('system.error_protection_level', { value: String(raw), levels: PROTECTION_LEVELS.join(', ') }));
  }
  return level;
}

// Carrega o ofuscador do próprio app: versão exata no package.json e módulo
// resolvido dentro do node_modules do app (nunca de uma pasta-pai).
function loadAppObfuscator(dir, t) {
  const appDir = path.resolve(dir);
  const missing = () => new Error(t('system.error_obfuscator_missing', { pkg: OBFUSCATOR_PACKAGE }));
  let pkg;
  try {
    pkg = JSON.parse(require('node:fs').readFileSync(path.join(appDir, 'package.json'), 'utf8'));
  } catch {
    throw missing();
  }
  const declared = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }[OBFUSCATOR_PACKAGE];
  if (!declared) throw missing();
  if (!/^\d+\.\d+\.\d+$/.test(String(declared).trim())) {
    throw new Error(t('system.error_obfuscator_unpinned', { pkg: OBFUSCATOR_PACKAGE, version: String(declared) }));
  }
  const appRequire = require('node:module').createRequire(path.join(appDir, 'package.json'));
  let resolved;
  try {
    resolved = appRequire.resolve(OBFUSCATOR_PACKAGE);
  } catch {
    throw missing();
  }
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  let appModules = path.join(appDir, 'node_modules') + path.sep;
  try {
    appModules = require('node:fs').realpathSync(path.join(appDir, 'node_modules')) + path.sep;
  } catch { /* sem node_modules → resolve acima já falhou ou veio de fora */ }
  if (!norm(path.resolve(resolved)).startsWith(norm(appModules))) throw missing();
  const mod = appRequire(OBFUSCATOR_PACKAGE);
  const api = mod && typeof mod.obfuscate === 'function' ? mod : mod && mod.default;
  if (!api || typeof api.obfuscate !== 'function') throw missing();
  return api;
}

// TypeScript de runtime e vite.config.* — arquivos que o app executa ou lê
// diretamente após o build. Node >= 22.13 traz `module.stripTypeScriptTypes`
// (amaro/swc):
// remove tipos e converte enums/parameter properties em JS puro; o resultado
// passa pelo mesmo terser do código compilado e volta SOB O MESMO caminho
// `.ts` — JS puro é TS válido, então `tsx server/server.ts` segue funcionando.
// Devolve null quando não dá pra proteger (Node antigo, sintaxe que o strip
// não aceita, JSX): o chamador decide o que fazer com o fonte cru.
function getTypeStripper() {
  try {
    const { stripTypeScriptTypes } = require('node:module');
    return typeof stripTypeScriptTypes === 'function' ? stripTypeScriptTypes : null;
  } catch {
    return null;
  }
}

async function protectRuntimeTypeScript(code, protection) {
  const strip = getTypeStripper();
  if (!strip) return null;
  // O strip emite um ExperimentalWarning na primeira chamada — ruído no log do
  // publish que não muda nada pro usuário. Silenciado só durante a chamada.
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const text = typeof warning === 'string' ? warning : String((warning && warning.message) || '');
    if (/stripTypeScriptTypes/.test(text)) return undefined;
    return emitWarning.call(process, warning, ...rest);
  };
  let stripped;
  try {
    stripped = strip(code, { mode: 'transform' });
  } catch {
    return null;
  } finally {
    process.emitWarning = emitWarning;
  }
  const result = await protectJs(stripped, protection);
  return result.failed ? null : result.code;
}

// Fonte de runtime que ficaria legível no pacote é um erro de publish, não um
// aviso: a promessa do --build é "fonte excluído". `--allow-raw-source` é a
// decisão explícita do dono de embarcar assim mesmo.
function rawSourceError(rawSource, options, t) {
  if (!rawSource.length || options['allow-raw-source']) return null;
  return new Error(t('system.error_raw_source', { count: rawSource.length, files: rawSource.join(', ') }));
}

function unprotectedJsError(unprotectedJs, options, t) {
  if (!unprotectedJs.length || options['allow-raw-source']) return null;
  return new Error(t('system.error_unprotected_js', { count: unprotectedJs.length, files: unprotectedJs.join(', ') }));
}

function startEntryError(files, t) {
  const { missingScript, missing } = startEntryProblems(files);
  if (missingScript) return new Error(t('system.error_start_script_missing'));
  if (missing.length) return new Error(t('system.error_start_entry_missing', { files: missing.join(', ') }));
  return null;
}

async function createZipBuffer(files) {
  const { ZipArchive } = await import('archiver');
  const { PassThrough } = require('stream');
  return new Promise((resolve, reject) => {
    const chunks = [];
    const stream = new PassThrough();
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);

    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on('error', reject);
    archive.pipe(stream);

    for (const [relPath, content] of Object.entries(files)) {
      archive.append(content, { name: relPath });
    }
    archive.finalize();
  });
}

// Extensions allowed in a system package (Vite React source tree)
const SYSTEM_ALLOWED_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.jsonc',
  '.css', '.scss', '.sass', '.less',
  '.html',
  '.svg', '.ico',
  '.md', '.txt',
  '.sql',
  '.prisma',
  '.env', '.env.example', '.env.template',
  '.yaml', '.yml',
  '.toml',
  '.gitignore',
  '.sqlite', '.sqlite3',
]);

const SYSTEM_BUILD_ALLOWED_EXTS = new Set([
  '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.jsonc',
  '.css',
  '.html',
  '.svg', '.ico',
  '.sql',
  '.yaml', '.yml',
  '.prisma',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif',
  '.woff', '.woff2', '.ttf', '.otf', '.wasm', '.bin',
  '.sqlite', '.sqlite3',
]);

const BINARY_RUNTIME_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.wasm', '.bin', '.sqlite', '.sqlite3']);
const LOCAL_STATE_DIRS = new Set(['uploads', 'logs', '.logs', 'backups', '.backups', '.data', '.runtime']);
const DATABASE_EXTS = new Set(['.sqlite', '.sqlite3']);

// A database in a local-state folder or anywhere under `.aioson/` holds what one
// installation recorded, never what the app ships: out in both modes, even where
// the walk is forced past .gitignore (`.aioson/squads`, the build output).
function isLocalDatabase(relPath, ext) {
  if (!DATABASE_EXTS.has(ext)) return false;
  return relPath.split('/').slice(0, -1).some((part) => {
    const name = part.toLowerCase();
    return name === '.aioson' || LOCAL_STATE_DIRS.has(name);
  });
}

const RUNTIME_SERVER_SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);

// Pastas que existem só pra desenvolver/medir o app — nunca são runtime. Sem
// isto o pacote embarcava relatórios de QA (HTML com screenshots), config de
// assistentes de IA e pastas de teste. Valem nos dois modos.
const DEV_ONLY_DIRS = [
  'reports', 'test-results', 'playwright-report', 'aios-qa-screenshots',
  '.opencode', '.qwen', '.agents', '.gemini', '.cursor', '.windsurf',
];
// Só no --build: um pacote-fonte pode legitimamente carregar testes e config de
// editor/CI (boilerplate); um pacote de runtime nunca.
const BUILD_DEV_ONLY_DIRS = [
  'tests', 'test', 'e2e', 'cypress', '.storybook', 'storybook-static',
  '.github', '.vscode', '.idea', '.husky',
];
const DEV_ONLY_FILES = ['aios-qa-report.json', 'aios-qa-report.md', 'aios-qa.config.json'];

// Dirs/files to skip when collecting sources
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.turbo', '.next',
  '.cache', 'coverage', '.nyc_output', 'out',
  // AIOSON tooling — não faz parte do código-fonte do sistema
  '.aioson', '.claude', '.codex', 'researchs',
  ...DEV_ONLY_DIRS,
]);

const SKIP_DIRS_BUILD = new Set([
  'node_modules', '.git', '.turbo', '.next',
  '.cache', 'coverage', '.nyc_output',
  'src', 'dashboard/src',
  '.aioson', '.claude', '.codex', 'researchs',
  ...DEV_ONLY_DIRS, ...BUILD_DEV_ONLY_DIRS,
]);

const SKIP_FILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lockb',
  // Arquivo de credenciais LLM local (convenção AIOSON) — NUNCA publicar, mesmo
  // que tenha sido commitado por engano. Defense-in-depth: o filtro de
  // .gitignore abaixo também pega, mas isto cobre apps sem .gitignore.
  'aioson-models.json',
  ...DEV_ONLY_FILES,
]);

// `.aioson` é tooling/dev e fica de fora do pacote (SKIP_DIRS), MAS algumas
// coisas dali os squads leem EM RUNTIME — sem elas o app quebra (ex.:
// SQUAD_MANIFEST_INVALID procurando `.aioson/squads/<slug>/squad.manifest.json`).
//
// Modelo: `.aioson/squads` é SEMPRE incluído (obrigatório). O resto é OPT-IN —
// o dev declara só o que o squad realmente precisa num `.aioson/build-options.json`
// (não viaja peso à toa). Cada entrada é um caminho relativo a `.aioson/` e pode
// ser pasta (`docs`), subpasta (`skills/skill-x`) ou arquivo (`docs/guia.md`).
//   { "include": ["docs", "skills/atendimento", "rules/foo.md"] }
const AIOSON_MANDATORY_INCLUDES = ['squads'];

/** Resolve o que incluir do `.aioson` de um app: `squads` (sempre) + o que o
 *  `build-options.json` declarar. Normaliza e descarta entradas inseguras. */
async function readAiosonIncludes(aiosonDir) {
  const includes = new Set(AIOSON_MANDATORY_INCLUDES);
  try {
    const optsPath = path.join(aiosonDir, 'build-options.json');
    if (await exists(optsPath)) {
      const opts = JSON.parse(await fs.readFile(optsPath, 'utf8'));
      const list = Array.isArray(opts.include) ? opts.include : [];
      for (let entry of list) {
        if (typeof entry !== 'string') continue;
        entry = entry.replace(/\\/g, '/').replace(/^\.aioson\//i, '').replace(/^\/+/, '').replace(/\/+$/, '').trim();
        if (!entry || entry.split(/[\\/]/).includes('..')) continue; // anti path-traversal
        includes.add(entry);
      }
    }
  } catch { /* build-options.json inválido → só os obrigatórios */ }
  return [...includes];
}

// No modo --build, estas pastas são a SAÍDA do build (compilado/minificado) e
// DEVEM viajar no pacote — mesmo estando no .gitignore (build output costuma ser
// gitignored). Sem isso, o filtro de .gitignore mataria o `dist/` e o app
// instalado não teria o que rodar.
const BUILD_OUTPUT_DIRS = new Set(['dist', 'build', 'out', '.next']);

// Saída de build fora dos nomes padrão (ex.: `vite build --ssr --outDir
// dist-server`) é declarada no system.json: `"build_output_dirs": ["dist-server"]`.
// Sem a declaração, a pasta gitignored era descartada e o app instalado subia
// sem backend. Caminhos relativos à raiz do app; entradas inseguras são ignoradas.
function readBuildOutputDirs(manifest) {
  const list = Array.isArray(manifest && manifest.build_output_dirs) ? manifest.build_output_dirs : [];
  const dirs = new Set();
  for (let entry of list) {
    if (typeof entry !== 'string') continue;
    entry = entry.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').trim();
    if (!entry || entry.startsWith('/') || /^[a-z]:/i.test(entry) || entry.split('/').includes('..')) continue;
    dirs.add(entry);
  }
  return dirs;
}

// `//# sourceMappingURL=` aponta pro `.map` (que não viaja) e denuncia o nome do
// fonte original. Sai de todo JS/CSS do --build, inclusive bundles já minificados.
function stripSourceMapComments(code) {
  return code
    .replace(/^[ \t]*\/\/[#@][ \t]*sourceMappingURL=.*$/gm, '')
    .replace(/\/\*[#@][ \t]*sourceMappingURL=[^*]*\*\//g, '');
}

// O Play roda `npm start` quando o pacote não tem `src/` (app buildado). Um
// pacote --build sem `start`, ou com `start` apontando pra arquivo que não
// viajou, instala e não sobe. Só confere arquivos citados diretamente depois de
// `node`/`tsx`; scripts que resolvem o entry por conta própria não são seguidos.
function startEntryProblems(files) {
  let pkg;
  try {
    pkg = JSON.parse(files['package.json'] || '{}');
  } catch {
    return { missingScript: false, missing: [] };
  }
  const start = pkg && pkg.scripts && pkg.scripts.start;
  if (typeof start !== 'string' || !start.trim()) return { missingScript: true, missing: [] };
  const missing = [];
  const entryRe = /(?:^|[\s;&|])(?:node|tsx)(?:\s+-{1,2}[^\s]+)*\s+([^\s;&|'"]+\.[cm]?[jt]s)\b/g;
  for (const match of start.matchAll(entryRe)) {
    const entry = match[1].replace(/\\/g, '/').replace(/^\.\//, '');
    if (!files[entry]) missing.push(entry);
  }
  return { missingScript: false, missing };
}

// Testes / mocks NUNCA vão no pacote — são peso morto em runtime (e ainda
// inflavam o pacote ao serem ofuscados). O check é INCONDICIONAL: pega também os
// testes COMPILADOS dentro do `dist/` (que viajam mesmo com `src/` excluído).
const TEST_DIRS = new Set(['__tests__', '__mocks__', '__snapshots__']);
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/i;

// Config de runtime que PRECISA viajar mesmo no --build (mesmo sendo .ts, que
// normalmente é excluído): o `vite preview` lê o `vite.config.*` para porta e
// proxy do /api; o `prisma migrate deploy` e o `drizzle-kit migrate` leem a deles
// no computador de quem instala. A config também passa pela proteção antes de viajar.
const RUNTIME_CONFIG_RE = /^(?:vite|prisma|drizzle)\.config\.[cm]?[jt]s$/i;

// Written by Prisma beside the migrations, which `prisma migrate deploy` reads together.
const MIGRATION_LOCK_FILE = 'migration_lock.toml';

// An env file holds the addresses and passwords of who develops: it never travels, with or
// without a .gitignore, not even from a folder that travels whole. The models people copy do.
const ENV_FILE_RE = /^\.env(?:\.(?!(?:example|template|sample)$).+)?$/i;

// Dentro das pastas de runtime do `.aioson`, os arquivos são majoritariamente
// markdown (definições de agentes/skills, docs) além de json/yaml — então
// ampliamos as extensões permitidas pra esse subconjunto, senão os `.md` seriam
// filtrados e o squad subiria sem os agentes.
const AIOSON_RUNTIME_EXTS = new Set(['.md', '.mdx', '.txt']);

// One limit for the whole Store chain (CLI, Play and aioson.com agree on it): 30 MiB per file, 30 MiB
// expanded and 30 MiB of ZIP. An app that carries data or material (a SQLite knowledge base, a course
// with screenshots) is as legitimate as one that carries only source; the limit grows as apps do.
const MAX_FILE_BYTES = 30 * 1024 * 1024;        // per file (source or data)
const MAX_FILE_BYTES_BUILD = 30 * 1024 * 1024;  // per file (compiled output or data)
const MAX_PACKAGE_BYTES = 30 * 1024 * 1024;     // total, expanded
const MAX_ZIP_BYTES = 30 * 1024 * 1024;         // the ZIP sent to the store

/**
 * Collect all eligible source files under `dir`.
 * Returns { relativePath: content } — only text files with allowed extensions.
 */
async function collectSystemFiles(dir, { buildMode = false, outputDirs = new Set(), protection = { level: 'standard', obfuscator: null } } = {}) {
  const c = await createCollector(dir, { buildMode, outputDirs, protection });
  await walk(c, dir, '');
  if (buildMode) await addLocalDependencies(c);
  if (buildMode) await addRootLockfile(c);
  return { files: c.files, totalBytes: c.totalBytes, errors: c.errors, rawSource: c.rawSource, protectedTs: c.protectedTs, protectedJs: c.protectedJs, unprotectedJs: c.unprotectedJs, excluded: c.excluded };
}

// The state of one collection, shared by the walk and by every file it adds.
async function createCollector(dir, { buildMode, outputDirs, protection }) {
  const excluded = [];
  return {
    dir,
    buildMode,
    outputDirs,
    protection,
    realRoot: await fs.realpath(dir),
    ig: await readGitignore(dir),
    skipDirs: buildMode ? SKIP_DIRS_BUILD : SKIP_DIRS,
    allowedExts: buildMode ? SYSTEM_BUILD_ALLOWED_EXTS : SYSTEM_ALLOWED_EXTS,
    files: {},
    excluded,
    exclude: (file, reason) => excluded.push({ path: file, reason }),
    errors: [],
    totalBytes: 0,
    runtimeBytes: 0,
    limitHit: false,
    rawSource: [],     // TS de runtime que NÃO deu pra proteger (viajaria legível)
    protectedTs: 0,    // TS de runtime protegido (tipos removidos + mangling)
    protectedJs: 0,    // JS minificado/ofuscado pelo nível de proteção
    unprotectedJs: []  // JS que a proteção não conseguiu processar (viaja como veio do build)
  };
}

// Respeita o .gitignore do app: arquivos/pastas locais ou gerados em runtime
// NÃO devem viajar no pacote. Sem isso vazavam coisas como `aioson-models.json`
// (chave LLM do dev!), `.env` e `atendimento-config.json` (config por-instalação
// que gateia o onboarding). NÃO se aplica às pastas de runtime do `.aioson`
// (forceInclude) — essas viajam por design, mesmo que gitignored.
async function readGitignore(dir) {
  const ig = ignore();
  try {
    const gitignorePath = path.join(dir, '.gitignore');
    if (await exists(gitignorePath)) {
      ig.add(await fs.readFile(gitignorePath, 'utf8'));
    }
  } catch { /* sem .gitignore → não filtra por ignore */ }
  return ig;
}

// Processa UM arquivo (checa skip/ignore/extensão/tamanho, lê, ofusca se build,
// grava). Usado pelo walk e pelos includes pontuais do `.aioson` (que podem ser
// arquivo único). `forceInclude` bypassa ignore/extensão (pastas runtime),
// mas nunca a lista de arquivos sensíveis excluídos por nome.
// `asIs`: a local dependency archive (vendor/*.tgz) — any extension, kept as bytes, never transformed.
async function addFile(c, fullPath, relPath, forceInclude, entryName, asIs = false) {
  if (c.limitHit) return;
  const skipped = fileSkipReason(c, relPath, forceInclude, entryName, asIs);
  if (skipped) { c.exclude(relPath, skipped); return; }
  const kind = fileKind(c, relPath, forceInclude, entryName, asIs);
  if (isLocalDatabase(relPath, kind.ext)) { c.exclude(relPath, 'local installation database'); return; }
  if (!kind.allowed && kind.ext !== '') { c.exclude(relPath, 'not a supported runtime file'); return; }
  try {
    await readIntoPackage(c, fullPath, relPath, kind, asIs);
  } catch (error) {
    if (c.buildMode) c.errors.push(`Unable to package "${relPath}": ${error.message}`);
  }
}

// What leaves a file out by its name alone, or null.
function fileSkipReason(c, relPath, forceInclude, entryName, asIs) {
  // The root package-lock.json comes back through addRootLockfile, as is.
  const rootLock = asIs && relPath === 'package-lock.json';
  if ((SKIP_FILES.has(entryName.toLowerCase()) && !rootLock) || ENV_FILE_RE.test(entryName)) return 'development or credential file';
  if (!forceInclude && c.ig.ignores(relPath)) return 'gitignore';
  // Declarações de tipo não rodam — e descrevem a API do backend. Fora no --build.
  if (c.buildMode && /\.d\.[cm]?ts$/i.test(entryName)) return 'type declaration';
  return null;
}

// The extension, whether the file is runtime TypeScript, and whether its extension may travel.
function fileKind(c, relPath, forceInclude, entryName, asIs) {
  const ext = entryName.includes('.')
    ? `.${entryName.split('.').pop().toLowerCase()}`
    : '';
  const isRuntimeServerSource =
    c.buildMode &&
    relPath.startsWith('server/') &&
    RUNTIME_SERVER_SOURCE_EXTS.has(ext);
  const isRuntimeConfig = c.buildMode && RUNTIME_CONFIG_RE.test(entryName);
  const isRuntimeTypeScript = isRuntimeServerSource ||
    (isRuntimeConfig && RUNTIME_SERVER_SOURCE_EXTS.has(ext));
  const allowed =
    asIs ||
    c.allowedExts.has(ext) ||
    isRuntimeServerSource ||
    (forceInclude && AIOSON_RUNTIME_EXTS.has(ext)) ||
    entryName === MIGRATION_LOCK_FILE ||
    isRuntimeConfig; // vite.config.* e as configs de migration viajam mesmo no --build
  return { ext, isRuntimeTypeScript, allowed };
}

async function readIntoPackage(c, fullPath, relPath, kind, asIs) {
  if (!isInside(c.realRoot, await fs.realpath(fullPath))) {
    c.errors.push(`File is outside the app through a link: "${relPath}"`);
    c.exclude(relPath, 'outside app');
    return;
  }
  const stat = await fs.stat(fullPath);
  if (!withinReadLimits(c, relPath, stat.size)) return;
  // Bytes, in both modes: decoding a binary file as UTF-8 text would corrupt it.
  const binary = asIs || BINARY_RUNTIME_EXTS.has(kind.ext);
  const content = await fs.readFile(fullPath, binary ? undefined : 'utf8');
  if (binary) addBytes(c, relPath, content);
  else await addText(c, relPath, content, kind);
}

// The per-file limit and the package limit on what is read; past the package limit the walk stops.
function withinReadLimits(c, relPath, size) {
  const maxBytes = c.buildMode ? MAX_FILE_BYTES_BUILD : MAX_FILE_BYTES;
  if (size > maxBytes) {
    c.errors.push(`File too large (skipped): "${relPath}" (${(size / 1024).toFixed(0)} KB)`);
    c.exclude(relPath, 'file size limit');
    return false;
  }
  c.totalBytes += size;
  if (c.totalBytes > MAX_PACKAGE_BYTES) {
    c.errors.push(`Package exceeds ${MAX_PACKAGE_BYTES / 1024 / 1024} MB limit — stop collecting.`);
    c.limitHit = true;
    return false;
  }
  return true;
}

function addBytes(c, relPath, content) {
  if (c.runtimeBytes + content.length > MAX_PACKAGE_BYTES) {
    c.errors.push(`Protected output exceeds the runtime size limit: "${relPath}"`);
    c.exclude(relPath, 'protected output size limit');
    return;
  }
  c.runtimeBytes += content.length;
  c.files[relPath] = content;
}

const JS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs']);

async function addText(c, relPath, content, kind) {
  if (c.buildMode && excludeRecognizedSecret(c, relPath, content)) return;
  let output = await protectText(c, relPath, content, kind);
  if (c.buildMode && (JS_EXTS.has(kind.ext) || kind.ext === '.css')) {
    output = stripSourceMapComments(output);
  }
  if (c.buildMode && !withinRuntimeLimit(c, relPath, output)) return;
  c.files[relPath] = output;
}

function excludeRecognizedSecret(c, relPath, content) {
  const detected = collectStagedSecretFindings(relPath, content).findings
    .filter((finding) => finding.severity === 'error');
  if (!detected.length) return false;
  const ids = [...new Set(detected.map((finding) => finding.id))].join(', ');
  c.errors.push(`Recognized secret in "${relPath}" (${ids}); file excluded.`);
  c.exclude(relPath, 'recognized secret');
  return true;
}

// The text as it travels: runtime TypeScript and --build JavaScript go through the protection.
async function protectText(c, relPath, content, kind) {
  if (kind.isRuntimeTypeScript) {
    // Mesmo caminho `.ts`, sem tipos/comentários e com locais renomeados.
    const protectedCode = await protectRuntimeTypeScript(content, c.protection);
    if (protectedCode == null) {
      c.rawSource.push(relPath);
      return content;
    }
    c.protectedTs += 1;
    return protectedCode;
  }
  if (!c.buildMode || !JS_EXTS.has(kind.ext)) return content;
  const result = await protectJs(content, c.protection);
  if (result.protected) c.protectedJs += 1;
  if (result.failed) c.unprotectedJs.push(relPath);
  return result.code;
}

function withinRuntimeLimit(c, relPath, content) {
  const runtimeSize = Buffer.byteLength(content);
  if (runtimeSize > MAX_FILE_BYTES_BUILD || c.runtimeBytes + runtimeSize > MAX_PACKAGE_BYTES) {
    c.errors.push(`Protected output exceeds the runtime size limit: "${relPath}"`);
    c.exclude(relPath, 'protected output size limit');
    return false;
  }
  c.runtimeBytes += runtimeSize;
  return true;
}

async function walk(c, current, rel, forceInclude = false) {
  if (c.limitHit) return;
  if (rel && !isInside(c.realRoot, await fs.realpath(current))) {
    c.errors.push(`Directory is outside the app through a link: "${rel}"`);
    c.exclude(rel, 'outside app');
    return;
  }
  for (const entry of await fs.readdir(current, { withFileTypes: true })) {
    const where = { rel, forceInclude, relPath: rel ? `${rel}/${entry.name}` : entry.name };
    await walkEntry(c, entry, path.join(current, entry.name), where);
  }
}

async function walkEntry(c, entry, fullPath, where) {
  if (await entryExcluded(c, entry, fullPath, where)) return;
  if (entry.isDirectory()) await walkDirectory(c, entry, fullPath, where);
  // Arquivo — processado pelo addFile (skip/ignore/ext/tamanho/ofuscação).
  else await addFile(c, fullPath, where.relPath, where.forceInclude, entry.name);
}

const LINK_REASON = 'symbolic link or junction';

// True when the entry stays out of the package (and is recorded as excluded).
async function entryExcluded(c, entry, fullPath, { rel, forceInclude, relPath }) {
  // The author's root working folders (docs/deck, plans) never travel, in code mode or build
  // mode (RULE-deck-work-breadth-05): each file is reported as excluded.
  const working = forceInclude ? null : workingFolderReason(relPath);
  if (working) {
    await excludeWorkingEntry(c, entry, fullPath, relPath, working);
    return true;
  }
  // A squad's folder travels whole, past .gitignore, but for what running it here left in it.
  // An author who needs one of those paths in the app names it in build-options.json.
  const reason = (isSquadProjectState(relPath) ? 'squad state of this project' : null)
    || (c.buildMode ? buildOnlyExclusion(entry, rel) : null) || testExclusion(entry);
  if (!reason) return false;
  if (reason === LINK_REASON) c.errors.push(`Symbolic link or junction cannot be packaged: "${relPath}"`);
  c.exclude(relPath, reason);
  return true;
}

// A gitignored working folder is left out whole, as any gitignored folder is: one report
// line, never a walk of what may be thousands of files.
async function excludeWorkingEntry(c, entry, fullPath, relPath, reason) {
  if (isGitignored(c.ig, relPath, entry.isDirectory())) c.exclude(relPath, 'gitignore');
  else await excludeWorkingFolder(entry, fullPath, relPath, reason, c.exclude);
}

// `ignore` matches a `dir/` rule only on a path that ends in a slash.
function isGitignored(ig, relPath, isDirectory) {
  return ig.ignores(relPath) || (isDirectory && ig.ignores(`${relPath}/`));
}

function buildOnlyExclusion(entry, rel) {
  // The input snapshot links this cache for build tools, never for delivery:
  // the root's, and a nested project's (web/node_modules) as a link.
  if (entry.name === 'node_modules' && (!rel || entry.isSymbolicLink())) return 'build dependency cache';
  if (entry.isSymbolicLink()) return LINK_REASON;
  if (entry.isDirectory() && LOCAL_STATE_DIRS.has(entry.name)) return 'local installation state';
  return null;
}

// Testes/mocks fora do pacote — incondicional (pega até dentro do dist).
function testExclusion(entry) {
  if (entry.isDirectory() && TEST_DIRS.has(entry.name)) return 'tests';
  if (!entry.isDirectory() && TEST_FILE_RE.test(entry.name)) return 'tests';
  return null;
}

async function walkDirectory(c, entry, fullPath, { rel, forceInclude, relPath }) {
  // `.aioson`: normalmente fica fora, mas descemos só nas subpastas de
  // runtime (squads/docs/skills/rules/genomes/agents) pra o app não
  // quebrar. As subpastas entram em modo forceInclude (mantém estrutura
  // e arquivos originais). Vale pra qualquer nível onde apareça `.aioson`.
  if (entry.name === '.aioson' && !forceInclude) {
    await walkAiosonIncludes(c, fullPath, relPath);
    return;
  }
  // Saída do build (--build): viaja mesmo gitignored. forceInclude bypassa
  // o filtro de .gitignore; o filtro de extensão + minify continuam (sourcemaps
  // `.map` ficam de fora por não estarem nas extensões permitidas → não vaza fonte).
  if (c.buildMode && !forceInclude && (BUILD_OUTPUT_DIRS.has(entry.name) || c.outputDirs.has(relPath))) {
    await walk(c, fullPath, relPath, true);
    return;
  }
  const skipped = forceInclude ? null : directorySkipReason(c, entry.name, relPath, rel);
  if (skipped) c.exclude(relPath, skipped);
  else await walk(c, fullPath, relPath, forceInclude);
}

function directorySkipReason(c, name, relPath, rel) {
  if (c.skipDirs.has(name)) return 'development directory';
  if (rel && c.skipDirs.has(`${rel}/${name}`)) return 'development directory';
  if (c.ig.ignores(relPath)) return 'gitignore';
  return null;
}

// `squads` (sempre) + o que o build-options.json declarar. Cada include
// pode ser pasta/subpasta (→ walk) ou arquivo único (→ addFile).
async function walkAiosonIncludes(c, aiosonPath, relPath) {
  const includes = await readAiosonIncludes(aiosonPath);
  for (const inc of includes) {
    const incPath = path.join(aiosonPath, inc);
    if (!(await exists(incPath))) continue;
    const st = await fs.stat(incPath);
    if (st.isDirectory()) {
      await walk(c, incPath, `${relPath}/${inc}`, true);
    } else {
      await addFile(c, incPath, `${relPath}/${inc}`, true, path.basename(inc));
    }
  }
}

// A path the walk left out comes back: its exclusion lines go.
function dropExclusions(excluded, matches) {
  for (let index = excluded.length - 1; index >= 0; index--) {
    if (matches(excluded[index])) excluded.splice(index, 1);
  }
}

// A `file:` dependency of the app's package.json (vendor/*.tgz) is what npm
// installs on the consumer's machine, so it travels with the package, byte for
// byte. One that points outside the app (or `link:`/`portal:`) can never
// install anywhere else: it stops the package instead of shipping it broken.
async function addLocalDependencies(c) {
  let pkg;
  try { pkg = JSON.parse(await fs.readFile(path.join(c.dir, 'package.json'), 'utf8')); } catch { return; }
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const [name, spec] of Object.entries(pkg?.[field] ?? {})) await addLocalDependency(c, name, spec);
  }
}

async function addLocalDependency(c, name, spec) {
  const match = typeof spec === 'string' ? /^(file|link|portal):(.+)$/.exec(spec.trim()) : null;
  if (!match) return;
  const target = path.resolve(c.dir, match[2]);
  const relPath = path.relative(c.dir, target).split(path.sep).join('/');
  if (match[1] !== 'file' || !relPath || relPath.startsWith('../') || relPath === '..' || path.isAbsolute(relPath)) {
    c.errors.push(`Dependency "${name}" points outside the app (${spec}); it cannot be installed on another machine.`);
    c.exclude('package.json', `dependency outside app: ${name}`);
    return;
  }
  if (c.files[relPath] !== undefined) return;
  const stat = await fs.stat(target).catch(() => null);
  if (!stat) {
    c.errors.push(`Dependency "${name}" is missing: "${relPath}"`);
    c.exclude(relPath, 'dependency missing');
    return;
  }
  dropExclusions(c.excluded, (item) => item.path === relPath || item.path.startsWith(`${relPath}/`));
  if (stat.isDirectory()) await walk(c, target, relPath, true);
  else await addFile(c, target, relPath, true, path.basename(relPath), true);
}

// The app's own package-lock.json is what makes every install (and every
// update) get the same dependency versions: the Play runs `npm ci` when it is
// there. Lockfiles of nested projects stay out (they are build-time only). A
// lock that no longer matches package.json would fail `npm ci` on the
// consumer's machine, so it stops the package here instead.
async function addRootLockfile(c) {
  const lockPath = path.join(c.dir, 'package-lock.json');
  let lock;
  let pkg;
  try { lock = JSON.parse(await fs.readFile(lockPath, 'utf8')); } catch { return; }
  try { pkg = JSON.parse(await fs.readFile(path.join(c.dir, 'package.json'), 'utf8')); } catch { return; }
  const root = lock?.packages?.[''];
  if (root && !lockMatchesPackage(root, pkg)) {
    c.errors.push('package-lock.json does not match package.json; run "npm install" in the app folder and package again.');
    c.exclude('package-lock.json', 'dependency lockfile out of date');
    return;
  }
  dropExclusions(c.excluded, (item) => item.path === 'package-lock.json');
  await addFile(c, lockPath, 'package-lock.json', true, 'package-lock.json', true);
}

function lockMatchesPackage(root, pkg) {
  return ['dependencies', 'optionalDependencies'].every((field) => {
    const declared = pkg?.[field] ?? {};
    const locked = root[field] ?? {};
    const names = new Set([...Object.keys(declared), ...Object.keys(locked)]);
    return [...names].every((name) => declared[name] === locked[name]);
  });
}

/** Collects the package files, then logs each problem found and how much was found. */
async function collectLogged(dir, collectOptions, logger, t) {
  const collected = await collectSystemFiles(dir, collectOptions);
  for (const e of collected.errors) logger.log(`  [WARN] ${e}`);
  const fileCount = Object.keys(collected.files).length;
  logger.log(t('system.package_files_found', { count: fileCount, kb: (collected.totalBytes / 1024).toFixed(1) }));
  return { ...collected, fileCount };
}

async function prepareRuntimeFiles({ dir, manifest, options, logger, t, buildMode = true }) {
  // Nível e ofuscador resolvidos antes do build: `max` sem ofuscador falha cedo.
  const protection = { level: 'standard', obfuscator: null };
  if (buildMode) {
    protection.level = resolveProtectionLevel(options, manifest, t);
    if (protection.level === 'max') protection.obfuscator = loadAppObfuscator(dir, t);
    runAppBuild(dir, manifest, options, logger);
  } else {
    logger.log(t('system.package_collecting_files'));
  }

  const outputDirs = readBuildOutputDirs(manifest);
  const { files, totalBytes, errors, rawSource, protectedTs, protectedJs, unprotectedJs, excluded, fileCount } =
    await collectLogged(dir, { buildMode, outputDirs, protection }, logger, t);
  const { rawError, unprotectedError, collectionError } = buildMode
    ? protectionProblems({ errors, rawSource, protectedTs, protectedJs, unprotectedJs }, protection, options, logger, t)
    : { rawError: null, unprotectedError: null, collectionError: null };

  // Basic integrity checks
  if (!files['system.json']) {
    throw new Error(t('system.error_no_manifest', { path: path.join(dir, 'system.json') }));
  }
  if (!files['package.json']) {
    throw new Error(t('system.error_missing_package_json'));
  }
  // Pacote --build sem entrada básica de start também derruba o publish.
  const startError = buildMode ? startEntryError(files, t) : null;

  return { files, totalBytes, errors, rawSource, protectedTs, protectedJs, unprotectedJs, protection, fileCount, rawError, startError, unprotectedError, collectionError, excluded };
}

// Only these variables reach an isolated build: what a toolchain needs to run, never a secret of the session.
const BUILD_ENV_KEYS = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'LANG', 'LC_ALL', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']);

function runAppBuild(dir, manifest, options, logger) {
  const buildCmd = manifest.build_command || 'npm run build';
  logger.log(`Building: ${buildCmd}`);
  const { execSync } = require('child_process');
  try {
    const env = options['isolated-build'] ? Object.fromEntries(Object.entries(process.env).filter(([key]) => BUILD_ENV_KEYS.has(key.toUpperCase()))) : process.env;
    const buildOutput = execSync(buildCmd, { cwd: dir, env, stdio: options.json ? ['ignore', 'pipe', 'pipe'] : 'inherit', timeout: 300_000 });
    if (buildOutput) logger.log(buildOutput.toString());
  } catch (e) {
    throw new Error(`Build failed: ${e.message}`, { cause: e });
  }
  logger.log('Build complete. Collecting compiled output (source excluded)...');
}

// What the --build protection reports, and the errors that stop a publish.
function protectionProblems({ errors, rawSource, protectedTs, protectedJs, unprotectedJs }, protection, options, logger, t) {
  if (protectedTs > 0) {
    logger.log(t('system.publish_protected_ts', { count: protectedTs }));
  }
  logger.log(t('system.publish_protection', { level: protection.level, count: protectedJs }));
  // Fonte de runtime legível no pacote derruba o publish.
  const rawError = rawSourceError(rawSource, options, t);
  // Qualquer código JS que não passou pela proteção derruba o publish.
  const unprotectedError = unprotectedJsError(unprotectedJs, options, t);
  const collectionError = errors.length ? new Error(errors.join('; ')) : null;
  if (unprotectedJs.length > 0 && !unprotectedError) {
    logger.log(`  [WARN] ${t('system.warn_unprotected_js', { count: unprotectedJs.length, files: unprotectedJs.join(', ') })}`);
  }
  return { rawError, unprotectedError, collectionError };
}

/** The same protected pipeline as publish, without any login or network. */
function runtimePackageCapabilities() {
  return {
    ok: true, protocolVersion: 1,
    capabilities: { protectedRuntime: true, binaryAssets: true, sha256: true, inventory: true, runtimeVersion: true, manifestCompatibility: true, sourceSnapshot: true, fingerprint: true, typeScript: Boolean(getTypeStripper()) },
    limits: { fileBytes: MAX_FILE_BYTES_BUILD, totalBytes: MAX_PACKAGE_BYTES, zipBytes: MAX_ZIP_BYTES },
    node: process.versions.node
  };
}

async function createRuntimeArtifact({ dir, manifest, options, logger, t }) {
  const inputs = require('./system-runtime-inputs');
  const settings = { outputDirs: readBuildOutputDirs(manifest), aiosonIncludes: await readAiosonIncludes(path.join(dir, '.aioson')) };
  const snapshot = await inputs.captureInputs(dir, settings);
  try {
    return await createSnapshotArtifact({ dir: snapshot.directory, sourceDir: dir, sourceFingerprint: snapshot.sourceFingerprint, inputExclusions: snapshot.excluded, manifest, options, logger, t });
  } finally { await snapshot.dispose(); }
}

const RUNTIME_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

async function createSnapshotArtifact({ dir, sourceDir, sourceFingerprint, inputExclusions, manifest, options, logger, t }) {
  assertInstallSlug(manifest.slug, t);
  const prepared = await prepareRuntimeFiles({ dir, manifest, options: { ...options, 'allow-raw-source': false, 'isolated-build': true }, logger, t });
  throwFirstRuntimeIssue(prepared);
  const appManifest = readAppManifest(prepared.files, manifest);
  stampRuntimeVersion(prepared.files, appManifest, String(options['runtime-version'] ?? manifest.version));
  const inventory = runtimeInventory(prepared.files);
  const summary = {
    ok: true, protocolVersion: 1, manifest: appManifest, inventory, excluded: [...prepared.excluded, ...inputExclusions],
    fileCount: inventory.length, totalBytes: inventory.reduce((total, item) => total + item.bytes, 0),
    protectedJs: prepared.protectedJs, protectedTs: prepared.protectedTs,
    runtime: { entrypoint: JSON.parse(prepared.files['package.json']).scripts.start, node: process.versions.node, protection: prepared.protection.level },
    sourceFingerprint
  };
  if (await runtimeSourceFingerprint(sourceDir) !== sourceFingerprint) throw require('./system-runtime-inputs').inputsChanged();
  const databaseTrial = await proveDatabase({ dir: sourceDir, files: prepared.files, options, logger, t });
  if (databaseTrial) summary.databaseTrial = databaseTrial;
  if (options['dry-run']) return { ...summary, dryRun: true };
  const zip = await createZipBuffer(prepared.files);
  if (zip.length > MAX_ZIP_BYTES) throw new Error(`Runtime ZIP exceeds the ${MAX_ZIP_BYTES / 1024 / 1024} MiB package limit.`);
  const sha256 = createHash('sha256').update(zip).digest('hex');
  const destination = await writeRuntimeArtifact(zip, sha256, { sourceDir, slug: manifest.slug, output: options.output });
  return { ...summary, path: destination, sha256, zipBytes: zip.length };
}

/**
 * An app that uses MySQL, MariaDB or PostgreSQL proves, before anything is sent, that the package
 * prepares its own database. `null` for an app without one; a dry run checks and tries nothing.
 * `--for=server` is the package the Play sends to a server of the person, who gives it a database.
 */
async function proveDatabase({ dir, files, options, logger, t }) {
  if (options.for === 'server') return null;
  try {
    const declaration = checkDatabase({ dir, files, t });
    if (!declaration) return null;
    const trial = options['dry-run']
      ? { status: 'skipped', reason: 'dry_run', message: t('system_database.skipped_dry_run') }
      : await require('./store/database-trial').tryDatabase({ files, declaration, logger, t });
    if (trial.status === 'skipped') logger.log(`  [WARN] ${trial.message}`);
    return trial;
  } catch (error) {
    // With --json the host reads the code; the reason and the output of the step stay readable.
    if (options.json && error instanceof DatabaseRefusal) process.stderr.write(`${error.message}\n`);
    throw error;
  }
}

// The first problem of the prepared runtime, with a diagnostic that names only safe relative paths.
function throwFirstRuntimeIssue(prepared) {
  for (const [issue, code, files] of [
    [prepared.rawError, 'runtime_protection_failed', prepared.rawSource],
    [prepared.unprotectedError, 'runtime_protection_failed', prepared.unprotectedJs],
    [prepared.collectionError, 'runtime_collection_failed', prepared.excluded.filter((item) => /limit|secret|dependency/.test(item.reason)).map((item) => item.path)],
    [prepared.startError, 'runtime_entry_missing', startEntryProblems(prepared.files).missing],
  ]) {
    if (issue) {
      issue.runtimeDiagnostic = { code, files: files.slice(0, 8).filter((file) => typeof file === 'string' && file.length <= 240 && !/[\r\n\0:]/.test(file) && !path.isAbsolute(file) && !file.split(/[\\/]/).includes('..')) };
      throw issue;
    }
  }
}

function readAppManifest(files, manifest) {
  let appManifest;
  try { appManifest = JSON.parse(files['manifest.json']); } catch {
    throw new Error('A publishable runtime needs manifest.json with its identity and compatibility contract.');
  }
  if (!matchesRuntimeContract(appManifest, manifest)) {
    throw new Error('manifest.json must match system.json identity/version and declare the supported Play/runtime compatibility contract.');
  }
  return appManifest;
}

function matchesRuntimeContract(appManifest, manifest) {
  // JSON.parse also accepts null, numbers and text; only an object can carry the contract.
  if (appManifest === null || typeof appManifest !== 'object') return false;
  const compatibility = appManifest.compatibility;
  if (appManifest.slug !== manifest.slug || appManifest.version !== manifest.version || !appManifest.name || !compatibility) return false;
  return RUNTIME_SEMVER.test(compatibility.min_play_version) && RUNTIME_SEMVER.test(compatibility.min_runtime_version)
    && typeof compatibility.max_runtime_version === 'string' && Boolean(compatibility.max_runtime_version.trim())
    && compatibility.sidecar_contract === 'ndjson-v1' && Number.isInteger(compatibility.schema_version)
    && compatibility.schema_version >= 1 && typeof compatibility.requires_migration === 'boolean';
}

// The runtime version chosen for this upload, written into the three manifests that carry one.
function stampRuntimeVersion(files, appManifest, selectedVersion) {
  if (!RUNTIME_SEMVER.test(selectedVersion)) throw new Error('The runtime version must use SemVer.');
  appManifest.version = selectedVersion;
  for (const file of ['manifest.json', 'system.json', 'package.json']) {
    const value = JSON.parse(files[file]);
    value.version = selectedVersion;
    files[file] = JSON.stringify(value, null, 2);
  }
}

function runtimeInventory(files) {
  const inventory = Object.entries(files).map(([file, content]) => ({
    path: file, bytes: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex')
  })).sort((a, b) => a.path.localeCompare(b.path));
  if (inventory.some((file) => file.bytes > MAX_FILE_BYTES_BUILD) || inventory.reduce((total, file) => total + file.bytes, 0) > MAX_PACKAGE_BYTES) throw new Error('The reviewed runtime exceeds the expanded package limits.');
  return inventory;
}

async function writeRuntimeArtifact(zip, sha256, { sourceDir, slug, output }) {
  const destination = output
    ? path.resolve(sourceDir, String(output))
    : path.join(sourceDir, '.aioson', 'system-packages', slug, `${sha256}.zip`);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  try {
    await fs.writeFile(destination, zip, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const previous = await fs.readFile(destination);
    if (createHash('sha256').update(previous).digest('hex') !== sha256) throw new Error('Output already contains a different artifact; choose an unused staging path.', { cause: error });
  }
  return destination;
}

async function runtimeSourceFingerprint(dir) {
  const manifest = JSON.parse(await fs.readFile(path.join(dir, 'system.json'), 'utf8'));
  return require('./system-runtime-inputs').sourceFingerprint(dir, { outputDirs: readBuildOutputDirs(manifest), aiosonIncludes: await readAiosonIncludes(path.join(dir, '.aioson')) });
}

module.exports = {
  obfuscateJs,
  resolveProtectionLevel,
  loadAppObfuscator,
  unprotectedJsError,
  MAX_OBFUSCATION_OPTIONS,
  MAX_FILE_BYTES,
  MAX_FILE_BYTES_BUILD,
  MAX_PACKAGE_BYTES,
  MAX_ZIP_BYTES,
  protectRuntimeTypeScript,
  rawSourceError,
  readBuildOutputDirs,
  stripSourceMapComments,
  startEntryProblems,
  createZipBuffer,
  collectSystemFiles,
  collectLogged,
  prepareRuntimeFiles,
  proveDatabase,
  createRuntimeArtifact,
  runtimePackageCapabilities,
  runtimeSourceFingerprint
};
