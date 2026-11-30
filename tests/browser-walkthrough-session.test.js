'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { normalizeScript, runWalkthrough } = require('../src/lib/browser-walkthrough');
const { isLoopbackUrl } = require('../src/lib/browser-walkthrough/scenario');
const { saveSessionState } = require('../src/lib/browser-walkthrough/session-state');
const { containmentArgs, containmentFailure, startRefusalProxy } = require('../src/lib/browser-walkthrough/refusal-proxy');
const { openBrowser } = require('../src/lib/browser-session');
const { runBrowserRun } = require('../src/commands/browser-run');
const { ensureProjectGitignorePolicy } = require('../src/installer');

const SECRET = 'hunter2-seeded-secret';
const STATE = '.aioson/runtime/browser-state/owner.json';
const fastClock = { now: () => Date.now(), wait: async () => {} };

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-walk-session-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function fakePage({ url = 'http://127.0.0.1:4100/login', aria = '- main', elements = {}, onFill = null } = {}) {
  const listeners = {};
  const trace = [];
  const state = { url };
  const locator = (key) => {
    const api = {
      fill: async (value) => {
        trace.push(`fill:${key}`);
        state.filled = value;
        if (onFill) await onFill(value, page);
      },
      pressSequentially: async (value) => { trace.push(`type:${key}`); state.filled = value; },
      click: async () => { trace.push(`click:${key}`); },
      isVisible: async () => Boolean(elements[key]),
      textContent: async () => (elements[key] ? elements[key].text || '' : null),
      allTextContents: async () => (elements[key] ? [elements[key].text || ''] : []),
      count: async () => (elements[key] ? 1 : 0),
      waitFor: async () => {},
      first: () => api,
      last: () => api,
      nth: () => api,
      ariaSnapshot: async () => aria
    };
    return api;
  };
  const page = {
    trace,
    state,
    emit: (event, payload) => { for (const fn of listeners[event] || []) fn(payload); },
    on: (event, fn) => { (listeners[event] = listeners[event] || []).push(fn); },
    goto: async (target) => { trace.push(`goto:${target}`); state.url = state.redirect || target; },
    reload: async () => {},
    url: () => state.url,
    title: async () => 'App',
    evaluate: async () => '',
    screenshot: async ({ path: file }) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, 'png'); },
    waitForLoadState: async () => {},
    getByRole: (role, options = {}) => locator(`role=${role}${options.name ? `[name=${options.name}]` : ''}`),
    getByText: (text) => locator(`text=${text}`),
    getByLabel: (label) => locator(`label=${label}`),
    getByPlaceholder: (p) => locator(`placeholder=${p}`),
    getByTestId: (id) => locator(`testid=${id}`),
    getByTitle: (title) => locator(`title=${title}`),
    getByAltText: (alt) => locator(`alt=${alt}`),
    locator: (css) => locator(`css=${css}`)
  };
  return page;
}

function opener(page, { storage = { cookies: [{ name: 'sid', value: 'live-cookie-value' }], origins: [] } } = {}) {
  const calls = [];
  const open = async (options) => {
    calls.push(options);
    return { ok: true, mode: 'bundled', label: 'fake', version: '1', context: { storageState: async () => storage }, newPage: async () => page, close: async () => {} };
  };
  open.calls = calls;
  return open;
}

const LOGIN = [
  { do: 'goto', url: '/login' },
  { do: 'fill', target: 'label=Password', value_env: 'E2E_PASSWORD' },
  { do: 'click', target: 'role=button[name="Sign in"]' }
];
const script = (steps = LOGIN, extra = {}) => normalizeScript({ name: 'login', steps, ...extra }).script;
const env = { E2E_PASSWORD: SECRET };

test('value_env is a contract the script checker reads', () => {
  assert.equal(normalizeScript({ steps: [{ do: 'fill', target: 'label=A', value_env: 'E2E_A' }] }).ok, true);
  assert.equal(normalizeScript({ steps: [{ do: 'type', target: 'label=A', value_env: 'E2E_A' }] }).ok, true);
  assert.match(normalizeScript({ steps: [{ do: 'fill', target: 'label=A' }] }).errors[0], /fill needs `value`/);
  assert.match(normalizeScript({ steps: [{ do: 'fill', target: 'label=A', value: 'x', value_env: 'E2E_A' }] }).errors[0], /`value` or `value_env`, never both/);
  assert.match(normalizeScript({ steps: [{ do: 'fill', target: 'label=A', value_env: 'not a name' }] }).errors[0], /must name an environment variable/);
  assert.match(normalizeScript({ steps: [{ do: 'select', target: 'label=A', value: 'x', value_env: 'E2E_A' }] }).errors[0], /only works on fill and type/);
});

test('loopback means the real host of the url', () => {
  for (const url of ['http://localhost:3000', 'http://127.0.0.1', 'https://localhost/x', 'http://[::1]:3000/', 'http://LOCALHOST:1']) assert.equal(isLoopbackUrl(url), true, url);
  for (const url of ['http://example.com', 'http://localhost@evil.test', 'http://localhost.evil.test', 'http://127.0.0.1.evil.test', 'http://10.0.0.5', 'file:///C:/x.html', 'ftp://localhost', 'about:blank', '/relative', '']) assert.equal(isLoopbackUrl(url), false, url);
});

test('value_env refuses any other host before a page opens', async (t) => {
  const root = await project(t);
  for (const url of ['https://app.example.com', 'http://localhost@evil.test:3000', 'http://192.168.0.10:3000', 'file:///C:/page.html']) {
    const open = opener(fakePage());
    const report = await runWalkthrough({ targetDir: root, script: script(), url, env, open, clock: fastClock, persist: false });
    assert.equal(report.ok, false, url);
    assert.equal(report.error, 'value_env_requires_loopback', url);
    assert.equal(open.calls.length, 0, `${url}: the browser never opened`);
    assert.doesNotMatch(JSON.stringify(report), new RegExp(SECRET));
  }

  const open = opener(fakePage());
  const leaving = script([{ do: 'goto', url: 'https://sso.example.com/login' }, ...LOGIN.slice(1)]);
  assert.equal((await runWalkthrough({ targetDir: root, script: leaving, url: 'http://127.0.0.1:4100', env, open, clock: fastClock, persist: false })).error, 'value_env_requires_loopback');
  assert.equal(open.calls.length, 0, 'a literal goto that leaves the machine counts');

  const inLoop = script([{ do: 'each', items: [1], steps: LOGIN }]);
  assert.equal((await runWalkthrough({ targetDir: root, script: inLoop, url: 'https://app.example.com', env, open, clock: fastClock, persist: false })).error, 'value_env_requires_loopback', 'a loop child counts');

  // A script without value_env runs against any host, as it always did.
  const plain = script([{ do: 'goto', url: '/' }]);
  assert.equal((await runWalkthrough({ targetDir: root, script: plain, url: 'https://app.example.com', env, open, clock: fastClock, persist: false })).ok, true);
});

test('a page that is not on this machine when the field resolves gets nothing typed', async (t) => {
  const root = await project(t);
  const page = fakePage();
  const label = page.getByLabel;
  page.getByLabel = (name) => {
    const locator = label(name);
    locator.waitFor = async () => { page.state.url = 'https://accounts.example.com/signin?client=app'; };
    return locator;
  };
  const report = await runWalkthrough({ targetDir: root, script: script(), url: 'http://127.0.0.1:4100', env, open: opener(page), clock: fastClock, persist: false });
  assert.equal(report.ok, false);
  assert.match(report.steps[1].error, /value_env refused and nothing was typed: the page is on https:\/\/accounts\.example\.com\/signin, not on a loopback host/);
  assert.match(report.steps[1].error, /could not reach accounts\.example\.com/);
  assert.equal(page.state.filled, undefined);
  assert.equal(page.trace.some((line) => line.startsWith('fill:')), false);
});

test('the value reaches the page and no report, artifact, log or error', async (t) => {
  const root = await project(t);
  // The page echoes it everywhere a careless app does: aria tree, console, page text.
  const page = fakePage({
    aria: `- textbox "Password": ${SECRET}`,
    elements: { 'text=Saved': { text: `Saved ${SECRET}` } },
    onFill: (value, p) => {
      p.emit('console', { type: () => 'error', text: () => `login failed for ${value}` });
      p.state.url = `http://127.0.0.1:4100/next?token=${value}`;
    }
  });
  const steps = [
    ...LOGIN,
    { do: 'snapshot' },
    { do: 'expect', target: 'text=Saved', contains: 'Saved' },
    { do: 'expect', text: 'Never there', timeout: 1 }
  ];
  const report = await runWalkthrough({ targetDir: root, script: script(steps, { timeout: 5 }), url: 'http://127.0.0.1:4100', slug: 'orders', env, open: opener(page), clock: fastClock, continueOnFailure: true });

  assert.equal(page.state.filled, SECRET, 'the page got the value');
  assert.match(report.steps[1].detail, /filled label=Password with \(masked\)/);
  assert.match(report.console.samples[0].text, /login failed for \[env\.E2E_PASSWORD\]/);
  assert.equal(report.steps[0].ok, true);
  assert.equal(report.persisted, true);

  const leaks = [];
  const walk = async (dir) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if ((await fs.readFile(file, 'utf8')).includes(SECRET)) leaks.push(file);
    }
  };
  await walk(root);
  assert.deepEqual(leaks, [], 'no file the run wrote holds the value');
  assert.doesNotMatch(JSON.stringify(report), new RegExp(SECRET));
});

test('a fill that throws with the value in its message does not carry it out', async (t) => {
  const root = await project(t);
  const page = fakePage({ onFill: (value) => { throw new Error(`locator.fill("${value}") timed out`); } });
  const report = await runWalkthrough({ targetDir: root, script: script(), url: 'http://127.0.0.1:4100', env, open: opener(page), clock: fastClock, persist: false });
  assert.equal(report.ok, false);
  assert.match(report.steps[1].error, /locator\.fill\("\[env\.E2E_PASSWORD\]"\)/);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(SECRET));
});

test('an unset variable and a value too short to scrub fail the step, and neither is typed', async (t) => {
  const root = await project(t);
  const unset = fakePage();
  const missing = await runWalkthrough({ targetDir: root, script: script(), url: 'http://127.0.0.1:4100', env: {}, open: opener(unset), clock: fastClock, persist: false });
  assert.match(missing.steps[1].error, /value_env E2E_PASSWORD is not set in the environment or the project \.env/);
  assert.equal(unset.state.filled, undefined);

  const short = fakePage();
  const tooShort = await runWalkthrough({ targetDir: root, script: script(), url: 'http://127.0.0.1:4100', env: { E2E_PASSWORD: 'abc' }, open: opener(short), clock: fastClock, persist: false });
  assert.match(tooShort.steps[1].error, /shorter than 4 characters/);
  assert.equal(short.state.filled, undefined);
});

test('a state file is accepted only under .aioson/runtime/', async (t) => {
  const root = await project(t);
  await fs.mkdir(path.join(root, '.aioson/context'), { recursive: true });
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-walk-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  for (const flag of ['state', 'saveState']) {
    for (const file of ['session.json', '.aioson/context/session.json', '.aioson/runtime', '.aioson/runtime/../session.json', '.aioson/runtimes/session.json', path.join(outside, 'session.json')]) {
      const open = opener(fakePage());
      const report = await runWalkthrough({ targetDir: root, script: script([{ do: 'goto', url: '/' }]), url: 'http://127.0.0.1:4100', [flag]: file, env: {}, open, clock: fastClock, persist: false });
      assert.equal(report.error, 'state_path_outside_runtime', `${flag}=${file}`);
      assert.equal(open.calls.length, 0, `${flag}=${file}: refused before the browser`);
      assert.equal(fsSync.existsSync(path.join(root, 'session.json')), false);
    }
  }
});

test('a link under .aioson/runtime/ cannot carry the state file out', async (t) => {
  const root = await project(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-walk-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, '.aioson/runtime'), { recursive: true });
  try {
    await fs.symlink(outside, path.join(root, '.aioson/runtime/link'), 'junction');
  } catch {
    t.skip('this machine does not allow links');
    return;
  }
  const open = opener(fakePage());
  const report = await runWalkthrough({ targetDir: root, script: script([{ do: 'goto', url: '/' }]), url: 'http://127.0.0.1:4100', saveState: '.aioson/runtime/link/session.json', env: {}, open, clock: fastClock, persist: false });
  assert.equal(report.error, 'state_path_outside_runtime');
  assert.equal(open.calls.length, 0);
});

test('--save-state keeps the session of a passing run, and the report holds only the path', async (t) => {
  const root = await project(t);
  const report = await runWalkthrough({ targetDir: root, script: script(), scriptPath: 'walk.json', url: 'http://127.0.0.1:4100', saveState: STATE, slug: 'orders', env, open: opener(fakePage()), clock: fastClock });
  assert.equal(report.ok, true, JSON.stringify(report.steps.filter((step) => !step.ok)));
  assert.deepEqual(report.session_state, { loaded: '', saved: STATE });
  assert.match(await fs.readFile(path.join(root, STATE), 'utf8'), /live-cookie-value/);
  assert.match(report.replay, /--save-state=\.aioson\/runtime\/browser-state\/owner\.json/);

  const written = await fs.readFile(path.join(root, report.report_path), 'utf8');
  assert.doesNotMatch(written, /live-cookie-value/, 'the session stays in its own file');
  const markdown = await fs.readFile(path.join(root, report.markdown_path), 'utf8');
  assert.doesNotMatch(markdown, /live-cookie-value/);
  assert.match(markdown, /- Session saved to: \.aioson\/runtime\/browser-state\/owner\.json/);
});

test('a failed run saves no session', async (t) => {
  const root = await project(t);
  const steps = [{ do: 'goto', url: '/' }, { do: 'expect', text: 'Never there', timeout: 1 }];
  const report = await runWalkthrough({ targetDir: root, script: script(steps, { timeout: 5 }), url: 'http://127.0.0.1:4100', saveState: STATE, env: {}, open: opener(fakePage()), clock: fastClock, persist: false });
  assert.equal(report.ok, false);
  assert.equal(fsSync.existsSync(path.join(root, STATE)), false);
  assert.equal(report.session_state.saved, '');
  assert.match(report.warnings.join('\n'), /session state not saved: the run did not pass/);
});

test('--state starts the run in the saved session, and a bad file is named before the browser', async (t) => {
  const root = await project(t);
  const plain = script([{ do: 'goto', url: '/' }]);
  const run = (open) => runWalkthrough({ targetDir: root, script: plain, url: 'http://127.0.0.1:4100', state: STATE, env: {}, open, clock: fastClock, persist: false });

  const absent = opener(fakePage());
  assert.equal((await run(absent)).error, 'state_not_found');
  assert.equal(absent.calls.length, 0);

  await fs.mkdir(path.dirname(path.join(root, STATE)), { recursive: true });
  await fs.writeFile(path.join(root, STATE), 'not json');
  const broken = opener(fakePage());
  assert.equal((await run(broken)).error, 'state_invalid');
  assert.equal(broken.calls.length, 0);
  await fs.writeFile(path.join(root, STATE), '{"cookies":"x"}');
  assert.equal((await run(opener(fakePage()))).error, 'state_invalid');

  await fs.writeFile(path.join(root, STATE), JSON.stringify({ cookies: [], origins: [] }));
  const good = opener(fakePage());
  const report = await run(good);
  assert.equal(report.ok, true);
  assert.equal(good.calls[0].storageState, path.join(root, STATE));
  assert.deepEqual(report.session_state, { loaded: STATE, saved: '' });
  assert.match(report.replay, /--state=\.aioson\/runtime\/browser-state\/owner\.json/);
});

test('a login wall under --state points at the expired session', async (t) => {
  const root = await project(t);
  await fs.mkdir(path.dirname(path.join(root, STATE)), { recursive: true });
  await fs.writeFile(path.join(root, STATE), JSON.stringify({ cookies: [], origins: [] }));
  const page = fakePage();
  page.state.redirect = 'http://127.0.0.1:4100/login';
  const report = await runWalkthrough({ targetDir: root, script: script([{ do: 'goto', url: '/orders' }]), url: 'http://127.0.0.1:4100', state: STATE, env: {}, open: opener(page), clock: fastClock, persist: false });
  assert.match(report.warnings.join('\n'), /may have expired, so run the login walkthrough with --save-state again/);
});

test('--cdp refuses both state flags, however it was asked for', async (t) => {
  const root = await project(t);
  await fs.mkdir(path.dirname(path.join(root, STATE)), { recursive: true });
  await fs.writeFile(path.join(root, STATE), JSON.stringify({ cookies: [], origins: [] }));
  const plain = script([{ do: 'goto', url: '/' }]);
  const base = { targetDir: root, script: plain, url: 'http://127.0.0.1:4100', clock: fastClock, persist: false };
  for (const [flag, value] of [['state', STATE], ['saveState', STATE]]) {
    for (const how of [{ cdp: '9222', env: {} }, { env: { AIOSON_BROWSER_CDP: '9222' } }, { env: {}, config: { browser: { cdp: '9222' } } }]) {
      const open = opener(fakePage());
      const report = await runWalkthrough({ ...base, ...how, [flag]: value, open });
      assert.equal(report.error, 'state_with_cdp', JSON.stringify(how));
      assert.match(report.hint, /operator's own session/);
      assert.equal(open.calls.length, 0);
    }
  }
  // Without the flags, an attached browser works as it did.
  const open = opener(fakePage());
  assert.equal((await runWalkthrough({ ...base, cdp: '9222', env: {}, open })).ok, true);
  assert.equal(open.calls[0].storageState, undefined);
});

test('the runtime folder is ignored by the installer policy, and a project that tracks it is refused', async (t) => {
  const root = await project(t);
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const plain = script([{ do: 'goto', url: '/' }]);
  const run = () => runWalkthrough({ targetDir: root, script: plain, url: 'http://127.0.0.1:4100', saveState: STATE, env: {}, open: opener(fakePage()), clock: fastClock, persist: false });

  const refused = await run();
  assert.equal(refused.error, 'state_path_not_ignored', 'git would track a session file');
  assert.match(refused.hint, /aioson update/);

  await ensureProjectGitignorePolicy(root);
  assert.match(await fs.readFile(path.join(root, '.aioson', '.gitignore'), 'utf8'), /^\/runtime\/$/m);
  assert.equal((await run()).ok, true);
  assert.equal(fsSync.existsSync(path.join(root, STATE)), true);
  assert.equal(execFileSync('git', ['status', '--short', '--', '.aioson/runtime'], { cwd: root, encoding: 'utf8' }).trim(), '', 'the session file stays out of git');
});

test('browser:run passes the flags and reports a refusal before any browser', async (t) => {
  const root = await project(t);
  await fs.writeFile(path.join(root, 'walk.json'), JSON.stringify({ name: 'walk', url: 'http://127.0.0.1:4100', steps: [{ do: 'goto', url: '/' }] }));
  const errors = [];
  const logger = { log() {}, error: (line) => errors.push(String(line)) };
  const t2 = (key, values = {}) => `${key} ${JSON.stringify(values)}`;
  const outside = await runBrowserRun({ args: [root], options: { script: 'walk.json', 'save-state': 'session.json', json: true }, logger, t: t2 });
  assert.equal(outside.error, 'state_path_outside_runtime');
  assert.equal((await runBrowserRun({ args: [root], options: { script: 'walk.json', state: true, json: true }, logger, t: t2 })).error, 'state_path_missing');
  assert.equal((await runBrowserRun({ args: [root], options: { script: 'walk.json', state: STATE, cdp: '9222', json: true }, logger, t: t2 })).error, 'state_with_cdp');
});

test('the doc keeps the real-account rule and explains the exception', async () => {
  const root = path.resolve(__dirname, '..');
  for (const rel of ['template/.aioson/docs/qa/browser-walkthrough.md', '.aioson/docs/qa/browser-walkthrough.md']) {
    const doc = await fs.readFile(path.join(root, rel), 'utf8');
    assert.match(doc, /For a real account, attach to the operator's signed-in browser with `--cdp` — never script credentials, never read them from chat, config, or source\./);
    assert.match(doc, /## A test account and a reused session/);
    assert.match(doc, /Nothing here applies to a real account/);
  }
  for (const rel of ['template/.aioson/docs/dev/phase-loop.md', '.aioson/docs/dev/phase-loop.md']) {
    assert.match(await fs.readFile(path.join(root, rel), 'utf8'), /A `Runtime` line is a walkthrough under `\.aioson\/qa\/walkthroughs\/\{slug\}\/`/);
  }
  assert.match(await fs.readFile(path.join(root, 'template/.aioson/skills/process/aioson-spec-driven/references/planner.md'), 'utf8'), /runtime_without_walkthrough/);
});

test('value_env refuses a name that reads like a production secret', () => {
  for (const name of ['PAYMENT_SECRET_KEY', 'OPENAI_API_KEY', 'JWT_PRIVATE_KEY', 'DATABASE_URL', 'database_url', 'my_secret']) {
    assert.match(normalizeScript({ steps: [{ do: 'fill', target: 'label=A', value_env: name }] }).errors[0], /reads like a production secret/, name);
  }
  for (const name of ['E2E_PASSWORD', 'TEST_OWNER_EMAIL', 'SEEDED_USER']) {
    assert.equal(normalizeScript({ steps: [{ do: 'fill', target: 'label=A', value_env: name }] }).ok, true, name);
  }
});

test('value_env is masked by itself, whatever the field is called', async (t) => {
  const root = await project(t);
  const steps = [{ do: 'goto', url: '/' }, { do: 'fill', target: 'label=Account', value_env: 'E2E_PASSWORD' }, { do: 'type', target: 'label=Account', value_env: 'E2E_PASSWORD' }];
  const report = await runWalkthrough({ targetDir: root, script: script(steps), url: 'http://127.0.0.1:4100', env, open: opener(fakePage()), clock: fastClock, persist: false });
  assert.equal(report.ok, true);
  assert.equal(report.steps[1].detail, 'filled label=Account with (masked)');
  assert.equal(report.steps[2].detail, 'typed into label=Account (masked)');
});

test('--cdp refuses value_env: no credential travels in that script', async (t) => {
  const root = await project(t);
  for (const how of [{ cdp: '9222', env }, { env: { ...env, AIOSON_BROWSER_CDP: '9222' } }, { env, config: { browser: { cdp: '9222' } } }]) {
    const open = opener(fakePage());
    const report = await runWalkthrough({ targetDir: root, script: script(), url: 'http://127.0.0.1:4100', clock: fastClock, persist: false, open, ...how });
    assert.equal(report.error, 'value_env_with_cdp', JSON.stringify(how));
    assert.equal(open.calls.length, 0);
  }
});

test('a goto is read where it really lands before any page opens', async (t) => {
  const root = await project(t);
  const refused = async (url, extra = {}) => {
    const open = opener(fakePage());
    const report = await runWalkthrough({ targetDir: root, script: script([{ do: 'goto', url }, LOGIN[1]], extra), url: 'http://127.0.0.1:4100', env, open, clock: fastClock, persist: false });
    return [report.error, open.calls.length];
  };
  assert.deepEqual(await refused('//evil.test/login'), ['value_env_requires_loopback', 0]);
  assert.deepEqual(await refused('/\\evil.test/login'), ['value_env_requires_loopback', 0]);
  assert.deepEqual(await refused(' //evil.test/login'), ['value_env_requires_loopback', 0], 'a url parser drops the space, and so does a browser');
  assert.deepEqual(await refused('{{next}}', { vars: { next: 'https://evil.test/login' } }), ['value_env_requires_loopback', 0]);
  assert.deepEqual(await refused('javascript:location="https://evil.test"'), ['value_env_requires_loopback', 0]);
  // What only the run can know is left to the guard and the step.
  assert.deepEqual(await refused('{{run.uid}}'), [undefined, 1]);
  assert.deepEqual(await refused('/login'), [undefined, 1]);
});

test('--state and --save-state refuse another host, and a local one is fine', async (t) => {
  const root = await project(t);
  await fs.mkdir(path.dirname(path.join(root, STATE)), { recursive: true });
  await fs.writeFile(path.join(root, STATE), JSON.stringify({ cookies: [], origins: [] }));
  const plain = (url) => script([{ do: 'goto', url }]);
  for (const flags of [{ state: STATE }, { saveState: STATE }]) {
    for (const [target, goto] of [['https://app.example.com', '/'], ['http://127.0.0.1:4100', 'https://app.example.com/'], ['http://127.0.0.1:4100', '//app.example.com/']]) {
      const open = opener(fakePage());
      const report = await runWalkthrough({ targetDir: root, script: plain(goto), url: target, ...flags, env: {}, open, clock: fastClock, persist: false });
      assert.equal(report.error, 'session_state_requires_loopback', `${JSON.stringify(flags)} ${target} ${goto}`);
      assert.equal(open.calls.length, 0);
    }
    assert.equal((await runWalkthrough({ targetDir: root, script: plain('/'), url: 'http://localhost:4100', ...flags, env: {}, open: opener(fakePage()), clock: fastClock, persist: false })).ok, true);
  }
});

test('{{env.*}} keeps working on another host, and says so', async (t) => {
  const root = await project(t);
  const steps = [{ do: 'goto', url: '/' }, { do: 'fill', target: 'label=Account', value: '{{env.E2E_PASSWORD}}' }, { do: 'type', target: 'label=Account', value: '{{env.E2E_PASSWORD}}' }, { do: 'fill', target: 'label=Name', value: 'plain' }];
  const page = fakePage();
  const remote = await runWalkthrough({ targetDir: root, script: script(steps), url: 'https://app.example.com', env, open: opener(page), clock: fastClock, persist: false });
  assert.equal(remote.ok, true, 'it still works');
  assert.equal(page.state.filled, 'plain');
  const warned = remote.warnings.filter((line) => line.includes('env_value_on_remote_host'));
  assert.equal(warned.length, 2, 'fill and type, and not the plain value');
  assert.match(warned[0], /^step 1: env_value_on_remote_host — \{\{env\.\*\}\} was typed on app\.example\.com/);

  const local = await runWalkthrough({ targetDir: root, script: script(steps), url: 'http://127.0.0.1:4100', env, open: opener(fakePage()), clock: fastClock, persist: false });
  assert.deepEqual(local.warnings, []);
});

test('the value is scrubbed in every form a page gives it', async (t) => {
  const root = await project(t);
  const special = 'S3cr3t p@ss/"zz!';
  const forms = [
    special,
    encodeURIComponent(special),
    encodeURIComponent(special).replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()),
    encodeURIComponent(encodeURIComponent(special)),
    Buffer.from(special).toString('hex'),
    encodeURI(special),
    encodeURIComponent(special).replace(/%20/g, '+'),
    new URLSearchParams({ v: special }).toString().slice(2),
    JSON.stringify(special).slice(1, -1),
    Buffer.from(special).toString('base64')
  ];
  assert.equal(new Set(forms).size, forms.length, 'all different strings');
  const echo = forms.join(' | ');
  const page = fakePage({
    aria: `- text: ${echo}`,
    elements: { 'text=Saved': { text: `Saved ${echo}` } },
    onFill: (value, p) => {
      p.emit('console', { type: () => 'error', text: () => echo });
      p.emit('pageerror', new Error(`boom ${echo}`));
      p.emit('request', { method: () => 'GET', url: () => `http://127.0.0.1:4100/next/${encodeURIComponent(value)}/x` });
      p.state.url = `http://127.0.0.1:4100/next/${encodeURIComponent(value)}`;
    }
  });
  const steps = [...LOGIN.slice(0, 2), { do: 'snapshot' }, { do: 'expect', target: 'text=Saved', contains: 'Saved' }, { do: 'expect', text: 'Never there', timeout: 1 }];
  const report = await runWalkthrough({ targetDir: root, script: script(steps, { timeout: 5 }), url: 'http://127.0.0.1:4100', slug: 'orders', env: { E2E_PASSWORD: special }, open: opener(page), clock: fastClock, continueOnFailure: true });
  assert.equal(page.state.filled, special);
  const seen = [JSON.stringify(report)];
  const walk = async (dir) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      else seen.push(await fs.readFile(file, 'utf8'));
    }
  };
  await walk(root);
  assert.ok(seen.length > 3, 'the report and its artifacts were read');
  for (const text of seen) {
    for (const form of forms) {
      assert.equal(text.includes(form), false, `${form} leaked`);
      assert.equal(text.includes(JSON.stringify(form).slice(1, -1)), false, `${form} leaked inside JSON`);
    }
  }
  assert.equal(report.console.samples[0].text, forms.map(() => '[env.E2E_PASSWORD]').join(' | '), 'each form whole, with no piece of it left over');
});

test('the run\'s own names stay as they are when a value is an ordinary word of them', async (t) => {
  const root = await project(t);
  const steps = [{ do: 'goto', url: '/demo/login', ac: 'AC-demo-01' }, { do: 'fill', target: 'label=User', value_env: 'E2E_USER' }, { do: 'snapshot' }];
  const normalized = normalizeScript({ name: 'demo-login', feature: 'demo', steps }).script;
  const scriptPath = '.aioson/qa/walkthroughs/demo/demo-login.json';
  const report = await runWalkthrough({ targetDir: root, script: normalized, scriptPath, url: 'http://127.0.0.1:4100', env: { E2E_USER: 'demo' }, open: opener(fakePage({ aria: '- text: demo user' })), clock: fastClock });
  assert.equal(report.name, 'demo-login');
  assert.equal(report.feature, 'demo');
  assert.equal(report.script.path, scriptPath);
  assert.match(report.replay, /--script=\.aioson\/qa\/walkthroughs\/demo\/demo-login\.json --url=http:\/\/127\.0\.0\.1:4100 --slug=demo/);
  assert.equal(report.report_path, '.aioson/context/features/demo/browser/demo-login.json');
  assert.equal(path.basename(report.steps[2].artifacts[0]).startsWith('demo-login'), true, 'an artifact keeps the name of its file');
  assert.equal(fsSync.existsSync(path.join(root, report.steps[2].artifacts[0])), true);
  assert.match(report.steps[0].url, /\[env\.E2E_USER\]/, 'what the page shows is still scrubbed');
  assert.deepEqual(report.steps[0].ids, ['AC-DEMO-01']);
});

test('a dangling link at the state file or on its way is refused, and the write replaces what it finds', async (t) => {
  const root = await project(t);
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-walk-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, '.aioson/runtime'), { recursive: true });
  const target = path.join(outside, 'cookies.json');
  const run = (saveState, open = opener(fakePage())) => runWalkthrough({ targetDir: root, script: script([{ do: 'goto', url: '/' }]), url: 'http://127.0.0.1:4100', saveState, env: {}, open, clock: fastClock, persist: false });

  let linked = true;
  try {
    await fs.symlink(path.join(outside, 'not-there-yet'), path.join(root, '.aioson/runtime/junc'), 'junction');
  } catch {
    linked = false;
  }
  if (linked) {
    assert.equal((await run('.aioson/runtime/junc/s.json')).error, 'state_path_outside_runtime');
    assert.equal(fsSync.existsSync(path.join(outside, 'not-there-yet')), false);
  }
  try {
    await fs.symlink(target, path.join(root, '.aioson/runtime/dangling.json'), 'file');
    assert.equal((await run('.aioson/runtime/dangling.json')).error, 'state_path_outside_runtime');
    assert.equal(fsSync.existsSync(target), false, 'nothing was written through the link');
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
  }

  // Readable by this user alone, written beside the target and renamed over it.
  const writes = [];
  const realWrite = fsSync.writeFileSync;
  t.mock.method(fsSync, 'writeFileSync', (file, data, options) => {
    writes.push({ file: String(file), options });
    return realWrite(file, data, options);
  });
  const file = path.join(root, '.aioson/runtime/browser-state/owner.json');
  await saveSessionState({ context: { storageState: async () => ({ cookies: [], origins: [] }) } }, file);
  await saveSessionState({ context: { storageState: async () => ({ cookies: [{ name: 'again' }], origins: [] }) } }, file);
  assert.equal(writes.length, 2);
  assert.equal(writes[0].options.mode, 0o600);
  assert.notEqual(writes[0].file, file);
  assert.match(fsSync.readFileSync(file, 'utf8'), /again/);
  assert.deepEqual(fsSync.readdirSync(path.dirname(file)), ['owner.json'], 'no temp file stays behind');
});

test('a video of a value_env run warns: nothing can scrub it', async (t) => {
  const root = await project(t);
  const recorded = fakePage();
  recorded.video = () => ({ path: async () => { throw new Error('no file in a fake'); } });
  const filmed = await runWalkthrough({ targetDir: root, script: script(), url: 'http://127.0.0.1:4100', env, video: true, open: opener(recorded), clock: fastClock, persist: false });
  assert.match(filmed.warnings.join('\n'), /value_env_on_video/);
});

test('a run with value_env or --save-state is contained, and the others are not', async (t) => {
  const root = await project(t);
  await fs.mkdir(path.dirname(path.join(root, STATE)), { recursive: true });
  await fs.writeFile(path.join(root, STATE), JSON.stringify({ cookies: [], origins: [] }));
  const plain = script([{ do: 'goto', url: '/' }]);
  const base = { targetDir: root, url: 'http://127.0.0.1:4100', clock: fastClock, persist: false };
  const contained = async (extra, used = plain) => {
    const open = opener(fakePage());
    const report = await runWalkthrough({ ...base, script: used, env, open, ...extra });
    return { report, proxy: open.calls[0].refusalProxy };
  };
  const withEnv = await contained({}, script());
  assert.equal(withEnv.report.network_contained, true);
  assert.ok(withEnv.proxy.port > 0);
  const saving = await contained({ saveState: STATE });
  assert.equal(saving.report.network_contained, true);
  assert.ok(saving.proxy.port > 0);
  for (const extra of [{}, { state: STATE }]) {
    const open = await contained(extra);
    assert.equal(open.report.network_contained, false, JSON.stringify(extra));
    assert.deepEqual(open.report.blocked_hosts, []);
    assert.equal(open.proxy, undefined);
  }
  // It closes with the run, and with a browser that never opened.
  await assert.rejects(request(withEnv.proxy.port, 'GET', 'http://example.test/'));
  let refused = null;
  const failing = async (options) => { refused = options.refusalProxy; return { ok: false, error: 'browser_unavailable' }; };
  const unopened = await runWalkthrough({ ...base, script: script(), env, open: failing });
  assert.equal(unopened.error, 'browser_unavailable');
  await assert.rejects(request(refused.port, 'GET', 'http://example.test/'));
  let thrownAt = null;
  const throwing = async (options) => { thrownAt = options.refusalProxy; throw new Error('the browser died'); };
  await assert.rejects(runWalkthrough({ ...base, script: script(), env, open: throwing }), /the browser died/);
  await assert.rejects(request(thrownAt.port, 'GET', 'http://example.test/'), 'it does not hold the process either');
});

function request(port, method, target, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers });
    req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode }); });
    req.on('connect', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode }); });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode }); });
    req.on('error', reject);
    req.end();
  });
}

test('the refusal proxy answers 403 to everything, keeps only the host, and closes', async (t) => {
  const proxy = await startRefusalProxy();
  t.after(proxy.close);
  assert.deepEqual(await request(proxy.port, 'GET', 'http://sso.example.com/login?secret=hunter2'), { status: 403 });
  assert.deepEqual(await request(proxy.port, 'POST', 'http://collect.example.com/c'), { status: 403 });
  assert.deepEqual(await request(proxy.port, 'CONNECT', 'tunnel.example.com:443'), { status: 403 });
  await request(proxy.port, 'GET', 'http://upgrade.example.com/ws', { connection: 'upgrade', upgrade: 'websocket' }).then(
    (answer) => assert.equal(answer.status, 403),
    (error) => assert.equal(error.code, 'ECONNRESET')
  );
  assert.deepEqual(proxy.hosts(), ['sso.example.com', 'collect.example.com', 'tunnel.example.com', 'upgrade.example.com']);
  assert.equal(JSON.stringify(proxy.hosts()).includes('hunter2'), false);
  assert.equal(proxy.probed(), false);
  await request(proxy.port, 'GET', 'http://network-containment-check.invalid/');
  assert.equal(proxy.probed(), true);
  assert.equal(proxy.hosts().includes('network-containment-check.invalid'), false, 'the probe is not a refused host');
  for (let i = 0; i < 80; i += 1) await request(proxy.port, 'GET', `http://h${i}.example.com/`);
  assert.equal(proxy.hosts().length, 50, 'a page cannot grow the report without end');
});

test('the flags keep loopback the only way out, and name only the exact local hosts', () => {
  const args = containmentArgs(4242);
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:4242'));
  assert.ok(args.includes('--proxy-bypass-list=<-loopback>;localhost;127.0.0.1;[::1]'));
  assert.ok(args.includes('--webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.ok(args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.ok(args.some((arg) => arg.startsWith('--host-resolver-rules=MAP * ~NOTFOUND')));
});

test('a browser the proxy cannot prove is not used', async () => {
  const proxy = { port: 4242, udpPort: 4243, probed: () => false, udpSeen: () => false };
  const closed = [];
  const launches = [];
  const context = {
    newPage: async () => ({ goto: async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); }, evaluate: async () => {}, close: async () => {} }),
    close: async () => {}
  };
  const playwright = {
    chromium: {
      executablePath: () => __filename,
      launch: async (options) => {
        launches.push(options);
        return { newContext: async () => context, close: async () => { closed.push('browser'); }, version: () => '1' };
      }
    }
  };
  const refused = await openBrowser({ playwright, env: {}, refusalProxy: proxy, exists: () => true });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'network_containment_failed');
  assert.match(refused.detail, /chromium.*: the probe never reached the refusal proxy \(.*ERR_NAME_NOT_RESOLVED\)/i);
  assert.doesNotMatch(refused.detail, /did not use/, 'a slow machine ends the same way, so it does not claim to know');
  assert.match(refused.hint, /--browser=chrome/);
  assert.deepEqual(closed, ['browser']);
  assert.deepEqual(launches[0].args, containmentArgs(4242));

  const leaking = await openBrowser({ playwright, env: {}, refusalProxy: { ...proxy, probed: () => true, udpSeen: () => true }, exists: () => true });
  assert.equal(leaking.error, 'network_containment_failed');
  assert.match(leaking.detail, /WebRTC traffic past the refusal proxy/);

  const proven = await openBrowser({ playwright, env: {}, refusalProxy: { ...proxy, probed: () => true }, exists: () => true });
  assert.equal(proven.ok, true);

  const plain = await openBrowser({ playwright, env: {}, exists: () => true });
  assert.equal(plain.ok, true);
  assert.equal(launches[3].args, undefined, 'no flags on a run with nothing to contain');

  assert.match(await containmentFailure(context, proxy), /the probe never reached the refusal proxy/);

  const broken = { ...context, newPage: async () => { throw new Error('the page crashed'); } };
  const brokenPlaywright = { chromium: { ...playwright.chromium, launch: async () => ({ newContext: async () => broken, close: async () => { closed.push('broken'); }, version: () => '1' }) } };
  const unproven = await openBrowser({ playwright: brokenPlaywright, env: {}, refusalProxy: proxy, exists: () => true });
  assert.equal(unproven.error, 'network_containment_failed');
  assert.match(unproven.detail, /the page crashed/);
  assert.ok(closed.includes('broken'));

  const fetchJson = async () => ({ Browser: 'x' });
  const attached = await openBrowser({ playwright: { chromium: { executablePath: () => __filename } }, env: {}, cdp: '9222', refusalProxy: proxy, exists: () => true, fetchJson });
  assert.equal(attached.error, 'network_containment_failed', 'an attached browser cannot be contained');
});

test('in a contained run, a main frame off this machine fails the step that left it there, naming the host', async (t) => {
  const root = await project(t);
  const page = fakePage({ elements: { 'role=button[name=Leave]': {} } });
  const clicking = page.getByRole;
  page.getByRole = (role, options) => {
    const locator = clicking(role, options);
    const click = locator.click;
    locator.click = async (...args) => { await click(...args); page.state.url = 'http://sso.example.com/after'; };
    return locator;
  };
  const steps = [{ do: 'goto', url: '/' }, { do: 'click', target: 'role=button[name="Leave"]' }, { do: 'goto', url: '/still-here' }];
  const report = await runWalkthrough({ targetDir: root, script: script(steps), url: 'http://127.0.0.1:4100', saveState: STATE, env: {}, open: opener(page), clock: fastClock, persist: false });
  assert.equal(report.ok, false);
  assert.equal(report.steps.length, 2, 'the run stopped there');
  assert.match(report.steps[1].error, /the browser could not reach sso\.example\.com: the pages of this run only reach loopback/);
  assert.equal(fsSync.existsSync(path.join(root, STATE)), false);
  assert.match(report.warnings.join('\n'), /session state not saved/);

  // The same page in a run with nothing to contain is an ordinary navigation.
  const free = fakePage({ elements: { 'role=button[name=Leave]': {} } });
  const freeRole = free.getByRole;
  free.getByRole = (role, options) => {
    const locator = freeRole(role, options);
    const click = locator.click;
    locator.click = async (...args) => { await click(...args); free.state.url = 'http://sso.example.com/after'; };
    return locator;
  };
  const plain = await runWalkthrough({ targetDir: root, script: script(steps.slice(0, 2)), url: 'http://127.0.0.1:4100', env: {}, open: opener(free), clock: fastClock, persist: false });
  assert.equal(plain.ok, true);

  // A blank page has not gone anywhere, and leaving fails the step that left, once.
  const blank = fakePage();
  blank.state.url = 'about:blank';
  blank.goto = async () => {};
  const untouched = await runWalkthrough({ targetDir: root, script: script([{ do: 'goto', url: '/' }]), url: 'http://127.0.0.1:4100', saveState: STATE, env: {}, open: opener(blank), clock: fastClock, persist: false });
  assert.equal(untouched.ok, true);
  const away = fakePage();
  away.state.url = 'http://sso.example.com/signin';
  away.goto = async () => {};
  const twice = await runWalkthrough({ targetDir: root, script: script([{ do: 'goto', url: '/' }, { do: 'goto', url: '/x' }]), url: 'http://127.0.0.1:4100', saveState: STATE, env: {}, open: opener(away), clock: fastClock, persist: false, continueOnFailure: true });
  assert.equal(twice.steps[0].ok, false);
  assert.match(twice.steps[0].error, /could not reach sso\.example\.com/);
  assert.equal(twice.steps[1].ok, true);
});

test('a failed rename takes the temp file with it, and a screenshot name does not carry the value', async (t) => {
  const root = await project(t);
  const target = path.join(root, '.aioson/runtime/owner.json');
  await fs.mkdir(target, { recursive: true });
  await assert.rejects(saveSessionState({ context: { storageState: async () => ({ cookies: [{ name: 'sid', value: 'live' }], origins: [] }) } }, target));
  assert.deepEqual(fsSync.readdirSync(path.dirname(target)), ['owner.json'], 'no copy of the cookies stays behind');

  const report = await runWalkthrough({ targetDir: root, script: script([{ do: 'goto', url: '/' }, { do: 'screenshot', name: '{{env.E2E_PASSWORD}}' }]), url: 'http://127.0.0.1:4100', slug: 'orders', env, open: opener(fakePage()), clock: fastClock });
  assert.equal(JSON.stringify(report.steps).includes(SECRET), false);
  const files = [];
  const walk = (dir) => {
    for (const entry of fsSync.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name));
      else files.push(entry.name);
    }
  };
  walk(root);
  assert.equal(files.join('\n').includes(SECRET), false);
});

test('a proxy that cannot open its socket closes what it opened, so the process can end', () => {
  const code = `
    const dgram = require('node:dgram');
    const real = dgram.createSocket;
    dgram.createSocket = (...args) => {
      const socket = real(...args);
      socket.bind = () => { process.nextTick(() => socket.emit('error', new Error('bind EACCES'))); return socket; };
      return socket;
    };
    require(${JSON.stringify(path.resolve('src/lib/browser-walkthrough/refusal-proxy.js'))}).startRefusalProxy().catch((error) => console.log(error.message));
  `;
  const done = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 15000 });
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /bind EACCES/);
});

test('a contained run keeps its values off a request to another host, and other runs are as they were', async (t) => {
  const root = await project(t);
  const sent = [];
  const fetchImpl = async (url) => { sent.push(String(url)); return { status: 200, text: async () => '{}' }; };
  const fill = { do: 'fill', target: 'label=Password', value_env: 'E2E_PASSWORD' };
  const run = (steps, extra = {}) => runWalkthrough({ targetDir: root, script: script([{ do: 'goto', url: '/' }, ...steps]), url: 'http://127.0.0.1:4100', env, fetchImpl, open: opener(fakePage()), clock: fastClock, persist: false, continueOnFailure: true, ...extra });
  const out = 'https://hooks.example.com/in';
  const inBody = { do: 'request', url: out, external: true, method: 'POST', body: { v: '{{env.E2E_PASSWORD}}' } };

  for (const [carrying, extra] of [
    [inBody, {}],
    [{ do: 'request', url: `${out}?v={{env.E2E_PASSWORD}}`, external: true }, {}],
    [{ do: 'request', url: out, external: true, headers: { authorization: 'Bearer {{env.E2E_PASSWORD}}' } }, {}],
    [inBody, { saveState: STATE }]
  ]) {
    const report = await run([...(extra.saveState ? [] : [fill]), carrying], extra);
    const step = report.steps[report.steps.length - 1];
    assert.equal(report.network_contained, true);
    assert.equal(step.ok, false);
    assert.match(step.error, /request to https:\/\/hooks\.example\.com refused: it would carry a value_env, \{\{env\.\*\}\} or saved secret off this machine/);
    assert.deepEqual(report.request_hosts, []);
    assert.deepEqual(sent, [], 'nothing was sent');
  }

  const plain = await run([fill, { do: 'request', url: `${out}?from=walkthrough`, external: true }]);
  assert.equal(plain.ok, true, JSON.stringify(plain.steps.filter((step) => !step.ok)));
  assert.deepEqual(plain.request_hosts, ['hooks.example.com'], 'no value, so it goes, and the report says where');
  assert.equal(sent.length, 1);

  const local = await run([fill, { do: 'request', url: '/api/login', method: 'POST', body: { v: '{{env.E2E_PASSWORD}}' } }]);
  assert.equal(local.ok, true, 'this machine keeps it');
  assert.deepEqual(local.request_hosts, []);

  // No value_env and no --save-state: the same step works as it did before the branch.
  sent.length = 0;
  const free = await run([inBody]);
  assert.equal(free.ok, true);
  assert.equal(free.network_contained, false);
  assert.deepEqual(sent, [out]);
  assert.deepEqual(free.request_hosts, ['hooks.example.com']);
});

test('the report says what the pages reached and what request reached, and warns about Edge', async (t) => {
  const root = await project(t);
  const fetchImpl = async () => ({ status: 200, text: async () => '{}' });
  const withMode = (mode) => async (options) => ({ ...(await opener(fakePage())(options)), mode });
  const steps = [{ do: 'goto', url: '/' }, { do: 'fill', target: 'label=Password', value_env: 'E2E_PASSWORD' }, { do: 'request', url: 'https://hooks.example.com/in', external: true }];
  const base = { targetDir: root, url: 'http://127.0.0.1:4100', slug: 'orders', env, fetchImpl, clock: fastClock };
  const edge = await runWalkthrough({ ...base, script: script(steps), open: withMode('msedge') });
  assert.match(edge.warnings.join('\n'), /msedge_own_connection: the main process of Edge keeps its own connection to Microsoft, outside the refusal proxy/);
  const markdown = await fs.readFile(path.join(root, edge.markdown_path), 'utf8');
  assert.match(markdown, /The pages of this run only reached loopback/);
  assert.match(markdown, /`request` and `judge` steps leave through the runner/);
  assert.match(markdown, /Reached by a `request` step, from the runner and outside the proxy: hooks\.example\.com/);
  assert.doesNotMatch(markdown, /This run only reached/);

  const chrome = await runWalkthrough({ ...base, script: script(steps), open: withMode('chrome'), persist: false });
  assert.doesNotMatch(chrome.warnings.join('\n'), /msedge_own_connection/);
  const uncontained = await runWalkthrough({ ...base, script: script([{ do: 'goto', url: '/' }]), open: withMode('msedge'), persist: false });
  assert.doesNotMatch(uncontained.warnings.join('\n'), /msedge_own_connection/, 'nothing is promised there');
});
