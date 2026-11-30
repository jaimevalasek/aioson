'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const Database = require('better-sqlite3');
const { canonicalAgentId } = require('./agents');
const { parseFrontmatterList } = require('./lib/frontmatter');
const {
  parseFrontmatter,
  parseAgentList,
  appliesToAgent,
  readFileSafe,
  readProjectPulse,
  readDevState
} = require('./preflight-engine');
const { openRuntimeDb } = require('./runtime-store');
const { resolveActiveFeature } = require('./commands/feature-current');
const { searchAnyProjectLearnings } = require('./learning-loop-fts5');
const { classifyDesignDocSeed } = require('./lib/design-doc-seed');

const VALID_MODES = new Set(['planning', 'executing']);
const SEMANTIC_MAX_TERMS = 24;
const SEMANTIC_RESULT_LIMIT = 80;
const MEMORY_RESULT_LIMIT = 5;

const SHORT_SEMANTIC_TERMS = new Set(['api', 'sql', 'orm', 'php', 'mvc', 'dto', 'ui', 'ux']);
const KNOWN_FRAMEWORK_TERMS = new Set([
  'adonis', 'angular', 'astro', 'django', 'express', 'fastapi', 'flask', 'hono',
  'laravel', 'next', 'node', 'nuxt', 'phoenix', 'rails', 'react', 'remix',
  'svelte', 'symfony', 'vue'
]);

const SEMANTIC_STOP_WORDS = new Set([
  'a', 'an', 'and', 'as', 'by', 'com', 'como', 'da', 'das', 'de', 'do', 'dos',
  'e', 'em', 'for', 'from', 'in', 'into', 'no', 'nos', 'o', 'os', 'of', 'on',
  'ou', 'para', 'por', 'que', 'the', 'to', 'um', 'uma', 'with',
  // Demonstratives, relatives and auxiliaries appear in every doc body; as
  // semantic terms they count toward the docs minimum on any task ("that"
  // matched 31 times in one effects doc on a payments-webhook task).
  'that', 'this', 'these', 'those', 'which', 'when', 'where', 'while', 'then',
  'than', 'them', 'they', 'their', 'there', 'also', 'only', 'just', 'over',
  'about', 'other', 'some', 'been', 'have', 'does', 'will', 'should', 'would',
  'could', 'esse', 'essa', 'este', 'esta', 'isso', 'isto', 'aquele', 'aquela',
  // The plurals too: "estes endpoints e essas validações" selected an
  // unrelated animation doc at 55 through four demonstratives.
  'esses', 'essas', 'estes', 'estas', 'aqueles', 'aquelas', 'mesmos', 'mesmas',
  'muitos', 'muitas', 'outro', 'outra', 'outros', 'outras',
  // Not `todo`/`todos` ("all" in pt-BR, the English domain noun of every todo
  // app) nor `antes`/`depois` (the before/after gallery a site is built on):
  // a stop word erases a domain from the task it names.
  'sobre', 'entre', 'cada', 'mesmo', 'mesma', 'toda', 'todas',
  'muito', 'mais', 'menos', 'pode', 'deve', 'quando', 'onde', 'tambem', 'porque',
  'ainda', 'aqui',
  'agent', 'agente', 'agents', 'aioson', 'dev',
  'feature', 'funcionalidade', 'task', 'tarefa', 'work', 'trabalho',
  'create', 'criar', 'fazer', 'implementar', 'implement', 'implementation',
  'nova', 'novo', 'new', 'ajuste', 'change', 'update',
  'evitar', 'exposto', 'http',
  'boundary', 'code', 'codigo', 'código', 'component', 'developer', 'model',
  'module', 'script', 'source', 'test'
]);

const SEMANTIC_SYNONYMS = new Map([
  ['ingles', ['english']],
  ['english', ['ingles']],
  ['fonte', []],
  ['padrao', ['pattern', 'convention']],
  ['padroes', ['patterns', 'conventions']],
  ['pattern', ['convention']],
  ['patterns', ['conventions']],
  ['pasta', ['folder', 'directory']],
  ['pastas', ['folders', 'directories']],
  ['folder', ['directory']],
  ['folders', ['directories']],
  ['componentizacao', ['componentization']],
  ['componentizando', ['componentization']],
  ['componentizar', ['componentization']],
  ['separacao', ['separation', 'boundary']],
  ['separar', ['separation', 'boundary']],
  ['manutencao', ['maintainability']],
  ['manutenivel', ['maintainable']],
  ['consulta', ['query', 'queries']],
  ['consultas', ['query', 'queries']],
  ['query', ['queries']],
  ['queries', ['query']],
  ['banco', ['database', 'data']],
  ['dados', ['data', 'database']],
  ['frameworks', ['framework']],
  ['framework', ['convention']],
  ['laravel', ['eloquent', 'artisan']],
  ['php', ['laravel']],
  ['controller', ['controllers']],
  ['controllers', ['controller']],
  ['service', ['services']],
  ['services', ['service']],
  ['repository', ['repositories']],
  ['repositories', ['repository']],
  ['migration', ['migrations']],
  ['migrations', ['migration']],
  ['eloquent', ['laravel']],
  ['raw', ['sql']],
  ['sql', ['query', 'database']]
]);

// The feature cycle in pt-BR. The routed docs carry English task types and
// triggers, so a task phrased in pt-BR ("revisar o PRD", "planejar as fases",
// "testar o fluxo no navegador") reached the expected doc 1 time in 10 against
// 6 in English. Each word lends its English term to the keyword lookup; an
// English task is untouched. Stop words never enter.
const PT_CYCLE_TERMS = new Map([
  ['comecar', ['start']],
  ['iniciar', ['start']],
  ['refinar', ['refine', 'refinement']],
  ['refinamento', ['refinement']],
  ['revisar', ['review']],
  ['revisao', ['review']],
  // `plan`, never `planning`: that word is the retrieval intent many UI rules
  // declare, and a pt-BR planning task woke them where its English twin did not.
  ['planejar', ['plan']],
  ['planejamento', ['plan']],
  ['retomar', ['resume']],
  ['parou', ['stopped']],
  ['medir', ['measure']],
  ['analisar', ['analyze']],
  ['analise', ['analysis']],
  ['escrever', ['write']],
  ['corrigir', ['fix']],
  ['correcao', ['fix']],
  // The verb lends the verb: `validation` woke prototype-contract.md for
  // "validar o formulário", where "validate the form" stays quiet.
  ['validar', ['validate']],
  ['validacao', ['validation']],
  ['aprovar', ['approve', 'approval']],
  ['aprovacao', ['approval']],
  ['entregar', ['deliver', 'delivery']],
  ['entrega', ['delivery']],
  ['fechar', ['close']],
  ['publicar', ['publish']],
  ['implantar', ['deploy']],
  ['implantacao', ['deployment']],
  ['fase', ['phase']],
  ['plano', ['plan']],
  ['proxima', ['next']],
  ['proximo', ['next']],
  ['fluxo', ['flow']],
  ['navegador', ['browser']],
  ['evidencia', ['evidence']],
  ['cobertura', ['coverage']],
  ['qualidade', ['quality']],
  ['relatorio', ['report']],
  ['achado', ['finding', 'findings']],
  ['seguranca', ['security']],
  ['vulnerabilidade', ['vulnerability']],
  ['tamanho', ['size']],
  ['arquivo', ['file', 'files']],
  ['acoplamento', ['coupling']],
  ['criterio', ['criteria']],
  // No `aceite`: it is also the imperative "accept" ("aceite os termos"), and
  // as `acceptance` it woke the browser-walkthrough doc on a sign-up form.
  ['aceitacao', ['acceptance']],
  ['resposta', ['answer', 'answers']],
  ['pergunta', ['question']],
  ['ideia', ['idea']],
  ['usuario', ['user']],
  ['requisito', ['requirement']],
  ['escopo', ['scope']],
  ['regra', ['rule']],
  ['tela', ['screen']],
  ['formulario', ['form']],
  ['rota', ['route']],
  ['desempenho', ['performance']],
  ['erro', ['error']],
  ['falha', ['failure']],
  ['dependencia', ['dependency']],
  ['servidor', ['server']],
  ['execucao', ['execution']],
  ['orquestrada', ['orchestrated', 'orchestration']],
  ['orquestracao', ['orchestration']],
  ['conversacional', ['conversational']],
  ['prototipo', ['prototype']],
  ['pagamento', ['payment']],
  ['autenticacao', ['authentication']],
  ['permissao', ['permission']],
  ['tabela', ['table']],
  ['integracao', ['integration']],
  ['documentacao', ['documentation']],
  ['sessao', ['session']],
  ['memoria', ['memory']],
  ['contexto', ['context']]
]);

// `fases`, `achados`, `critérios` reach the entry of their singular.
function cycleTermsOf(part) {
  return PT_CYCLE_TERMS.get(part) || (part.endsWith('s') && PT_CYCLE_TERMS.get(part.slice(0, -1))) || [];
}

// `revisar o prd` also reads `review` for the task-type and trigger lookup.
// Only the lookup: as semantic terms the same words counted twice toward a
// doc's minimum and woke rules no English task would (measured on the corpus).
function expandLookup(lookup) {
  const extra = new Set();
  for (const part of lookup.split(/\s+/)) for (const term of cycleTermsOf(part)) extra.add(term);
  return extra.size > 0 ? `${lookup} ${[...extra].join(' ')}` : lookup;
}

const SURFACES = [
  { key: 'rules', dir: path.join('.aioson', 'rules'), recursive: true, defaultTier: 'trigger' },
  { key: 'docs', dir: path.join('.aioson', 'docs'), recursive: true, defaultTier: 'trigger' },
  { key: 'design_governance', dir: path.join('.aioson', 'design-docs'), recursive: false, defaultTier: 'trigger' },
  { key: 'context', dir: path.join('.aioson', 'context'), recursive: false, defaultTier: 'trigger' },
  { key: 'bootstrap', dir: path.join('.aioson', 'context', 'bootstrap'), recursive: false, defaultTier: 'trigger' },
  { key: 'feature_dossier', dir: path.join('.aioson', 'context', 'features'), recursive: true, defaultTier: 'trigger' },
  // Skill routers only — the reference trees under each skill stay recall-only.
  // A skill surfaces on hard signals alone (no semantic scoring): it is an
  // advisory pointer the brief lists for the agent's own skill contract, never
  // auto-injected law, so a false fire costs a line, not a loaded document.
  { key: 'skills', dir: path.join('.aioson', 'skills'), recursive: true, defaultTier: 'trigger' },
  { key: 'skills', dir: path.join('.aioson', 'installed-skills'), recursive: true, defaultTier: 'trigger' }
];

const FOUNDATION_CONTEXT_BASENAMES = new Set([
  'project.context.md',
  'project-pulse.md',
  'dev-state.md',
  'memory-index.md'
]);

const FOUNDATION_ACTIVATION_PATHS = new Set([
  '.aioson/context/project.context.md',
  '.aioson/context/project-pulse.md'
]);

const FOUNDATION_ACTIVATION_AGENTS = [
  'briefing',
  'product',
  'sheldon',
  'planner',
  'qa',
  'orchestrator'
];

// @dev owns continuity: a bare activation reads where work stopped (dev-state)
// and summarizes; feature specs load once a concrete task arrives.
const ACTIVATION_ONLY_CONTEXT_PATHS_BY_AGENT = new Map([
  ['dev', new Set([...FOUNDATION_ACTIVATION_PATHS, '.aioson/context/dev-state.md'])],
  ...FOUNDATION_ACTIVATION_AGENTS.map((agent) => [agent, FOUNDATION_ACTIVATION_PATHS])
]);

const UNIVERSAL_ALWAYS_CONTEXT_BASENAMES = new Set([
  'project.context.md',
  'project-pulse.md'
]);

// @dev always reads where work stopped. memory-index.md is a reading-order
// guide (discovery → spec → architecture) that the capsule-first phase start
// replaced: as `always` it put 5+ KB of navigation in front of every phase,
// binding. It stays a normal candidate, and continuity-recovery.md names it
// for brownfield orientation.
const AGENT_ALWAYS_CONTEXT_BASENAMES = new Map([
  ['dev', new Set(['dev-state.md'])]
]);

function normalizeSlashes(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizeToken(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[`*_]/g, '')
    .replace(/[^a-z0-9/-]+/g, ' ')
    .trim();
}

function normalizeFeaturePointer(value) {
  const normalized = normalizeToken(value).replace(/\s+/g, '-');
  if (!normalized || normalized === 'none' || normalized === '-none-' || normalized === '-') return '';
  return normalized;
}

const PROJECT_DEV_STATE_PATH = '.aioson/context/dev-state.md';
const FRONT_DEV_STATE_RE = /^\.aioson\/context\/features\/([^/]+)\/dev-state\.md$/;

/** `.aioson/context/features/<slug>/dev-state.md`: one front's own resume state. */
function isFrontDevStatePath(relPath) {
  return FRONT_DEV_STATE_RE.test(normalizeSlashes(relPath));
}

function isOwnFrontDevState(candidate, context) {
  return isFrontDevStatePath(candidate.path) && Boolean(context.feature) && candidate.featureSlug === context.feature;
}

/**
 * Where @dev stopped is one front's own state. The project-level dev-state.md
 * is the copy of the last chat to write, or the index of the open fronts once
 * two or more are: with a feature named, that feature's own file replaces it,
 * and another front's state is never this task's — two chats on one folder
 * bound each other's next step as must_load (measured: a chat naming its own
 * feature got the other chat's dev-state.md as binding context).
 *
 * Returns the exclusion, or null when the candidate is not ruled out here.
 */
function devStateExclusion(candidate, context, directPathMatch) {
  if (isFrontDevStatePath(candidate.path)) {
    if (directPathMatch) return null;
    // A front's resume state is @dev's own; reviewers read the stage and the artifacts.
    if (context.agent !== 'dev') return { cause: 'dev_state_owner', feature_slug: candidate.featureSlug };
    if (!isOwnFrontDevState(candidate, context)) return { cause: 'other_front_state', feature_slug: candidate.featureSlug };
    return null;
  }
  if (candidate.path !== PROJECT_DEV_STATE_PATH || !context.feature || directPathMatch) return null;
  if (context.agent === 'dev' && context.ownFrontState) {
    return { cause: 'superseded_by_front_state', feature_slug: context.feature };
  }
  const pointed = normalizeFeaturePointer((candidate.frontmatter && candidate.frontmatter.active_feature) || '');
  if (pointed && pointed !== context.feature) return { cause: 'other_front_state', feature_slug: pointed };
  return null;
}

function isActivationOnlyTask(agent, mode, task) {
  if (!ACTIVATION_ONLY_CONTEXT_PATHS_BY_AGENT.has(agent) || mode !== 'planning') return false;
  const normalized = normalizeToken(task);
  if (!normalized) return true;
  return (
    normalized.includes('agent activation') ||
    normalized.includes('activation only') ||
    normalized.includes('without concrete task') ||
    normalized.includes('no concrete task')
  );
}

function parseListValue(value) {
  return parseFrontmatterList(value);
}

function semanticSearchEnabled(options) {
  const raw = options.semantic;
  if (raw === false) return false;
  if (typeof raw === 'string' && raw.trim().toLowerCase() === 'false') return false;
  if (options.noSemantic === true || options['no-semantic'] === true) return false;
  return true;
}

function modeFromOptions(mode) {
  const normalized = normalizeToken(mode || 'planning');
  return VALID_MODES.has(normalized) ? normalized : 'planning';
}

function escapeRegex(value) {
  return String(value).replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
}

function globToRegex(glob) {
  const normalized = normalizeSlashes(glob);
  let out = '^';
  for (let i = 0; i < normalized.length; i += 1) {
    const char = normalized[i];
    const next = normalized[i + 1];
    if (char === '*' && next === '*') {
      // `**/` also matches zero directories, so `**/migrations/**` covers
      // both `migrations/x.php` and `database/migrations/x.php`.
      if (normalized[i + 2] === '/') {
        out += '(?:.*/)?';
        i += 2;
      } else {
        out += '.*';
        i += 1;
      }
    } else if (char === '*') {
      out += '[^/]*';
    } else {
      out += escapeRegex(char);
    }
  }
  out += '$';
  return new RegExp(out);
}

function pathMatchesPattern(filePath, pattern) {
  const file = normalizeSlashes(filePath);
  const normalizedPattern = normalizeSlashes(pattern);
  if (!file || !normalizedPattern) return false;
  // The directory-prefix fast path only applies to a literal prefix. A pattern
  // like `**/migrations/**` used to fall in here and compare against the
  // literal string `**/migrations`, matching nothing at all.
  if (normalizedPattern.endsWith('/**') && !normalizedPattern.slice(0, -3).includes('*')) {
    const prefix = normalizedPattern.slice(0, -3);
    return file === prefix || file.startsWith(`${prefix}/`);
  }
  if (!normalizedPattern.includes('*')) {
    return file === normalizedPattern || file.startsWith(`${normalizedPattern}/`);
  }
  return globToRegex(normalizedPattern).test(file);
}

function splitOptionList(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizePriority(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.min(100, Math.trunc(parsed)));
}

async function walkMarkdown(rootDir, relDir, recursive) {
  const absDir = path.join(rootDir, relDir);
  const out = [];
  let entries;
  try {
    entries = await fs.readdir(absDir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const childRel = path.join(relDir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) out.push(...await walkMarkdown(rootDir, childRel, recursive));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    if (entry.name.toLowerCase() === 'readme.md') continue;
    out.push(normalizeSlashes(childRel));
  }
  return out.sort();
}

function inferContextMetadata(relPath, fm, surfaceKey) {
  const base = path.basename(relPath);
  // Filename slug inference is a CONTEXT-surface convention
  // (`.aioson/context/prd-checkout.md` belongs to the checkout feature). On
  // any other surface it is a trap: the shipped rules `prd-section-ownership`
  // and `spec-level-ownership` matched the prefix, inherited a synthetic
  // feature binding, and were silently excluded from every task whose active
  // feature did not happen to equal the tail of their own filename.
  const slugMatch = surfaceKey === 'context'
    ? base.match(/^(prd|requirements|spec|design-doc|readiness|implementation-plan|ui-spec|scope-check)-(.+)\.md$/)
    : null;
  const tags = [];
  let featureSlug = fm.feature_slug || fm.feature || '';
  let loadTier = fm.load_tier || 'trigger';

  if (FOUNDATION_CONTEXT_BASENAMES.has(base)) {
    if (UNIVERSAL_ALWAYS_CONTEXT_BASENAMES.has(base)) {
      loadTier = fm.load_tier || 'always';
    }
    tags.push('foundation');
  }
  if (slugMatch) {
    tags.push(slugMatch[1], 'feature');
    if (!featureSlug) featureSlug = slugMatch[2];
  }
  if (base === 'discovery.md') tags.push('discovery', 'project-memory', 'entities', 'business-rules');
  if (base === 'architecture.md') tags.push('architecture', 'technical-design', 'module-boundary');
  if (base === 'ui-spec.md') tags.push('ui-spec', 'ui', 'ux', 'frontend', 'visual-design');
  if (base === 'scope-check.md') tags.push('scope-check', 'alignment', 'pre-dev');
  if (relPath.includes('/bootstrap/')) tags.push('bootstrap');
  featureSlug = tagFeatureFolderFile(relPath, base, tags, featureSlug);

  return { tags, featureSlug, loadTier };
}

// A feature folder's dossier, or one front's dev state, is tagged as such and
// belongs to that folder's feature unless the frontmatter names one. Returns
// the feature slug to keep.
function tagFeatureFolderFile(relPath, base, tags, featureSlug) {
  if (!relPath.includes('/features/')) return featureSlug;
  if (base !== 'dossier.md' && !isFrontDevStatePath(relPath)) return featureSlug;
  tags.push('feature', base === 'dossier.md' ? 'dossier' : 'dev-state');
  if (featureSlug) return featureSlug;
  const parts = relPath.split('/');
  const index = parts.indexOf('features');
  return index !== -1 ? parts[index + 1] || '' : featureSlug;
}

// What a surface offers: a feature folder its dossier and its own dev state
// (one front's resume point: see devStateExclusion below), a skills folder
// only its SKILL.md files, any other surface every markdown file.
function surfaceOffers(surfaceKey, relPath) {
  if (surfaceKey === 'feature_dossier') return relPath.endsWith('/dossier.md') || isFrontDevStatePath(relPath);
  if (surfaceKey === 'skills') return relPath.endsWith('/SKILL.md');
  return true;
}

async function collectCandidates(targetDir) {
  const candidates = [];

  for (const surface of SURFACES) {
    const relPaths = await walkMarkdown(targetDir, surface.dir, surface.recursive);
    for (const relPath of relPaths) {
      if (!surfaceOffers(surface.key, relPath)) continue;
      const absPath = path.join(targetDir, relPath);
      const content = await readFileSafe(absPath);
      if (!content) continue;
      // The retired design-doc seed (the framework's own code layout, copied
      // verbatim by older installers) carries no project information and
      // duplicates `.aioson/design-docs/`; it is never a candidate. An edited
      // copy may hold real project rules and stays selectable — `doctor`
      // names it for review.
      if (
        surface.key === 'context' &&
        path.basename(relPath) === 'design-doc.md' &&
        classifyDesignDocSeed(content) === 'verbatim'
      ) continue;
      const stat = await fs.stat(absPath).catch(() => null);
      const fm = parseFrontmatter(content);
      const inferred = inferContextMetadata(relPath, fm, surface.key);
      const description = fm.description || fm.name || path.basename(relPath, '.md');
      candidates.push({
        path: relPath,
        surface: surface.key,
        size: stat ? stat.size : content.length,
        frontmatter: fm,
        description,
        agents: parseAgentList(fm.agents),
        modes: parseListValue(fm.modes),
        taskTypes: parseListValue(fm.task_types || fm.taskTypes),
        triggers: parseListValue(fm.triggers),
        aliases: parseListValue(fm.aliases || fm.alias),
        entities: parseListValue(fm.entities || fm.entity),
        retrievalIntents: parseListValue(fm.retrieval_intents || fm.intents || fm.intent),
        pathPatterns: parseListValue(fm.paths || fm.globs),
        priority: normalizePriority(fm.priority),
        scope: fm.scope || '',
        featureSlug: fm.feature_slug || fm.feature || inferred.featureSlug || '',
        tags: [...new Set([...parseListValue(fm.tags), ...inferred.tags])],
        loadTier: fm.load_tier || inferred.loadTier || surface.defaultTier,
        searchText: content.slice(0, 100_000)
      });
    }
  }

  return candidates;
}

// Tokenize the way the FTS5 prefilter does. unicode61 splits `order_status`
// into order + status, while normalizeToken deletes `_` — and once terms match
// at a word start, no term could reach the second part of an identifier: the
// prefilter returned a schema doc listing `order_status`/`payment_method`, the
// term check read `orderstatus` and dropped it (score 5, 55 before). camelCase
// stays one word on both sides, as unicode61 keeps it: splitting it measured
// noisier on the shipped corpus (`SaveButton` in a touched path became `save`
// + `button` and reached binding rules) and was never matched before either.
function normalizeForSemantic(value) {
  return normalizeToken(String(value || '').replace(/_/g, ' ')).replace(/[/-]+/g, ' ');
}

function addSemanticTerm(out, term) {
  const normalized = normalizeForSemantic(term).trim();
  if (!normalized) return;
  for (const part of normalized.split(/\s+/)) {
    if (!part) continue;
    if (SEMANTIC_STOP_WORDS.has(part)) continue;
    if (part.length < 4 && !SHORT_SEMANTIC_TERMS.has(part)) continue;
    out.add(part);
    // The singular is a word of its own: `estes` → `este`, `tests` → `test`
    // re-entered the stop list through the back door.
    const singular = part.slice(0, -1);
    if (part.endsWith('s') && part.length > 4 && !SEMANTIC_STOP_WORDS.has(singular)) out.add(singular);
    const synonyms = SEMANTIC_SYNONYMS.get(part) || [];
    for (const synonym of synonyms) out.add(synonym);
  }
}

function projectSemanticTerms(candidates) {
  const project = candidates.find((candidate) => candidate.path === '.aioson/context/project.context.md');
  if (!project) return [];
  const fm = project.frontmatter || {};
  return [
    fm.framework
  ].filter(Boolean);
}

// A feature slug is a pointer, not vocabulary — `customer-onboarding-board`
// as semantic terms surfaced the visual-effects doc on a payments webhook
// task for as long as that feature was active. Feature binding is exact
// (candidate.featureSlug === activeFeature); the words never enter the FTS.
function buildSemanticTerms({ task, paths }, candidates) {
  const terms = new Set();
  const rawValues = [
    task,
    paths.join(' ')
  ].filter(Boolean);

  for (const raw of rawValues) addSemanticTerm(terms, raw);
  const taskAlreadyNamesFramework = [...terms].some((term) => KNOWN_FRAMEWORK_TERMS.has(term));
  if (!taskAlreadyNamesFramework) {
    for (const raw of projectSemanticTerms(candidates)) addSemanticTerm(terms, raw);
  }
  return [...terms].slice(0, SEMANTIC_MAX_TERMS);
}

function buildFtsQuery(terms) {
  return terms
    .map((term) => `"${String(term).replace(/"/g, '').trim()}"`)
    .filter((term) => term !== '""')
    .join(' OR ');
}

function semanticBaseScore(candidate) {
  if (candidate.surface === 'rules') return 26;
  if (candidate.surface === 'design_governance') return 24;
  if (candidate.surface === 'docs') return 22;
  if (candidate.surface === 'bootstrap') return 24;
  if (candidate.surface === 'feature_dossier') return 18;
  return 16;
}

function semanticMinimumTerms(candidate) {
  if (candidate.surface === 'docs') return 4;
  if (candidate.surface === 'bootstrap') return 3;
  if (candidate.surface === 'context') return 3;
  return 3;
}

function semanticCandidateAllowed(candidate) {
  const base = path.basename(candidate.path);
  if (candidate.loadTier === 'always') return false;
  if (candidate.surface === 'bootstrap') return base !== 'current-state-archive.md';
  if (candidate.surface === 'context') {
    if (candidate.featureSlug) return true;
    return base === 'design-doc.md' || base === 'readiness.md';
  }
  return ['rules', 'design_governance', 'docs', 'feature_dossier'].includes(candidate.surface);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchSemanticTerms(candidate, terms) {
  const haystack = normalizeForSemantic([
    candidate.path,
    candidate.description,
    candidate.scope,
    candidate.tags.join(' '),
    candidate.searchText
  ].join(' '));
  // A term matches at a word start, never inside one: `server` is not
  // `observers`, `table` is not `stable`, `verifie` is not `unverified` —
  // three infix hits that put an effects doc on a payments-webhook task.
  // The prefix keeps the stem heuristic (`verifie` → verifies/verified).
  return terms.filter((term) => new RegExp(`(?:^| )${escapeRegExp(term)}`).test(haystack));
}

function buildLexicalSemanticMatches(candidates, terms) {
  const matches = new Map();
  if (terms.length === 0) return matches;

  for (const candidate of candidates) {
    if (!semanticCandidateAllowed(candidate)) continue;
    const matched = matchSemanticTerms(candidate, terms);
    if (matched.length === 0) continue;
    const score = Math.min(50, semanticBaseScore(candidate) + matched.length * 7);
    matches.set(candidate.path, {
      score,
      terms: matched.slice(0, 6),
      reason: `semantic:${matched.slice(0, 6).join(',')}`
    });
  }

  return matches;
}

function buildSemanticMatches(candidates, terms) {
  if (terms.length === 0) return new Map();
  const query = buildFtsQuery(terms);
  if (!query) return new Map();

  let db;
  try {
    db = new Database(':memory:');
    db.exec(`
      CREATE VIRTUAL TABLE candidates USING fts5(
        candidate_id UNINDEXED,
        path,
        title,
        body,
        tokenize = "unicode61 remove_diacritics 2"
      );
    `);
    const insert = db.prepare('INSERT INTO candidates (candidate_id, path, title, body) VALUES (?, ?, ?, ?)');
    const insertMany = db.transaction((items) => {
      for (let i = 0; i < items.length; i += 1) {
        const candidate = items[i];
        insert.run(
          i,
          candidate.path,
          candidate.description || path.basename(candidate.path),
          [
            candidate.path,
            candidate.description,
            candidate.scope,
            candidate.tags.join(' '),
            candidate.searchText
          ].join('\n')
        );
      }
    });
    insertMany(candidates);

    const rows = db.prepare(`
      SELECT candidate_id
      FROM candidates
      WHERE candidates MATCH ?
      ORDER BY rank
      LIMIT ?
    `).all(query, SEMANTIC_RESULT_LIMIT);

    const matches = new Map();
    for (const row of rows) {
      const candidate = candidates[Number(row.candidate_id)];
      if (!candidate) continue;
      if (!semanticCandidateAllowed(candidate)) continue;
      const matched = matchSemanticTerms(candidate, terms);
      if (matched.length === 0) continue;
      const score = Math.min(50, semanticBaseScore(candidate) + matched.length * 7);
      matches.set(candidate.path, {
        score,
        terms: matched.slice(0, 6),
        reason: `semantic:${matched.slice(0, 6).join(',')}`
      });
    }
    return matches;
  } catch {
    return buildLexicalSemanticMatches(candidates, terms);
  } finally {
    if (db) db.close();
  }
}

// One group per word with the singular `addSemanticTerm` added for it
// (`charges` + `charge`), so a learning is counted by different words.
function memoryTermGroups(terms) {
  const groups = [];
  const byWord = new Map();
  for (const term of terms) {
    const group = byWord.get(term) || byWord.get(term.endsWith('s') && term.length > 4 ? term.slice(0, -1) : term);
    if (group) {
      if (!group.includes(term)) group.push(term);
      byWord.set(term, group);
      continue;
    }
    const fresh = [term];
    groups.push(fresh);
    byWord.set(term, fresh);
    if (term.endsWith('s') && term.length > 4) byWord.set(term.slice(0, -1), fresh);
  }
  return groups;
}

// A task sentence never repeats every word of a learning: the lane ORs the
// task's words (bm25-ranked) and keeps the learnings that share at least two
// of them. `memory:search` stays all-terms.
async function collectMemoryMatches(targetDir, terms) {
  if (terms.length === 0) return [];
  const groups = memoryTermGroups(terms).slice(0, 8);
  const query = groups.map((group) => group[0]).join(' ');
  if (!query) return [];

  let handle = null;
  try {
    handle = await openRuntimeDb(targetDir, { mustExist: true });
    if (!handle || !handle.db) return [];
    const outcome = searchAnyProjectLearnings(handle.db, {
      groups,
      minMatches: 2,
      limit: MEMORY_RESULT_LIMIT,
      surface: 'all',
      includeArchived: false
    });
    if (!outcome.ok) return [];
    return outcome.results.map((result) => ({
      surface: 'memory',
      target_type: result.target_type,
      target_id: result.target_id,
      feature_slug: result.feature_slug || '',
      status: result.status,
      score: result.score,
      snippet: result.snippet || '',
      reason: `memory_fts:${query}`
    }));
  } catch {
    return [];
  } finally {
    if (handle && handle.db) handle.db.close();
  }
}

function keywordMatches(haystack, needles) {
  // Hyphens and slashes flatten to spaces on BOTH sides: a hyphenated
  // task_type (`landing-page`, `visual-direction`) is a phrase, not an opaque
  // token — before this, it matched nothing a task would ever say, and every
  // doc survived only by duplicating the spaced form in `triggers`. Path
  // segments (`src/auth/login.ts`) become words the same way.
  const normalizedHaystack = normalizeToken(haystack).replace(/[/-]+/g, ' ');
  const haystackWords = new Set(normalizedHaystack.split(/\s+/).flatMap(wordVariants));
  return needles.filter((needle) => {
    const normalizedNeedle = normalizeToken(needle).replace(/[/-]+/g, ' ').trim();
    if (!normalizedNeedle) return false;
    const needleTokens = normalizedNeedle.split(/\s+/).filter(Boolean);
    // A single-token needle (alias "ui", entity "Card", trigger "form") matches
    // on a word boundary, whatever its length. A bare substring check false-
    // fires inside "build"/"require"/"rapid" — and, for longer needles, inside
    // "format"/"discard"/"platform": the shipped kanban and form rules carry
    // entities like Card, Form, Lane, Stage, and every consumer's CHANGELOG or
    // orchestration code used to pull them in through context:guard.
    if (needleTokens.length === 1) {
      return wordVariants(normalizedNeedle).some((variant) => haystackWords.has(variant));
    }
    // A phrase ("drag and drop", "move card") matches as whole words too —
    // "remove cards" is not "move card".
    if (phraseRegExp(normalizedNeedle).test(normalizedHaystack)) return true;
    const words = needleTokens.filter((word) => word.length >= 4);
    if (words.length === 0) return false;
    const present = (word) => wordVariants(word).some((variant) => haystackWords.has(variant));
    // Two long words of a phrase may sit apart ("drag … drop"); a phrase whose
    // tokens collapse to ONE long word (`prd-edit`, `qa-review`, `editing
    // prd`) must appear whole — every token as a word — or "edit" alone stood
    // for the phrase and prd-section-ownership fired on any edit.
    if (words.length === 1) return needleTokens.every(present);
    return words.filter(present).length >= 2;
  });
}

const phraseCache = new Map();
function phraseRegExp(phrase) {
  if (!phraseCache.has(phrase)) {
    const escaped = phrase.split(/\s+/).map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    phraseCache.set(phrase, new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`));
  }
  return phraseCache.get(phrase);
}

function wordVariants(word) {
  const raw = String(word || '').trim();
  if (!raw) return [];
  const variants = new Set([raw]);
  if (raw.endsWith('ing') && raw.length > 5) {
    const stem = raw.slice(0, -3);
    variants.add(stem);
    variants.add(`${stem}e`);
  }
  if (raw.endsWith('s') && raw.length > 4) variants.add(raw.slice(0, -1));
  return [...variants];
}

// An activation-only selection reads just the agent's activation paths.
function outsideActivationPaths(candidate, context) {
  if (!context.activationOnly) return false;
  const allowedActivationPaths = ACTIVATION_ONLY_CONTEXT_PATHS_BY_AGENT.get(context.agent);
  // An activation that names its feature reads that front's own dev state.
  const ownFront = context.agent === 'dev' && isOwnFrontDevState(candidate, context);
  return !ownFront && (!allowedActivationPaths || !allowedActivationPaths.has(candidate.path));
}

// Evaluate one candidate against the retrieval context. Returns `{ item }`
// when it crosses the threshold, or `{ excluded }` naming WHY it did not —
// the excluded branch is what `context:evals` turns into a concrete
// frontmatter suggestion, so causes must stay specific, never a bare null.
function evaluateCandidate(candidate, context) {
  const reasons = [];
  let score = 0;
  let effectiveLoadTier = candidate.loadTier;
  const base = path.basename(candidate.path);

  if (!appliesToAgent(candidate.frontmatter, context.agent)) {
    return { excluded: { cause: 'agent_filter', agents: candidate.agents } };
  }
  if (outsideActivationPaths(candidate, context)) return { excluded: { cause: 'activation_only' } };

  if (candidate.modes.length > 0 && !candidate.modes.map(normalizeToken).includes(context.mode)) {
    return { excluded: { cause: 'mode_filter', modes: candidate.modes } };
  }
  if (candidate.modes.length > 0) {
    score += 5;
    reasons.push(`mode:${context.mode}`);
  }

  const agentAlways = AGENT_ALWAYS_CONTEXT_BASENAMES.get(context.agent);
  if (agentAlways && agentAlways.has(base)) {
    effectiveLoadTier = 'always';
    score += 100;
    reasons.push('load_tier:always');
  } else if (candidate.loadTier === 'always') {
    score += 100;
    reasons.push('load_tier:always');
  }

  const matchedPaths = [];
  for (const requestedPath of context.paths) {
    for (const pattern of candidate.pathPatterns) {
      if (pathMatchesPattern(requestedPath, pattern)) matchedPaths.push(`${requestedPath}~${pattern}`);
    }
  }
  const directPathMatch = context.paths.some((requestedPath) => {
    const normalized = normalizeSlashes(requestedPath);
    return normalized === candidate.path || pathMatchesPattern(candidate.path, normalized);
  });
  if (matchedPaths.length > 0) {
    score += 10;
    reasons.push(`paths:${matchedPaths.slice(0, 3).join(',')}`);
  }
  if (directPathMatch) {
    score += 10;
    reasons.push('paths:direct');
  }

  const devStateExcluded = devStateExclusion(candidate, context, directPathMatch);
  if (devStateExcluded) return { excluded: devStateExcluded };

  const activeFeature = context.feature || context.activeFeature || '';
  const featureMentioned = candidate.featureSlug
    && context.lookup.includes(normalizeToken(candidate.featureSlug).replace(/-/g, ' '));
  if (context.activationOnly && candidate.featureSlug && !context.feature) {
    return { excluded: { cause: 'activation_only' } };
  }
  if (candidate.featureSlug && candidate.featureSlug !== activeFeature && !featureMentioned && !directPathMatch) {
    return { excluded: { cause: 'feature_filter', feature_slug: candidate.featureSlug } };
  }
  if (candidate.featureSlug && activeFeature && candidate.featureSlug === activeFeature) {
    score += 45;
    reasons.push(`feature:${candidate.featureSlug}`);
  }

  if (featureMentioned) {
    score += 45;
    reasons.push(`feature-mentioned:${candidate.featureSlug}`);
  }

  const matchedTaskTypes = keywordMatches(context.lookup, candidate.taskTypes);
  if (matchedTaskTypes.length > 0) {
    score += 40;
    reasons.push(`task_types:${matchedTaskTypes.slice(0, 3).join(',')}`);
  }

  const matchedTriggers = keywordMatches(context.lookup, candidate.triggers);
  if (matchedTriggers.length > 0) {
    score += 40;
    reasons.push(`triggers:${matchedTriggers.slice(0, 3).join(',')}`);
  }

  const matchedAliases = keywordMatches(context.lookup, candidate.aliases);
  if (matchedAliases.length > 0) {
    score += 35;
    reasons.push(`aliases:${matchedAliases.slice(0, 3).join(',')}`);
  }

  const matchedEntities = keywordMatches(context.lookup, candidate.entities);
  if (matchedEntities.length > 0) {
    score += 30;
    reasons.push(`entities:${matchedEntities.slice(0, 3).join(',')}`);
  }

  const matchedRetrievalIntents = keywordMatches(context.lookup, candidate.retrievalIntents);
  if (matchedRetrievalIntents.length > 0) {
    score += 25;
    reasons.push(`retrieval_intents:${matchedRetrievalIntents.slice(0, 3).join(',')}`);
  }

  const matchedTags = keywordMatches(context.lookup, candidate.tags);
  if (matchedTags.length > 0) {
    score += 20;
    reasons.push(`tags:${matchedTags.slice(0, 3).join(',')}`);
  }

  const descriptionHits = keywordMatches(context.lookup, [
    candidate.description,
    candidate.scope,
    path.basename(candidate.path, '.md').replace(/-/g, ' ')
  ]);
  if (descriptionHits.length > 0) {
    score += 20;
    reasons.push(`description:${descriptionHits.slice(0, 2).join(',')}`);
  }

  const semanticHit = context.semanticMatches && context.semanticMatches.get(candidate.path);
  const featureRouted = Boolean(
    (candidate.featureSlug && activeFeature && candidate.featureSlug === activeFeature) || featureMentioned
  );
  const hardRoutingHit = matchedPaths.length > 0
    || directPathMatch
    || matchedTaskTypes.length > 0
    || matchedTriggers.length > 0
    || matchedAliases.length > 0
    || matchedEntities.length > 0
    || matchedRetrievalIntents.length > 0
    || featureRouted;
  const weakJustifiedSemanticHit = candidate.loadTier === 'justified' && semanticHit && semanticHit.terms.length < 3;
  // Historical instructions remain discoverable for explicit archaeology,
  // but similarity alone must never reactivate a retired operating contract.
  if (candidate.loadTier === 'archive' && !hardRoutingHit) {
    return { excluded: { cause: 'archive_requires_explicit_signal' } };
  }
  const weakPureSemanticHit = semanticHit && !hardRoutingHit && semanticHit.terms.length < semanticMinimumTerms(candidate);
  if (semanticHit && effectiveLoadTier !== 'always' && !weakJustifiedSemanticHit && !weakPureSemanticHit) {
    score += semanticHit.score;
    reasons.push(semanticHit.reason);
  }

  const threshold = effectiveLoadTier === 'justified' ? 50 : 30;
  if (score < threshold) {
    return { excluded: { cause: 'below_threshold', score, threshold, reasons } };
  }

  // Priority orders candidates that already proved relevance. It must never
  // make an otherwise ineligible rule cross the retrieval threshold.
  const baseScore = score;
  score += candidate.priority || 0;

  return {
    item: {
      path: candidate.path,
      surface: candidate.surface,
      load_tier: effectiveLoadTier,
      size: candidate.size,
      score,
      base_score: baseScore,
      priority: candidate.priority || 0,
      reason: reasons.join('; ')
    }
  };
}

function scoreCandidate(candidate, context) {
  return evaluateCandidate(candidate, context).item || null;
}

/**
 * Every candidate against the retrieval context: the selected ones, best
 * first, and the verdict for each path `--explain` asked about.
 */
function evaluateCandidates(candidates, context, explainList) {
  const explainPaths = new Set(explainList);
  const explain = [];
  const selected = [];
  for (const candidate of candidates) {
    const outcome = evaluateCandidate(candidate, context);
    if (outcome.item) selected.push(outcome.item);
    if (explainPaths.has(candidate.path)) {
      explain.push(outcome.item
        ? { path: candidate.path, status: 'selected', score: outcome.item.score, reason: outcome.item.reason }
        : { path: candidate.path, status: 'excluded', ...outcome.excluded });
      explainPaths.delete(candidate.path);
    }
  }
  // A requested path no walk produced is its own diagnosis: the file is
  // missing, named README, outside every surface, or not a skill router.
  for (const missing of explainPaths) {
    explain.push({ path: missing, status: 'excluded', cause: 'not_a_candidate' });
  }
  selected.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return { selected, explain };
}

// No feature named: the live session's or this chat's own feature, then the
// pulse, then the project-level dev-state. The pulse is one per project: a
// session that named none with several in progress, or a chat whose pulse
// feature is another chat's front, binds no feature rather than the other's.
async function unnamedFeaturePointer(targetDir, devState) {
  const registry = await resolveActiveFeature(targetDir).catch(() => null);
  if (!registry) return (await readProjectPulse(targetDir)).active_feature || devState.active_feature || '';
  if (registry.source === 'features.md' || registry.source === 'none') return devState.active_feature || '';
  return registry.ambiguous ? '' : registry.slug || '';
}

async function selectContext(targetDir, options = {}) {
  // Retired ids (`deyvin`, `architect`) select as the agent that absorbed them.
  const agent = canonicalAgentId(normalizeToken(options.agent || 'dev'));
  const mode = modeFromOptions(options.mode);
  const task = String(options.task || options.goal || '').trim();
  const paths = splitOptionList(options.paths || options.path).map(normalizeSlashes);
  const feature = normalizeFeaturePointer(options.feature || options.slug || '');
  const activationOnly = isActivationOnlyTask(agent, mode, task);

  const devState = await readDevState(targetDir);
  const activeFeature = normalizeFeaturePointer(feature || await unnamedFeaturePointer(targetDir, devState));

  // Keyword matching (task_types, triggers, aliases, entities, description)
  // reads the TASK only. The active feature slug and the touched paths are
  // context, not vocabulary: a pulse naming `customer-onboarding-board` pulled
  // the form and kanban rules into must_load on every task of that feature
  // (precision 0.74 on the negatives corpus with a pulse present), and a path
  // like `.github/workflows/pipeline.yml` matched `workflow`/`pipeline`
  // triggers of the status-flow rule. Both still feed feature binding,
  // `paths:` globs, direct path hits and the semantic terms.
  const lookup = expandLookup(normalizeToken(task));

  const candidates = await collectCandidates(targetDir);
  // The named feature has its own dev state: it, not the project-level copy or index, is where @dev stopped.
  const ownFrontState = Boolean(feature) && candidates.some((candidate) => isFrontDevStatePath(candidate.path) && candidate.featureSlug === feature);
  const semanticEnabled = semanticSearchEnabled(options) && !activationOnly;
  const semanticTerms = semanticEnabled
    ? buildSemanticTerms({ task, paths }, candidates)
    : [];
  const semanticMatches = semanticEnabled
    ? buildSemanticMatches(candidates, semanticTerms)
    : new Map();
  const { selected, explain } = evaluateCandidates(candidates, {
    agent,
    mode,
    task,
    paths,
    feature,
    activeFeature,
    ownFrontState,
    lookup,
    activationOnly,
    semanticMatches
  }, splitOptionList(options.explain).map(normalizeSlashes));
  const memory = semanticEnabled ? await collectMemoryMatches(targetDir, semanticTerms) : [];

  const result = {
    ok: true,
    agent,
    mode,
    task,
    paths,
    feature: feature || null,
    active_feature: activeFeature || null,
    activation_only: activationOnly,
    semantic: {
      enabled: semanticEnabled,
      terms: semanticTerms
    },
    memory,
    selected
  };
  if (explain.length > 0) result.explain = explain;
  return result;
}

module.exports = {
  selectContext,
  collectCandidates,
  parseListValue,
  pathMatchesPattern,
  isActivationOnlyTask
};
