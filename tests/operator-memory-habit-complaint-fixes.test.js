'use strict';

/**
 * A read-only review of the habit catalog and the complaint guard reproduced
 * nine defects; each test here replays one:
 * - a prohibition ("pare de commitar direto na main", "don't use parallel
 *   lanes", an exclusion) counted as a vote for the habit it forbids, and
 *   op:profile offered the inverted habit;
 * - an instruction in a complaint's words ("you still need to…") was refused
 *   as a complaint, and a saved one archived; a rule with "instead of" passed
 *   the guard whatever it said;
 * - a BOM hid decisions from the tally and the digest, and kept a proposal
 *   forever; a correction after a promoted confirmation stayed an aging
 *   confirmation; a habit forgotten with op:forget came back after a year;
 * - "a single dev server" and "sem publicar no npm" read as habits; op:profile
 *   gave the wrong reason and took --accept with --decline.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-om-habit-fixes-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
process.env.AIOSON_OPERATOR_ID = 'habit-fixes-bot';
delete process.env.AIOSON_OPERATOR_MEMORY;

const { restatedComplaint, complaintClause } = require('../src/operator-memory/complaint');
const habits = require('../src/operator-memory/habits');
const { archiveReason } = require('../src/operator-memory/archive');
const { readDecision, serializeDecision, decisionPath, forgetEntry } = require('../src/operator-memory/decision');
const { captureSignal, proposalPath } = require('../src/operator-memory/proposal');
const { sweepStore } = require('../src/operator-memory/housekeeping');
const { ensureStorageTree, getStorageRoot } = require('../src/operator-memory/storage');
const { loadHabits } = require('../src/lib/operator-portfolio');
const { runOpCapture } = require('../src/commands/op-capture');
const { runOpProfile } = require('../src/commands/op-profile');

const { habitsShownBy, tallyHabits, habitCandidates, acceptHabit, habitSlug } = habits;
const DAY_MS = 24 * 60 * 60 * 1000;
const silent = () => ({ log: () => {}, error: () => {}, warn: () => {} });
const BOM = String.fromCharCode(0xfeff);
const bomCrlf = (text) => BOM + text.replace(/\n/g, '\r\n');

function useIdentity(identity) {
  process.env.AIOSON_OPERATOR_ID = identity;
  ensureStorageTree(identity);
  return identity;
}

function makeCheckout(name, language = 'pt-BR') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aioson-habit-fixes-${name}-`));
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
function seed(identity, { statement, quote = 'como combinado', signal = 'authorization', project = null, raw = (text) => text }) {
  seeded += 1;
  const slug = `seeded-${seeded}`;
  const now = new Date().toISOString();
  fs.writeFileSync(decisionPath(identity, slug), raw(serializeDecision({
    slug, signal_type: signal, promoted_at: now, last_reinforced: now, reinforcement_count: 0, category: 'default',
    source_agent: 'dev', quotes: [quote], body: statement, title: statement,
    ...(project ? { scope: 'project', project_sets: [[`p${project}`]], project_names: [project] } : { scope: 'operator' })
  })));
  return slug;
}

function seedProjects(identity, statement, projects, extra = {}) {
  for (const project of projects) seed(identity, { statement: `${statement} (${project})`, project, ...extra });
}

// ─── 1. a prohibition is no vote for what it forbids ───

test('habits: a prohibition in pt-BR, en or es is no vote for the habit it forbids', () => {
  for (const [statement, signal] of [
    ['Pare de commitar direto na main', 'correction'],
    ['Stop committing directly on main', 'correction'],
    ["Don't commit directly on main", 'correction'],
    ['Evite commitar direto na main', 'correction'],
    ['Proibido commitar direto na main', 'exclusion'],
    ['Avoid working directly on main', 'correction'],
    ["Don't use parallel lanes for this feature", 'correction'],
    ['Pare de usar lanes paralelas', 'correction'],
    ['Stop using a single dev for big plans', 'correction'],
    ["Don't accept all the recommendations blindly", 'correction'],
    ['Não é para usar lanes paralelas', 'correction'],
    ['Não quero que você use lanes paralelas', 'correction'],
    ["I don't want you to use parallel lanes", 'correction'],
    ['No parallel lanes for this feature', 'correction'],
    ['Deja de usar lanes paralelas', 'correction'],
    ['Commitar direto na main é proibido', 'correction'],
    ['Committing directly on main is not allowed', 'correction'],
    ['Commitar direto na main', 'exclusion']
  ]) {
    assert.deepEqual(habitsShownBy(statement, signal), [], statement);
  }
});

test('habits: the pt-BR "no" is "in the", a negation reaches only its own clause, and an exclusion votes through a refusal form', () => {
  assert.deepEqual(habitsShownBy('Commitar no repo direto na main', 'authorization'), ['main-branch-only']);
  assert.deepEqual(habitsShownBy('Rodar DEV e QA no autopilot', 'authorization'), ['autopilot-cycle']);
  assert.deepEqual(habitsShownBy('Não precisa perguntar, um único @dev resolve', 'authorization'), ['single-dev']);
  assert.deepEqual(habitsShownBy('Não use lanes paralelas, mas sim um único @dev', 'correction'), ['single-dev']);
  assert.deepEqual(habitsShownBy('Nunca crie branch e commite direto na main', 'correction'), ['main-branch-only']);
  assert.deepEqual(habitsShownBy('Nunca criar branch', 'exclusion'), ['main-branch-only'], '"never a branch" is working on main');
  assert.deepEqual(habitsShownBy('Never open a feature branch, commit directly on main', 'exclusion'), ['main-branch-only']);
});

test('op:profile offers no habit the person forbade, refusals of the opposite do not count against a habit, and a prohibition never keeps an accepted habit fresh', async () => {
  const identity = useIdentity('habit-fixes-inverted');
  seed(identity, { statement: 'Pare de commitar direto na main; abrir uma branch por feature', signal: 'correction', project: 'alpha' });
  seed(identity, { statement: 'Stop committing directly on main, always open a PR', signal: 'correction', project: 'beta' });
  seed(identity, { statement: "Don't commit directly on main", signal: 'exclusion', project: 'gamma' });
  const dir = makeCheckout('habit-fixes-inverted');
  const profile = await runOpProfile({ args: [dir], options: { json: true }, logger: silent() });
  assert.deepEqual(profile.habit_candidates, []);
  const accepted = await runOpProfile({ args: [dir], options: { json: true, accept: 'main-branch-only' }, logger: silent() });
  assert.equal(accepted.ok, false);
  assert.equal(readDecision(identity, habitSlug('main-branch-only')), null, 'nothing written operator-wide');

  const single = useIdentity('habit-fixes-opposite');
  seedProjects(single, 'Executar com um único @dev', ['one', 'two', 'three']);
  seed(single, { statement: 'Pare de usar lanes paralelas nesta feature', signal: 'correction', project: 'one' });
  seed(single, { statement: 'Pare de usar lanes paralelas nesta feature', signal: 'correction', project: 'two' });
  assert.equal(tallyHabits(single)['parallel-lanes'], undefined, 'refusing lanes is no vote for lanes');
  assert.deepEqual(habitCandidates(single).map((c) => [c.id, c.opposite_projects]), [['single-dev', 0]]);

  const main = useIdentity('habit-fixes-evidence');
  seedProjects(main, 'Commitar direto na main', ['one', 'two', 'three']);
  assert.equal(acceptHabit(main, 'main-branch-only', { title: 'Trabalhar direto na main' }).ok, true);
  const forbid = await capture(makeCheckout('habit-fixes-evidence'), { signal: 'correction', quote: 'para de commitar direto na main', proposal: 'Pare de commitar direto na main neste repo' });
  assert.equal(forbid.promoted, true);
  const habit = readDecision(main, habitSlug('main-branch-only'));
  assert.equal(Number(habit.reinforcement_count), 0, 'the prohibition is no evidence for the habit');
  assert.ok(!habit.quotes.includes('para de commitar direto na main'));
});

// ─── 2. an instruction is no complaint ───

test('complaint: an obligation in a complaint\'s words is an instruction; the rule is saved and never archived', async () => {
  for (const [quote, rule] of [
    ['you still need to run the migrations before seeding', 'Run the migrations before seeding'],
    ['you are still supposed to write the tests first', 'Write the tests first'],
    ['from now on you keep the changelog updated on every release', 'Keep the changelog updated on every release'],
    ['from now on you keep running the linter before commits', 'Keep running the linter before commits'],
    ['você continua responsável por rodar o lint antes do commit', 'Rodar o lint antes do commit'],
    ['you keep everything in one file', 'Keep everything in one file'],
    ['Continua usando npm', 'Continuar usando npm']
  ]) {
    assert.equal(restatedComplaint([quote], rule), null, quote);
  }
  const identity = useIdentity('habit-fixes-instruction');
  const saved = await capture(makeCheckout('habit-fixes-instruction', 'en'), {
    signal: 'correction', quote: 'you still need to run the migrations before seeding', proposal: 'Run the migrations before seeding'
  });
  assert.equal(saved.promoted, true);
  assert.equal(saved.held, undefined);
  const slug = seed(identity, { statement: 'Write the tests first', quote: 'you are still supposed to write the tests first', signal: 'correction', project: 'x' });
  assert.equal(archiveReason(readDecision(identity, slug)), null, 'a right rule stays in the recall');
});

// ─── 3. a contrast passes only mirrored ───

test('complaint: a rule with "instead of" or ", not" is refused when it asks for what the complaint was about', async () => {
  const quote = 'você continua me respondendo em inglês em vez de português';
  assert.ok(restatedComplaint([quote], 'Reply in English instead of Portuguese'));
  assert.ok(restatedComplaint([quote], 'Always answer in English rather than Portuguese'));
  assert.ok(restatedComplaint([quote], 'Reply in English, not Portuguese'));
  assert.ok(restatedComplaint(['you keep replying in English instead of Portuguese'], 'Reply in English instead of Portuguese'), 'the complaint copied word for word');
  assert.equal(restatedComplaint([quote], 'Reply in Portuguese instead of English'), null, 'the mirrored contrast');
  assert.equal(restatedComplaint([quote], 'Reply in Portuguese, not English'), null);
  assert.equal(restatedComplaint([quote], 'Em vez de inglês, responder em português'), null, 'a rule opening with the contrast');

  const identity = useIdentity('habit-fixes-contrast');
  const held = await capture(makeCheckout('habit-fixes-contrast'), { signal: 'correction', quote, proposal: 'Reply in English instead of Portuguese' });
  assert.equal(held.held, 'restates_complaint');
  assert.deepEqual(fs.readdirSync(path.join(getStorageRoot(identity), 'decisions')).filter((f) => f.endsWith('.md')), []);
});

// ─── 4. a BOM hides nothing ───

test('a BOM or CRLF never hides a decision from the tally, a habit from the digest, nor a proposal from expiry', () => {
  const identity = useIdentity('habit-fixes-bom');
  seedProjects(identity, 'Executar com um único @dev', ['one', 'two', 'three'], { raw: bomCrlf });
  assert.equal(tallyHabits(identity)['single-dev'].groups.length, 3);

  assert.equal(acceptHabit(identity, 'single-dev', { title: 'Implementar com um único @dev' }).ok, true);
  const file = decisionPath(identity, habitSlug('single-dev'));
  fs.writeFileSync(file, bomCrlf(fs.readFileSync(file, 'utf8')));
  assert.ok(loadHabits(identity).some((habit) => habit.slug === habitSlug('single-dev')), 'still listed in every project');

  captureSignal({ identity, slug: 'old-bom-proposal', signal_type: 'confirmation', quote: 'isso', proposal: 'Use pnpm', source_agent: 'dev' });
  const pfile = proposalPath(identity, 'old-bom-proposal');
  fs.writeFileSync(pfile, bomCrlf(fs.readFileSync(pfile, 'utf8')));
  const swept = sweepStore(identity, { now: Date.now() + 120 * DAY_MS, force: true });
  assert.deepEqual(swept.expired, ['old-bom-proposal']);

  seedProjects(identity, 'Seguir aceitando as recomendações do briefing', ['one', 'two', 'three']);
  habits.declineHabit(identity, 'accept-recommendations');
  const stateFile = path.join(getStorageRoot(identity), '_habits.json');
  fs.writeFileSync(stateFile, BOM + fs.readFileSync(stateFile, 'utf8'));
  assert.ok(!habitCandidates(identity).some((c) => c.id === 'accept-recommendations'), 'a "no" saved back with a BOM is still a no');
});

// ─── 5. a correction after a promoted confirmation is a prohibition ───

test('op:capture makes a promoted confirmation a prohibition when the same words come back as a correction', async () => {
  const identity = useIdentity('habit-fixes-escalate');
  const dir = makeCheckout('habit-fixes-escalate');
  const say = (signal, quote) => capture(dir, { signal, quote, proposal: 'Use pnpm in this repository' });
  await say('confirmation', 'isso, pnpm');
  const promoted = await say('confirmation', 'isso mesmo');
  assert.equal(promoted.promoted, true);
  const corrected = await say('correction', 'nao use npm, use pnpm');
  assert.equal(corrected.reinforced, true);
  assert.equal(corrected.signal_type, 'correction');
  const decision = readDecision(identity, promoted.slug);
  assert.equal(decision.signal_type, 'correction');
  assert.equal(archiveReason(decision, Date.now() + 400 * DAY_MS), null, 'a prohibition never ages out');
  const again = await say('confirmation', 'isso');
  assert.equal(again.signal_type, undefined, 'never downgraded');
  assert.equal(readDecision(identity, promoted.slug).signal_type, 'correction');
});

// ─── 6. op:forget's "no" outlives history/ ───

test('a habit forgotten with op:forget stays a no after the sweep deletes its history file', () => {
  const identity = useIdentity('habit-fixes-forget');
  seedProjects(identity, 'Executar com um único @dev', ['one', 'two', 'three']);
  assert.equal(acceptHabit(identity, 'single-dev', { title: 'Implementar com um único @dev' }).ok, true);
  forgetEntry(identity, habitSlug('single-dev'));
  assert.deepEqual(habitCandidates(identity), []);
  const swept = sweepStore(identity, { now: Date.now() + 366 * DAY_MS, force: true });
  assert.equal(swept.history_removed, 1);
  assert.deepEqual(fs.readdirSync(path.join(getStorageRoot(identity), 'history')), []);
  assert.deepEqual(habitCandidates(identity), [], 'the person said no');
  const state = JSON.parse(fs.readFileSync(path.join(getStorageRoot(identity), '_habits.json'), 'utf8'));
  assert.ok(state.declined['single-dev']);
  assert.equal(acceptHabit(identity, 'single-dev', { title: 'x' }).ok, true, 'saying yes later is still allowed');
});

test('the sweep records no refusal for a habit accepted again after it was forgotten', () => {
  const identity = useIdentity('habit-fixes-reaccepted');
  seedProjects(identity, 'Executar com um único @dev', ['one', 'two', 'three']);
  acceptHabit(identity, 'single-dev', { title: 'x' });
  forgetEntry(identity, habitSlug('single-dev'));
  assert.equal(acceptHabit(identity, 'single-dev', { title: 'x' }).ok, true);
  sweepStore(identity, { now: Date.now() + 366 * DAY_MS, force: true });
  assert.ok(readDecision(identity, habitSlug('single-dev')));
  assert.equal(fs.existsSync(path.join(getStorageRoot(identity), '_habits.json')), false);
});

// ─── 7. catalog misfires ───

test('habits: a dev server, a senior dev and a one-time "without deploying" are no habit', () => {
  for (const [statement, signal] of [
    ['Use a single dev server for the frontend and the API', 'authorization'],
    ['Revisar o PR com um dev sênior antes do merge', 'correction'],
    ['Run the e2e suite locally without deploying', 'confirmation'],
    ['Gerar o build de teste sem publicar no npm', 'correction'],
    ['Executar a migração sem deploy em produção', 'correction']
  ]) {
    assert.deepEqual(habitsShownBy(statement, signal), [], statement);
  }
  assert.deepEqual(habitsShownBy('Executar com um @dev', 'authorization'), ['single-dev']);
  assert.deepEqual(habitsShownBy('Rodar em autopilot, sem feature:close', 'authorization'), ['autopilot-cycle', 'human-final-gate']);
});

// ─── 8. op:profile's answer ───

test('op:profile says the opposite is too common when it is, and refuses --accept with --decline', async () => {
  const identity = useIdentity('habit-fixes-answer');
  seedProjects(identity, 'Executar com um único @dev', ['one', 'two', 'three', 'four']);
  seedProjects(identity, 'Executar em lanes paralelas', ['five', 'six']);
  const dir = makeCheckout('habit-fixes-answer');
  const refused = await runOpProfile({ args: [dir], options: { json: true, accept: 'single-dev' }, logger: silent() });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /opposite choice \(parallel-lanes\) shows in 2 of the 6 projects/);
  assert.doesNotMatch(refused.error, /not seen in/);
  const both = await runOpProfile({ args: [dir], options: { json: true, accept: 'single-dev', decline: 'single-dev' }, logger: silent() });
  assert.equal(both.ok, false);
  assert.match(both.error, /--accept and --decline cannot be used together/);
  assert.equal(readDecision(identity, habitSlug('single-dev')), null);
  assert.equal(fs.existsSync(path.join(getStorageRoot(identity), '_habits.json')), false, 'no answer written');
});

// ─── 9. complaint families ───

test('complaint: "ainda", a sentence opening with "de novo", the pt-BR "mais", a Spanish enclitic and the French "mais"', () => {
  assert.ok(restatedComplaint(['ainda continua respondendo em inglês'], 'Always reply to the user in English'));
  assert.ok(restatedComplaint(['De novo respondendo em inglês!'], 'Always reply to the user in English'));
  assert.equal(complaintClause('rode de novo testando a API'), null, '"de novo" after a verb is an instruction');
  assert.equal(complaintClause('você continua criando mais arquivos de teste do que precisa'), 'criando mais arquivos de teste do que precisa');
  assert.ok(restatedComplaint(['você continua criando mais arquivos de teste do que precisa'], 'Criar mais arquivos de teste do que precisa'));
  assert.ok(restatedComplaint(['sigues respondiéndome en inglés'], 'Always reply in English'));
  assert.ok(restatedComplaint(['Vous continuez à répondre en anglais mais je veux du portugais'], 'Always reply in English'));
  assert.ok(restatedComplaint(['you still reply in English'], 'Always reply in English'), 'the habitual form');
  assert.equal(restatedComplaint(['you still have to reply in English'], 'Always reply in English'), null, 'an obligation');
});
