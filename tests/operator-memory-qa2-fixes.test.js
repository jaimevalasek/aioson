'use strict';

/**
 * A second review of the habit catalog and the complaint guard, after the
 * first one fixed them for the shapes it had in hand:
 * - the complaint guard asked for a gerund after the frame, so "você continua
 *   em inglês" and "you're still in English" were saved inside out again, and
 *   stored ones came back to the recall; "you still haven't…" and "continua
 *   sendo o responsável por…" were still refused as complaints;
 * - an English "no parallel lanes…" voted for lanes whenever the sentence held
 *   a word that is also Portuguese ("do"), "don't stop until it passes" lost
 *   its vote, and prohibitions said without a negation word before the phrase
 *   ("nada de", "chega de", "…não devem ser usadas", "instead of…") still voted;
 * - a permission said again after its exclusion counted as a reinforcement of
 *   the exclusion; a decision saved as UTF-16 vanished; a forgotten decision
 *   whose slug ended like a habit's refused the habit.
 * The two corpora carry both polarities: a one-sided fix fails one of them.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-om-qa2-fixes-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
process.env.AIOSON_OPERATOR_ID = 'qa2-fixes-bot';
delete process.env.AIOSON_OPERATOR_MEMORY;

const { restatedComplaint } = require('../src/operator-memory/complaint');
const habits = require('../src/operator-memory/habits');
const { archiveReason } = require('../src/operator-memory/archive');
const { readDecision, serializeDecision, decisionPath, forgetEntry, reinforceDecision } = require('../src/operator-memory/decision');
const { proposalPath } = require('../src/operator-memory/proposal');
const { ensureStorageTree, getStorageRoot } = require('../src/operator-memory/storage');
const { runOpCapture } = require('../src/commands/op-capture');
const { runOpProfile } = require('../src/commands/op-profile');

const { habitsShownBy, tallyHabits, habitCandidates, acceptHabit, habitSlug, forgottenHabitId } = habits;
const silent = () => ({ log: () => {}, error: () => {}, warn: () => {} });

function useIdentity(identity) {
  process.env.AIOSON_OPERATOR_ID = identity;
  ensureStorageTree(identity);
  return identity;
}

function makeCheckout(name, language = 'pt-BR') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aioson-qa2-fixes-${name}-`));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/acme/${name}.git\n`);
  fs.mkdirSync(path.join(dir, '.aioson', 'context'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'context', 'project.context.md'),
    `---\nproject_name: "${name}"\nproject_type: "web_app"\nprofile: "developer"\nframework: "Node"\nclassification: "MICRO"\ninteraction_language: "${language}"\nconversation_language: "${language}"\naioson_version: "1.94.0"\n---\n\n# Project Context\n`);
  return dir;
}

async function inDir(dir, fn) {
  const previous = process.cwd();
  process.chdir(dir);
  try { return await fn(); } finally { process.chdir(previous); }
}

const capture = (dir, options, logger = silent()) => inDir(dir, () => runOpCapture({ args: [], options: { 'source-agent': 'dev', ...options }, logger }));
const captureJson = (dir, options) => capture(dir, { json: true, ...options });

let seeded = 0;
/** A decision as op:capture saves it today: scoped to the project it was said in. */
function decisionText({ slug, statement, quote = 'como combinado', signal = 'authorization', project = null }) {
  const now = new Date().toISOString();
  return serializeDecision({
    slug, signal_type: signal, promoted_at: now, last_reinforced: now, reinforcement_count: 0, category: 'default',
    source_agent: 'dev', quotes: [quote], body: statement, title: statement,
    ...(project ? { scope: 'project', project_sets: [[`p${project}`]], project_names: [project] } : { scope: 'operator' })
  });
}

function seed(identity, fields) {
  seeded += 1;
  const slug = fields.slug || `seeded-${seeded}`;
  fs.writeFileSync(decisionPath(identity, slug), decisionText({ ...fields, slug }));
  return slug;
}

function seedProjects(identity, statement, projects, extra = {}) {
  for (const project of projects) seed(identity, { statement: `${statement} (${project})`, project, ...extra });
}

// ─── 1. the complaint guard, both ways ───

const REFUSE = 'refuse';
const SAVE = 'save';
// [the person's words, the rule the agent proposes, what must happen to the rule]
const COMPLAINT_CORPUS = [
  // A complaint said back as the rule: never saved.
  ['você continua me respondendo em inglês', 'Always reply in English', REFUSE],
  ['você continua em inglês', 'Always reply in English', REFUSE],
  ['você continua em inglês, responda em português', 'Reply in English', REFUSE],
  ['você continua com respostas em inglês', 'Responder em inglês', REFUSE],
  ['você continua sem rodar os testes antes do commit', 'Sem rodar os testes antes do commit', REFUSE],
  ['você insiste no inglês', 'Responder em inglês', REFUSE],
  ['você ainda continua a responder em inglês', 'Responder sempre em inglês', REFUSE],
  ["you're still in English", 'Reply in English', REFUSE],
  ['you are still on English, I asked for Portuguese', 'Reply in English', REFUSE],
  ['you keep on with English answers', 'Answer in English', REFUSE],
  ['You keep answering in English', 'Answer in English', REFUSE],
  ['you still answer in English', 'Always answer in English', REFUSE],
  ['sigues en inglés', 'Responder siempre en inglés', REFUSE],
  ["you still haven't switched to Portuguese", "Don't switch to Portuguese", REFUSE],
  // An instruction, a duty, a permission still held, or the complaint answered the right way round: saved.
  ['você continua em inglês, responda em português', 'Responder em português', SAVE],
  ['você continua sem rodar os testes antes do commit', 'Rodar os testes antes do commit', SAVE],
  ['you still need to run the migrations before seeding', 'Run the migrations before seeding', SAVE],
  ['you still have to reply in English', 'Always reply in English', SAVE],
  ['you still must answer in Portuguese', 'Answer in Portuguese', SAVE],
  ["you still haven't switched to Portuguese", 'Reply in Portuguese', SAVE],
  ["you still haven't answered me in Portuguese", 'Always answer in Portuguese', SAVE],
  ['you still owe me the answer in Portuguese', 'Answer in Portuguese', SAVE],
  ['você continua responsável por rodar o lint antes do commit', 'Rodar o lint antes do commit', SAVE],
  ['você continua sendo responsável por rodar o lint antes do commit', 'Continua responsável por rodar o lint antes do commit', SAVE],
  ['você continua sendo o responsável por responder em português', 'Responder em português', SAVE],
  ['você continua tendo que responder em português', 'Responder em português', SAVE],
  ['você continua com acesso de escrita ao repositório', 'Acesso de escrita ao repositório', SAVE],
  ['você continua sem permissão para publicar no npm', 'Sem permissão para publicar no npm', SAVE],
  ["you're still in charge of the release notes", 'Stay in charge of the release notes', SAVE],
  ['you are still allowed to push to main', 'Pushing to main is allowed', SAVE],
  ['you keep needing my approval before publishing', 'Needing approval before publishing', SAVE],
  ['you keep ownership of the changelog', 'Keep ownership of the changelog', SAVE],
  ['Novamente em português', 'Responder em português', SAVE],
  ['por favor, você continua em português', 'Responder em português', SAVE]
];

test('complaint guard corpus: a complaint is refused in every form it takes, and an instruction or the right rule is saved', () => {
  const tally = { [REFUSE]: 0, [SAVE]: 0 };
  for (const [quote, rule, expected] of COMPLAINT_CORPUS) {
    const verdict = restatedComplaint([quote], rule) ? REFUSE : SAVE;
    assert.equal(verdict, expected, `"${quote}" → "${rule}"`);
    tally[expected] += 1;
  }
  assert.ok(tally[REFUSE] >= 10 && tally[SAVE] >= 10, 'the corpus holds both polarities');
});

test('op:capture holds a complaint that has no gerund, saves the right rule, and a stored inverted one stays out of the recall', async () => {
  const identity = useIdentity('qa2-fixes-complaint');
  const quote = 'você continua em inglês, responda em português';
  const held = await captureJson(makeCheckout('qa2-complaint'), { signal: 'correction', quote, proposal: 'Always reply in English' });
  assert.equal(held.held, 'restates_complaint');
  assert.deepEqual(fs.readdirSync(path.join(getStorageRoot(identity), 'decisions')).filter((f) => f.endsWith('.md')), []);

  const right = await captureJson(makeCheckout('qa2-complaint-right'), { signal: 'correction', quote, proposal: 'Responder em português' });
  assert.equal(right.promoted, true);
  const omission = await captureJson(makeCheckout('qa2-complaint-omission', 'en'), {
    signal: 'correction', quote: "you still haven't switched to Portuguese", proposal: 'Reply in Portuguese'
  });
  assert.equal(omission.promoted, true, 'a complaint about what was not done is answered by doing it');

  // Saved inside out before op:capture checked: the archive tier keeps them from binding.
  for (const [statement, said] of [
    ['Always reply in English', quote],
    ['Reply in English', "you're still in English"],
    ['Sem rodar os testes antes do commit', 'você continua sem rodar os testes antes do commit']
  ]) {
    const slug = seed(identity, { statement, quote: said, signal: 'correction' });
    assert.equal(archiveReason(readDecision(identity, slug)), 'restates_complaint', statement);
  }
  const kept = seed(identity, { statement: 'Reply in Portuguese', quote: "you still haven't switched to Portuguese", signal: 'correction' });
  assert.equal(archiveReason(readDecision(identity, kept)), null, 'a right rule stays in the recall');
});

// ─── 2. the habit vote, both ways ───

// [the decision's statement, its signal, the habits it votes for]
const HABIT_CORPUS = [
  // A choice, however many negation-looking words surround it.
  ['Implementar com um único @dev', 'authorization', ['single-dev']],
  ['Use parallel lanes for the big features', 'authorization', ['parallel-lanes']],
  ['Commit directly on main, no PR needed', 'authorization', ['main-branch-only']],
  ['Work only on main; do not open pull requests', 'correction', ['main-branch-only']],
  ['Não crie branch, trabalhe direto na main', 'correction', ['main-branch-only']],
  ["Don't stop until it passes", 'authorization', ['autopilot-cycle']],
  ['Não pare até o PASS', 'authorization', ['autopilot-cycle']],
  ['Não desligue o autopilot', 'authorization', ['autopilot-cycle']],
  ["Don't forget to commit directly on main", 'correction', ['main-branch-only']],
  ['Não esqueça de commitar direto na main', 'correction', ['main-branch-only']],
  ["Don't hesitate to use parallel lanes", 'authorization', ['parallel-lanes']],
  ['Não deixe de usar lanes paralelas', 'authorization', ['parallel-lanes']],
  ['Nunca deixe de aceitar as recomendações do briefing', 'confirmation', ['accept-recommendations']],
  ['Sem problema usar lanes paralelas', 'authorization', ['parallel-lanes']],
  ['I have no problem with parallel lanes', 'authorization', ['parallel-lanes']],
  ['Commitar direto na main não é problema', 'authorization', ['main-branch-only']],
  ['Pode rodar no autopilot', 'authorization', ['autopilot-cycle']],
  ['Seguir no autopilot', 'authorization', ['autopilot-cycle']],
  ['Rodar DEV e QA no autopilot', 'authorization', ['autopilot-cycle']],
  ['Implementar no esquema de lanes paralelas', 'authorization', ['parallel-lanes']],
  ['Commit directly on main instead of opening a branch', 'correction', ['main-branch-only']],
  ['Um único @dev não dá conta; use lanes paralelas', 'correction', ['parallel-lanes']],
  // A refusal of the habit it names: no vote for it.
  ['No parallel lanes', 'correction', []],
  ['No parallel lanes in this repo, do the phases one at a time', 'correction', []],
  ['Do the work with no parallel lanes', 'correction', []],
  ['We do no parallel lanes here', 'correction', []],
  ['No parallel lanes, see github.com/acme/guide', 'correction', []],
  ['Nada de commitar direto na main', 'correction', []],
  ['Chega de lanes paralelas', 'correction', []],
  ['Deixe de usar lanes paralelas', 'correction', []],
  ['Commit direto na main nunca mais', 'correction', []],
  ['Direto na main não, sempre abra uma branch', 'correction', []],
  ['Lanes paralelas não devem ser usadas neste projeto', 'correction', []],
  ['Parallel lanes should not be used here', 'correction', []],
  ['Please do not under any circumstances commit directly on main', 'correction', []],
  ['Use a branch instead of committing directly on main', 'correction', []],
  ['Em vez de commitar direto na main, abra um PR', 'correction', []],
  ['Não é mais para trabalhar com lanes paralelas', 'correction', []],
  ['Desligue o autopilot nesta feature', 'authorization', []],
  ['Turn off autopilot for this feature', 'authorization', []],
  ['Pare de commitar direto na main', 'correction', []],
  ["Don't stop using a branch; never commit directly on main", 'correction', []]
];

test('habit vote corpus: a choice votes whatever negation-looking words surround it, and a refusal never votes for what it forbids', () => {
  const tally = { votes: 0, refusals: 0 };
  for (const [statement, signal, expected] of HABIT_CORPUS) {
    assert.deepEqual(habitsShownBy(statement, signal), expected, `${signal}: ${statement}`);
    tally[expected.length > 0 ? 'votes' : 'refusals'] += 1;
  }
  assert.ok(tally.votes >= 15 && tally.refusals >= 15, 'the corpus holds both polarities');
});

test('op:profile offers no habit an English "no …" refused, and offers the one a pt-BR "no" sentence chose', async () => {
  const refused = useIdentity('qa2-fixes-english-no');
  seedProjects(refused, 'No parallel lanes in this repo, do the phases one at a time', ['alpha', 'beta', 'gamma'], { signal: 'correction' });
  const dir = makeCheckout('qa2-english-no', 'en');
  const profile = await runOpProfile({ args: [dir], options: { json: true }, logger: silent() });
  assert.deepEqual(profile.habit_candidates, []);
  const accepted = await runOpProfile({ args: [dir], options: { json: true, accept: 'parallel-lanes' }, logger: silent() });
  assert.equal(accepted.ok, false);
  assert.equal(readDecision(refused, habitSlug('parallel-lanes')), null, 'nothing written operator-wide');

  const chosen = useIdentity('qa2-fixes-pt-no');
  seedProjects(chosen, 'Pode rodar no autopilot', ['alpha', 'beta', 'gamma']);
  assert.deepEqual(habitCandidates(chosen).map((candidate) => candidate.id), ['autopilot-cycle']);
});

// ─── 3. a permission against its own exclusion ───

test('op:capture holds a permission said in the words of a standing exclusion, and keeps what an escalated decision was', async () => {
  const identity = useIdentity('qa2-fixes-contradiction');
  const dir = makeCheckout('qa2-contradiction');
  const proposal = 'Commitar direto na main';
  const allowed = await captureJson(dir, { signal: 'authorization', quote: 'pode sempre commitar direto na main', proposal });
  assert.equal(allowed.promoted, true);

  const lines = [];
  const excluded = await capture(dir, { signal: 'exclusion', quote: 'nada de commit direto na main', proposal }, { log: (line) => lines.push(String(line)), error: () => {} });
  assert.equal(excluded.reinforced, true);
  assert.match(lines.join('\n'), /proibição \(exclusion\)/, 'the person reads that it became a prohibition, not that the permission was reinforced');
  assert.equal(readDecision(identity, allowed.slug).signal_type, 'exclusion');
  assert.equal(readDecision(identity, allowed.slug).escalated_from, 'authorization');

  const again = await captureJson(dir, { signal: 'authorization', quote: 'mudei de ideia, pode sempre commitar direto na main', proposal });
  assert.equal(again.held, 'contradicts_exclusion');
  assert.equal(again.reinforced, false);
  const standing = readDecision(identity, allowed.slug);
  assert.equal(standing.signal_type, 'exclusion');
  assert.equal(Number(standing.reinforcement_count), 1, 'the permission is no reinforcement of its exclusion');
  assert.ok(!standing.quotes.some((quote) => quote.includes('mudei de ideia')));
  assert.equal(fs.existsSync(proposalPath(identity, allowed.slug)), false, 'no stray proposal left');

  reinforceDecision(identity, allowed.slug, { quote: 'nada de commit na main' });
  assert.equal(readDecision(identity, allowed.slug).escalated_from, 'authorization', 'kept through later rewrites');

  // An exclusion worded as the rule itself is agreed with, not contradicted.
  const rule = 'Nunca publicar no npm pela CI';
  const ruled = await captureJson(dir, { signal: 'exclusion', quote: 'nunca publique no npm pela CI', proposal: rule });
  assert.equal(ruled.promoted, true);
  const agreed = await captureJson(dir, { signal: 'confirmation', quote: 'isso', proposal: rule });
  assert.equal(agreed.reinforced, true);
  assert.equal(agreed.held, undefined);
});

// ─── 4. a file saved as UTF-16 ───

test('a decision saved as UTF-16, either byte order, is read, tallied and forgotten byte for byte', () => {
  const identity = useIdentity('qa2-fixes-utf16');
  const encode = {
    le: (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
    be: (text) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()])
  };
  const projects = { le: 'one', be: 'two' };
  for (const order of ['le', 'be']) {
    const slug = `utf16-${order}`;
    const text = decisionText({ slug, statement: `Executar com um único @dev (${order})`, project: projects[order] }).replace(/\n/g, '\r\n');
    fs.writeFileSync(decisionPath(identity, slug), encode[order](text));
    const decision = readDecision(identity, slug);
    assert.ok(decision, `${order}: read`);
    assert.equal(decision.signal_type, 'authorization');
    assert.match(decision.body, /um único @dev/);
  }
  seed(identity, { statement: 'Executar com um único @dev (utf8)', project: 'three' });
  assert.equal(tallyHabits(identity)['single-dev'].groups.length, 3, 'both count with the UTF-8 one');

  const bytes = fs.readFileSync(decisionPath(identity, 'utf16-le'));
  const forgotten = forgetEntry(identity, 'utf16-le');
  assert.deepEqual(fs.readFileSync(forgotten.archivedPath), bytes, 'history keeps the file as it was');
});

// ─── 5. a slug that only ends like a habit's ───

test('a forgotten decision whose slug ends like a habit slug is no refusal of the habit', () => {
  const identity = useIdentity('qa2-fixes-suffix');
  seedProjects(identity, 'Executar com um único @dev', ['one', 'two', 'three']);
  seed(identity, { slug: 'review-habit-single-dev', statement: 'Review the habit of a single dev', signal: 'correction' });
  const forgotten = forgetEntry(identity, 'review-habit-single-dev');
  assert.equal(forgottenHabitId(path.basename(forgotten.archivedPath)), null);
  assert.deepEqual(habitCandidates(identity).map((candidate) => candidate.id), ['single-dev'], 'still proposed');

  // The habit itself, forgotten, is a no.
  assert.equal(acceptHabit(identity, 'single-dev', { title: 'Implementar com um único @dev' }).ok, true);
  const habit = forgetEntry(identity, habitSlug('single-dev'));
  assert.equal(forgottenHabitId(path.basename(habit.archivedPath)), 'single-dev');
  assert.deepEqual(habitCandidates(identity), []);
});
