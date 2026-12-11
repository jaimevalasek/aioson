'use strict';

/**
 * What a person keeps choosing, across projects, and what they complained of.
 *
 * Measured first on a real store of 702 decisions: none applied in every
 * project, yet the same choice stood in 3 to 5 projects (one @dev, DEV ↔ QA on
 * its own, the briefing's recommendations taken as a whole), each worded around
 * its own feature; and one complaint ("você continua me respondendo em
 * inglês") had been saved as "Always reply to the user in English in every
 * session". The catalog proposes a habit only the person can accept
 * (habits.js + op:profile); a complaint never comes back as its own rule
 * (complaint.js + op:capture + archive.js).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-om-habits-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
process.env.AIOSON_OPERATOR_ID = 'habits-bot';
delete process.env.AIOSON_OPERATOR_MEMORY;

const { restatedComplaint, complaintClause } = require('../src/operator-memory/complaint');
const { habitsShownBy, tallyHabits, habitCandidates, acceptHabit, declineHabit, habitSlug } = require('../src/operator-memory/habits');
const { archiveReason } = require('../src/operator-memory/archive');
const { readDecision, serializeDecision, decisionPath, forgetEntry } = require('../src/operator-memory/decision');
const { ensureStorageTree, getStorageRoot } = require('../src/operator-memory/storage');
const { regenerateIndex, indexPath } = require('../src/operator-memory/index-md');
const { loadHabits } = require('../src/lib/operator-portfolio');
const { runOpCapture } = require('../src/commands/op-capture');
const { runOpList } = require('../src/commands/op-list');
const { runOpProfile } = require('../src/commands/op-profile');

const silent = () => ({ log: () => {}, error: () => {}, warn: () => {} });

function useIdentity(identity) {
  process.env.AIOSON_OPERATOR_ID = identity;
  ensureStorageTree(identity);
  return identity;
}

function makeCheckout(name, language = 'pt-BR') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aioson-habits-${name}-`));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/acme/${name}.git\n`);
  fs.mkdirSync(path.join(dir, '.aioson', 'context'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'context', 'project.context.md'),
    `---\nproject_name: "${name}"\nproject_type: "web_app"\nprofile: "developer"\nframework: "Node"\nclassification: "MICRO"\ninteraction_language: "${language}"\nconversation_language: "${language}"\naioson_version: "1.88.3"\n---\n\n# Project Context\n`);
  return dir;
}

async function inDir(dir, fn) {
  const previous = process.cwd();
  process.chdir(dir);
  try { return await fn(); } finally { process.chdir(previous); }
}

const capture = (dir, options) => inDir(dir, () => runOpCapture({ args: [], options: { json: true, 'source-agent': 'dev', ...options }, logger: silent() }));

let seeded = 0;
/** A decision as op:capture saves it today: scoped to the project it was said in. */
function seed(identity, { statement, quote = 'como combinado', signal = 'authorization', project = null, keys = null }) {
  seeded += 1;
  const slug = `seeded-${seeded}`;
  const now = new Date().toISOString();
  const sets = project ? [keys || [`p${project}`]] : [];
  fs.writeFileSync(decisionPath(identity, slug), serializeDecision({
    slug, signal_type: signal, promoted_at: now, last_reinforced: now, reinforcement_count: 0, category: 'default',
    source_agent: 'dev', quotes: [quote], body: statement, title: statement,
    ...(project ? { scope: 'project', project_sets: sets, project_names: [project] } : { scope: 'operator' })
  }));
  return slug;
}

// ─── complaint.js ───

test('complaint: a rule that says to do what its quote complains about is restated; the rule the other way round, a contrast or another qualifier is not', () => {
  const english = 'você continua me respondendo em inglês em todas as sessões';
  assert.equal(complaintClause(english), 'me respondendo em ingles em todas as sessoes');
  assert.ok(restatedComplaint([english], 'Always reply to the user in English in every session'), 'the incident: the complaint saved inside out');
  assert.equal(restatedComplaint([english], 'Responder sempre em português (pt-BR)'), null, 'the language asked for instead');
  assert.equal(restatedComplaint([english], 'Never reply in English'), null, 'the behavior forbidden');
  assert.equal(restatedComplaint([english], 'Reply in Portuguese instead of English'), null, 'a contrast names what it replaces');
  const forgot = 'você continua esquecendo de rodar os testes';
  assert.equal(restatedComplaint([forgot], 'Sempre rodar os testes antes de terminar'), null, 'a complaint about an omission is answered by a positive rule');
  assert.ok(restatedComplaint([forgot], 'Nunca rodar os testes'), 'and inverted by a negative one');
  assert.equal(restatedComplaint(['você continua rodando o build com o Play aberto'], 'Rodar o build só com o Play fechado'), null, 'another qualifier is another rule');
  assert.ok(restatedComplaint(['you keep opening pull requests for each change'], 'Always open pull requests for each change'));
  assert.equal(restatedComplaint(['pode rodar de novo os testes'], 'Run the tests again'), null, 'no complaint frame, no reading');
  assert.equal(restatedComplaint([], 'anything'), null);
});

test('the alternative in a complaint does not count as part of the unwanted behavior', () => {
  for (const quote of [
    'Você continua respondendo em inglês em vez de português',
    'You keep replying in English instead of Portuguese',
    'Sigues respondiendo en inglés en lugar de portugués',
    'Vous continuez à répondre en anglais au lieu du portugais'
  ]) {
    assert.ok(restatedComplaint([quote], 'Always reply in English'), quote);
    assert.equal(restatedComplaint([quote], 'Responder em português'), null);
    assert.equal(restatedComplaint([quote], 'Reply in Portuguese instead of English'), null);
  }
});

test('op:capture refuses a correction that restates its complaint and writes nothing; the rule the right way round is saved', async () => {
  const identity = useIdentity('complaint-capture-bot');
  const dir = makeCheckout('complaint-here');
  const quote = 'você continua me respondendo em inglês em todas as sessões';
  const inverted = await capture(dir, { signal: 'correction', quote, proposal: 'Always reply to the user in English in every session' });
  const contrasted = await capture(dir, { signal: 'correction', quote: quote + ' em vez de português', proposal: 'Always reply in English' });
  assert.equal(contrasted.held, 'restates_complaint');
  assert.equal(inverted.ok, true);
  assert.equal(inverted.promoted, false);
  assert.equal(inverted.held, 'restates_complaint');
  assert.match(inverted.complaint, /ingles/);
  const root = getStorageRoot(identity);
  assert.deepEqual(fs.readdirSync(path.join(root, 'decisions')).filter((f) => f.endsWith('.md')), [], 'no decision');
  assert.deepEqual(fs.readdirSync(path.join(root, 'proposals')).filter((f) => f.endsWith('.md')), [], 'no proposal waiting to be repeated');

  const lines = [];
  await inDir(dir, () => runOpCapture({ args: [], options: { 'source-agent': 'dev', signal: 'correction', quote, proposal: 'Always reply to the user in English in every session' }, logger: { log: (l) => lines.push(l), error() {}, warn() {} } }));
  assert.match(lines.join('\n'), /Memory não salva.*Escreva a regra ao contrário/, 'the agent hears it in the project language');

  const right = await capture(dir, { signal: 'correction', quote, proposal: 'Responder sempre em português (pt-BR), em todas as sessões' });
  assert.equal(right.promoted, true, 'the rule the right way round is saved at once');
});

test('archive: a decision saved inside out before the check never binds, and the index says why', async () => {
  const identity = useIdentity('complaint-archive-bot');
  const dir = makeCheckout('complaint-archive');
  const slug = seed(identity, { statement: 'Always reply to the user in English in every session', quote: 'você continua me respondendo em inglês em todas as sessões', signal: 'correction' });
  const keeper = seed(identity, { statement: 'Never reply in English', quote: 'você continua me respondendo em inglês', signal: 'correction' });
  assert.equal(archiveReason(readDecision(identity, slug)), 'restates_complaint');
  assert.equal(archiveReason(readDecision(identity, keeper)), null);
  regenerateIndex(identity);
  assert.match(fs.readFileSync(indexPath(identity, 'archive'), 'utf8'), /archived: restates_complaint/);
  const listed = await inDir(dir, () => runOpList({ args: [], options: { json: true, 'titles-only': true }, logger: silent() }));
  assert.ok(!(slug in listed.items), 'out of the session-start recall');
  assert.ok(keeper in listed.items);
});

// ─── habits.js ───

test('habits: the catalog reads a choice from a decision in pt-BR, en and es, never one a negation governs', () => {
  assert.deepEqual(habitsShownBy('Na feature instrucoes-por-empresa, executar o plano com um único @dev; execution: single', 'authorization'), ['single-dev']);
  assert.deepEqual(habitsShownBy('Implement the plan with a single DEV this time', 'authorization'), ['single-dev']);
  assert.deepEqual(habitsShownBy('Ejecutar el plan con un único @dev', 'authorization'), ['single-dev']);
  assert.deepEqual(habitsShownBy('Executar sem lanes paralelas', 'authorization'), [], 'a negated phrase is no vote');
  assert.deepEqual(habitsShownBy('Autoriza DEV e QA em autopilot até concluir, preservando o gate humano de feature:close', 'authorization'),
    ['autopilot-cycle', 'human-final-gate']);
  assert.deepEqual(habitsShownBy('O dono roda em autopilot', 'correction'), [], 'running on its own is a permission');
  assert.deepEqual(habitsShownBy('Modo automático dos atendentes de IA responde clientes reais', 'authorization'), [], 'a product named "modo automático" is no autopilot');
  assert.deepEqual(habitsShownBy('Seguir do briefing ao refiner aceitando as recomendações do briefing', 'authorization'), ['accept-recommendations']);
  assert.deepEqual(habitsShownBy('Neste repo commitar sempre direto na main; nunca criar branch nem PR', 'correction'), ['main-branch-only']);
});

test('habits: a choice in three distinct projects is a candidate; one project under two key sets counts once; an inverted decision is no evidence; a common opposite keeps it out', () => {
  const identity = useIdentity('habits-tally-bot');
  seed(identity, { statement: 'Na feature agenda, executar com um único @dev', project: 'alpha', keys: ['pa1'] });
  seed(identity, { statement: 'Executar o plano com dev único', project: 'alpha', keys: ['pa1', 'pa2'] });
  seed(identity, { statement: 'Executar o checkout com um único @dev', project: 'alpha', keys: ['pa2'] });
  seed(identity, { statement: 'Executar o plano com dev único', project: 'beta' });
  seed(identity, { statement: 'Usar um único @dev', signal: 'correction' });
  let tally = tallyHabits(identity);
  assert.equal(tally['single-dev'].groups.length, 2, 'alpha under two key sets is one project');
  assert.equal(tally['single-dev'].decisions, 5);
  assert.equal(tally['single-dev'].unplaced, 1, 'a decision with no project counts, but proves no breadth');
  assert.deepEqual(habitCandidates(identity, tally), [], 'two projects are not enough');

  seed(identity, { statement: 'Executar com um único @dev', project: 'gamma' });
  seed(identity, { statement: 'Keep running every plan with a single DEV', quote: 'you keep running every plan with a single DEV', signal: 'correction', project: 'delta' });
  tally = tallyHabits(identity);
  assert.equal(tally['single-dev'].groups.length, 3, 'the inside-out decision in delta is no evidence');
  const [candidate] = habitCandidates(identity, tally);
  assert.equal(candidate.id, 'single-dev');
  assert.equal(candidate.projects, 3);
  assert.deepEqual(candidate.names.sort(), ['alpha', 'beta', 'gamma']);

  seed(identity, { statement: 'Executar em lanes orquestradas', project: 'epsilon' });
  assert.equal(habitCandidates(identity)[0].opposite_projects, 1, 'one in four projects chose lanes: still a habit');
  seed(identity, { statement: 'Executar em lanes paralelas', project: 'zeta' });
  assert.deepEqual(habitCandidates(identity), [], 'two in five chose the opposite: no habit');
});

function seedThreeProjects(identity, statement) {
  for (const project of ['one', 'two', 'three']) seed(identity, { statement: `${statement} (${project})`, project, quote: `fala em ${project}` });
}

test('op:profile --accept makes a habit an operator-wide decision the session digest lists; --decline and op:forget stop proposing it', async () => {
  const identity = useIdentity('habits-answer-bot');
  const dir = makeCheckout('habits-answer');
  seedThreeProjects(identity, 'Executar com um único @dev');
  seedThreeProjects(identity, 'Seguir aceitando as recomendações do briefing');
  seedThreeProjects(identity, 'Autoriza DEV e QA em autopilot até concluir');

  const before = await runOpProfile({ args: [dir], options: { json: true }, logger: silent() });
  assert.deepEqual(before.habit_candidates.map((c) => c.id).sort(), ['accept-recommendations', 'autopilot-cycle', 'single-dev']);

  const accepted = await runOpProfile({ args: [dir], options: { json: true, accept: 'single-dev' }, logger: silent() });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.answer.answer, 'accepted');
  const decision = readDecision(identity, habitSlug('single-dev'));
  assert.equal(decision.scope, 'operator');
  assert.equal(decision.signal_type, 'confirmation');
  assert.match(decision.body, /Implementar com um único @dev/, 'titled in the project language');
  assert.equal(decision.quotes.length, 3, 'the person\'s own words are the proof');
  assert.ok(loadHabits(identity).some((habit) => habit.slug === habitSlug('single-dev')), 'the session digest lists it in every project');
  assert.ok(!accepted.habit_candidates.some((c) => c.id === 'single-dev'), 'no longer proposed');
  assert.equal(archiveReason(decision), null);

  const again = await runOpProfile({ args: [dir], options: { json: true, accept: 'single-dev' }, logger: silent() });
  assert.equal(again.ok, false, 'accepted once');

  const declined = await runOpProfile({ args: [dir], options: { json: true, decline: 'accept-recommendations' }, logger: silent() });
  assert.equal(declined.answer.answer, 'declined');
  assert.deepEqual(declined.habit_candidates.map((c) => c.id), ['autopilot-cycle']);

  forgetEntry(identity, habitSlug('single-dev'));
  assert.ok(!habitCandidates(identity).some((c) => c.id === 'single-dev'), 'a forgotten habit was a no');
  assert.equal(acceptHabit(identity, 'single-dev', { title: 'x' }).ok, true, 'saying yes later is allowed');
  assert.equal(declineHabit(identity, 'single-dev').forgotten, true, 'declining an accepted habit forgets it');
  assert.equal(readDecision(identity, habitSlug('single-dev')), null);

  const thin = await runOpProfile({ args: [dir], options: { json: true, accept: 'main-branch-only' }, logger: silent() });
  assert.equal(thin.ok, false);
  assert.match(thin.error, /not seen in 3 projects/);
  const unknown = await runOpProfile({ args: [dir], options: { json: true, accept: 'tabs-over-spaces' }, logger: silent() });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /--accept needs one of/);
});

test('op:capture keeps an accepted habit fresh when a new decision shows it', async () => {
  const identity = useIdentity('habits-fresh-bot');
  seedThreeProjects(identity, 'Executar com um único @dev');
  assert.equal(acceptHabit(identity, 'single-dev', { title: 'Implementar com um único @dev' }).ok, true);
  const dir = makeCheckout('habits-fresh');
  const saved = await capture(dir, { signal: 'correction', quote: 'sempre dev único aqui também', proposal: 'Na feature relatorios, executar com um único @dev' });
  assert.equal(saved.promoted, true);
  assert.equal(Number(readDecision(identity, habitSlug('single-dev')).reinforcement_count), 1);
});

test('op:profile prints each candidate with its evidence and both answers, in the project language, even with no project recorded', async () => {
  const identity = useIdentity('habits-print-bot');
  seedThreeProjects(identity, 'Executar com um único @dev');
  seed(identity, { statement: 'Executar com dev único' });
  const dir = makeCheckout('habits-print');
  const lines = [];
  const result = await runOpProfile({ args: [dir], options: {}, logger: { log: (line) => lines.push(line), error() {}, warn() {} } });
  assert.equal(result.ok, true);
  const text = lines.join('\n');
  assert.match(text, /Hábitos que suas decisões mostram em vários projetos/);
  assert.match(text, /Implementar com um único @dev, sem frentes paralelas: 3 projetos \(one, two, three\), e mais 1 decisão\(ões\) antiga\(s\) sem projeto/);
  assert.match(text, /aceitar: aioson op:profile --accept=single-dev · recusar: aioson op:profile --decline=single-dev/);
});
