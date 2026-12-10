'use strict';

// node --test .github/scripts/
const test = require('node:test');
const assert = require('node:assert/strict');
const slot = require('./staging-slot.js');

const { LABEL, BOT } = slot;
const REPO = { owner: 'o', repo: 'r' };
const CONFIG = {
  utcOffset: '+08:00',
  zoneLabel: 'SGT',
  bookingHours: null,
  maxHours: 4,
  bookers: ['OWNER', 'MEMBER', 'COLLABORATOR'],
  deployWorkflow: 'build-and-deploy.yml',
  schedulerWorkflow: 'staging-slot-scheduler.yml',
  redeployTrunkOnEarlyClose: true,
};
const WEEKDAYS = { ...CONFIG, bookingHours: { days: [1, 2, 3, 4, 5], start: '08:00', end: '20:00', label: 'Mon–Fri 08:00–20:00 SGT' } };
// Thursday 2026-12-10 10:00 SGT
const NOW = new Date('2026-12-10T10:00:00+08:00');
const at = hhmm => `2026-12-10T${hhmm}:00+08:00`;

// ---------- fakes ----------

function fakeGitHub({ branches = ['main', 'feat/a', 'feat/b'], maintainers = [] } = {}) {
  const state = { issues: [], comments: [], dispatches: [], scheduler: [], nextId: 1 };
  const err = (status, message) => Object.assign(new Error(message), { status });
  const issue = n => state.issues.find(i => i.number === n);
  const github = {
    state,
    paginate: async (fn, params) => (await fn(params)).data,
    graphql: async () => ({}),
    rest: {
      issues: {
        listForRepo: async ({ state: s, labels }) => ({
          data: state.issues.filter(i => i.state === s && i.labels.includes(labels)).map(i => ({ ...i, labels: i.labels.map(name => ({ name })) })),
        }),
        listComments: async ({ issue_number }) => ({ data: state.comments.filter(c => c.issue === issue_number) }),
        createComment: async ({ issue_number, body }) => {
          const c = { id: state.nextId++, issue: issue_number, body, user: { login: BOT } };
          state.comments.push(c);
          return { data: c };
        },
        updateComment: async ({ comment_id, body }) => {
          state.comments.find(c => c.id === comment_id).body = body;
        },
        addLabels: async ({ issue_number, labels }) => {
          issue(issue_number).labels.push(...labels);
        },
        removeLabel: async ({ issue_number, name }) => {
          const i = issue(issue_number);
          if (!i.labels.includes(name)) throw err(404, 'Label does not exist');
          i.labels = i.labels.filter(l => l !== name);
        },
        update: async ({ issue_number, ...rest }) => {
          Object.assign(issue(issue_number), rest);
        },
        create: async ({ title, body, labels }) => {
          const n = 900 + state.issues.length;
          state.issues.push({ number: n, title, body, labels, state: 'open', node_id: `I_${n}` });
          return { data: issue(n) };
        },
      },
      repos: {
        getBranch: async ({ branch }) => {
          if (!branches.includes(branch)) throw err(404, 'Branch not found');
          return { data: {} };
        },
        getCollaboratorPermissionLevel: async ({ username }) => ({ data: { role_name: maintainers.includes(username) ? 'maintain' : 'write' } }),
      },
      actions: {
        createWorkflowDispatch: async ({ workflow_id, ref, inputs }) => state.dispatches.push({ workflow_id, ref, inputs }),
        enableWorkflow: async () => state.scheduler.push('on'),
        disableWorkflow: async () => state.scheduler.push('off'),
      },
    },
  };
  return github;
}

function fakeCore() {
  const core = { logs: [], notices: [], failed: null, summary: null };
  core.info = m => core.logs.push(m);
  core.warning = m => core.logs.push(`warning: ${m}`);
  core.notice = m => core.notices.push(m);
  core.setFailed = m => (core.failed = m);
  core.summary = { addRaw: m => ({ write: async () => (core.summaryText = m) }) };
  return core;
}

const form = ({ branch = 'feat/a', start = '2026-12-10 14:00', end = '2026-12-10 16:00', purpose = 'EMTM-1 test' } = {}) =>
  `### Branch\n\n${branch}\n\n### Start (Singapore time)\n\n${start}\n\n### End (Singapore time)\n\n${end}\n\n### Ticket / purpose\n\n${purpose}`;

function addIssue(github, { number, body = form(), labels = [LABEL.slot], author = 'alice', association = 'OWNER' }) {
  const i = { number, body, labels: [...labels], state: 'open', user: { login: author }, author_association: association, html_url: `https://x/${number}` };
  github.state.issues.push(i);
  return i;
}

const ctx = (payload, extra = {}) => ({
  repo: REPO,
  serverUrl: 'https://github.com',
  eventName: 'issues',
  ref: 'refs/heads/main',
  payload: { repository: { default_branch: 'main' }, ...payload },
  ...extra,
});

async function open(github, issueArgs, now = NOW) {
  const issue = addIssue(github, issueArgs);
  const core = fakeCore();
  await slot.onIssueEvent({ github, core, config: CONFIG, now, context: ctx({ action: 'opened', issue: { ...issue, labels: issue.labels.map(name => ({ name })) }, sender: { login: issue.user.login } }) });
  return { issue, core };
}

const recordOf = (github, n) => {
  const c = [...github.state.comments].reverse().find(c => c.issue === n && slot.parseRecord(c.body));
  return c && slot.parseRecord(c.body);
};

// ---------- parsing and validation ----------

test('parseForm reads the issue form', () => {
  assert.deepEqual(slot.parseForm(form({ branch: '`feat/a`' })), { branch: 'feat/a', start: '2026-12-10 14:00', end: '2026-12-10 16:00', purpose: 'EMTM-1 test' });
});

test('parseLocal keeps the offset and rejects impossible dates', () => {
  assert.equal(slot.parseLocal('2026-12-10 14:00', '+08:00'), '2026-12-10T14:00:00+08:00');
  assert.equal(new Date(slot.parseLocal('2026-12-10 07:30', '+08:00')).toISOString(), '2026-12-09T23:30:00.000Z');
  assert.equal(slot.parseLocal('2026-02-30 10:00', '+08:00'), null);
  assert.equal(slot.parseLocal('10/12/2026 14:00', '+08:00'), null);
  assert.equal(slot.parseLocal('2026-12-10 25:00', '+08:00'), null);
});

const v = (f, opts = {}) => slot.validate(slot.parseForm(form(f)), { now: NOW, config: CONFIG, others: [], branchExists: true, authorAssociation: 'OWNER', ...opts });

test('validate accepts a good booking', () => assert.deepEqual(v({}).errors, []));
test('validate refuses a start in the past', () => assert.match(v({ start: '2026-12-10 09:00' }).errors.join(), /already passed/));
test('validate refuses end before start', () => assert.match(v({ end: '2026-12-10 13:00' }).errors.join(), /after the start/));
test('validate refuses a missing branch', () => assert.match(v({}, { branchExists: false }).errors.join(), /does not exist/));
test('validate refuses outsiders', () => assert.match(v({}, { authorAssociation: 'CONTRIBUTOR' }).errors.join(), /members and collaborators/));

test('validate enforces the maximum length unless labelled long', () => {
  assert.match(v({ start: '2026-12-10 11:00', end: '2026-12-10 16:00' }).errors.join(), /limited to 4 hours/);
  assert.deepEqual(v({ start: '2026-12-10 11:00', end: '2026-12-10 16:00' }, { labels: [LABEL.long] }).errors, []);
});

test('validate enforces booking hours when they are set', () => {
  const hours = (f, now = NOW) => slot.validate(slot.parseForm(form(f)), { now, config: WEEKDAYS, others: [], branchExists: true, authorAssociation: 'OWNER' }).errors;
  assert.deepEqual(hours({ start: '2026-12-10 08:00', end: '2026-12-10 09:00' }, new Date('2026-12-10T07:00:00+08:00')), []);
  assert.match(hours({ start: '2026-12-10 19:00', end: '2026-12-10 21:00' }).join(), /booking hours/);
  assert.match(hours({ start: '2026-12-12 10:00', end: '2026-12-12 11:00' }).join(), /booking hours/); // Saturday
  assert.match(hours({ start: '2026-12-10 19:00', end: '2026-12-11 09:00' }).join(), /booking hours/); // crosses a day
});

test('validate refuses overlaps whoever booked them, and allows back-to-back', () => {
  const others = [{ number: 7, state: 'planned', record: { branch: 'feat/b', start: at('15:00'), end: at('17:00') } }];
  assert.match(v({}, { others }).errors.join(), /overlaps #7/);
  assert.deepEqual(v({ start: '2026-12-10 13:00', end: '2026-12-10 15:00' }, { others }).errors, []);
});

test('a record survives a branch name containing -->', () => {
  const r = { branch: 'feat/x-->y', start: at('14:00'), end: at('16:00'), author: 'a', frozen: false };
  assert.deepEqual(slot.parseRecord(slot.renderRecord(r, CONFIG)), r);
});

// ---------- events ----------

test('opened: a valid booking is planned, recorded and switches the scheduler on', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  const i = github.state.issues.find(i => i.number === 1);
  assert.ok(i.labels.includes(LABEL.planned));
  assert.equal(recordOf(github, 1).branch, 'feat/a');
  assert.deepEqual(github.state.scheduler, ['on']);
  assert.ok(github.state.issues.some(i => i.labels.includes(LABEL.schedule)), 'schedule issue created');
});

test('opened: an overlapping booking is refused with a link and closed', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  await open(github, { number: 2, body: form({ branch: 'feat/b', start: '2026-12-10 15:00', end: '2026-12-10 17:00' }), author: 'bob' });
  const i = github.state.issues.find(i => i.number === 2);
  assert.ok(i.labels.includes(LABEL.rejected));
  assert.equal(i.state, 'closed');
  assert.match(github.state.comments.at(-1).body, /overlaps #1/);
});

test('a record comment written by a person is ignored', async () => {
  const github = fakeGitHub();
  addIssue(github, { number: 1, labels: [LABEL.slot, LABEL.planned] });
  github.state.comments.push({ id: 99, issue: 1, user: { login: 'mallory' }, body: slot.renderRecord({ branch: 'feat/a', start: at('14:00'), end: at('16:00'), author: 'mallory' }, CONFIG) });
  await open(github, { number: 2, author: 'bob' }); // same times as the forged one
  assert.ok(github.state.issues.find(i => i.number === 2).labels.includes(LABEL.planned));
});

async function edit(github, number, body, sender, now = NOW) {
  const i = github.state.issues.find(i => i.number === number);
  i.body = body;
  const core = fakeCore();
  await slot.onIssueEvent({ github, core, config: CONFIG, now, context: ctx({ action: 'edited', changes: { body: { from: '' } }, issue: { ...i, labels: i.labels.map(name => ({ name })) }, sender: { login: sender } }) });
  return core;
}

test('edited before start by the booker: the record is updated', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  await edit(github, 1, form({ start: '2026-12-10 15:00', end: '2026-12-10 17:00' }), 'alice');
  assert.equal(recordOf(github, 1).start, at('15:00'));
});

test('edited into an overlap: the record is unchanged and the reason is given', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  await open(github, { number: 2, body: form({ branch: 'feat/b', start: '2026-12-10 17:00', end: '2026-12-10 18:00' }), author: 'bob' });
  await edit(github, 2, form({ branch: 'feat/b', start: '2026-12-10 15:00', end: '2026-12-10 18:00' }), 'bob');
  assert.equal(recordOf(github, 2).start, at('17:00'));
  assert.match(github.state.comments.at(-1).body, /not applied[\s\S]*overlaps #1/);
});

test('edited by someone else: ignored; by a maintainer: applied', async () => {
  const github = fakeGitHub({ maintainers: ['mia'] });
  await open(github, { number: 1 });
  await edit(github, 1, form({ start: '2026-12-10 15:00', end: '2026-12-10 16:00' }), 'eve');
  assert.equal(recordOf(github, 1).start, at('14:00'));
  await edit(github, 1, form({ start: '2026-12-10 15:00', end: '2026-12-10 16:00' }), 'mia');
  assert.equal(recordOf(github, 1).start, at('15:00'));
});

test('edited after the start: frozen', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  await edit(github, 1, form({ branch: 'feat/b' }), 'alice', new Date(at('14:01')));
  assert.equal(recordOf(github, 1).branch, 'feat/a');
  assert.match(github.state.comments.at(-1).body, /can't be changed/);
});

async function closeIssue(github, number, sender = 'alice') {
  const i = github.state.issues.find(i => i.number === number);
  i.state = 'closed';
  await slot.onIssueEvent({ github, core: fakeCore(), config: CONFIG, now: NOW, context: ctx({ action: 'closed', issue: { ...i, labels: i.labels.map(name => ({ name })) }, sender: { login: sender } }) });
}

test('closing an active slot early completes it and deploys the main branch', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  const i = github.state.issues.find(i => i.number === 1);
  i.labels = i.labels.filter(l => l !== LABEL.planned).concat(LABEL.active);
  await closeIssue(github, 1);
  assert.ok(i.labels.includes(LABEL.completed));
  assert.deepEqual(github.state.dispatches.map(d => d.ref), ['main']);
});

test('closing a planned slot cancels it without deploying', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  await closeIssue(github, 1);
  assert.ok(github.state.issues.find(i => i.number === 1).labels.includes(LABEL.completed));
  assert.deepEqual(github.state.dispatches, []);
});

// ---------- scheduler ----------

async function tick(github, now, dryRun = false) {
  const core = fakeCore();
  await slot.runScheduler({ github, core, config: CONFIG, now: new Date(now), dryRun, context: ctx({}, { eventName: 'schedule' }) });
  return core;
}

test('scheduler starts a due slot: active, frozen, branch deployed', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  await tick(github, at('14:03'));
  assert.ok(github.state.issues.find(i => i.number === 1).labels.includes(LABEL.active));
  assert.equal(recordOf(github, 1).frozen, true);
  assert.deepEqual(github.state.dispatches.map(d => d.ref), ['feat/a']);
});

test('scheduler ends a slot, deploys main and switches itself off', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  await tick(github, at('14:03'));
  await tick(github, at('16:03'));
  const i = github.state.issues.find(i => i.number === 1);
  assert.ok(i.labels.includes(LABEL.completed));
  assert.equal(i.state, 'closed');
  assert.deepEqual(github.state.dispatches.map(d => d.ref), ['feat/a', 'main']);
  assert.deepEqual(github.state.scheduler, ['on', 'off']);
});

test('scheduler skips the main deploy when the next slot starts in the same run', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  await open(github, { number: 2, body: form({ branch: 'feat/b', start: '2026-12-10 16:00', end: '2026-12-10 17:00' }), author: 'bob' });
  await tick(github, at('14:03'));
  await tick(github, at('16:03'));
  assert.deepEqual(github.state.dispatches.map(d => d.ref), ['feat/a', 'feat/b']);
  assert.equal(github.state.scheduler.at(-1), 'on', 'still a slot active, stays on');
});

test('scheduler marks a missed slot completed and deploys nothing', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  await tick(github, at('16:30'));
  assert.ok(github.state.issues.find(i => i.number === 1).labels.includes(LABEL.completed));
  assert.deepEqual(github.state.dispatches, []);
});

test('scheduler with nothing due writes nothing', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  const before = JSON.stringify(github.state);
  await tick(github, at('12:00'));
  assert.equal(JSON.stringify(github.state), before);
});

test('scheduler with no slot switches itself off', async () => {
  const github = fakeGitHub();
  await tick(github, at('12:00'));
  assert.deepEqual(github.state.scheduler, ['off']);
});

test('scheduler dry run changes nothing', async () => {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  const before = JSON.stringify(github.state);
  const core = await tick(github, at('14:03'), true);
  assert.equal(JSON.stringify(github.state), before);
  assert.match(core.logs.join(), /Dry run, would: start #1/);
});

// ---------- deploy check ----------

async function deployCheck(github, { ref, eventName }) {
  const core = fakeCore();
  const result = await slot.checkDeploy({ github, core, config: CONFIG, context: ctx({}, { ref, eventName }) });
  return { ...result, core };
}

async function withActiveSlot() {
  const github = fakeGitHub();
  await open(github, { number: 1 });
  await tick(github, at('14:03'));
  return github;
}

test('deploy check: no slot → deploys', async () => {
  const r = await deployCheck(fakeGitHub(), { ref: 'refs/heads/feat/b', eventName: 'workflow_dispatch' });
  assert.equal(r.blocked, false);
  assert.equal(r.core.failed, null);
});

test('deploy check: the holder can redeploy their branch', async () => {
  const r = await deployCheck(await withActiveSlot(), { ref: 'refs/heads/feat/a', eventName: 'workflow_dispatch' });
  assert.equal(r.blocked, false);
});

test('deploy check: a release run from main is skipped and succeeds', async () => {
  const r = await deployCheck(await withActiveSlot(), { ref: 'refs/heads/main', eventName: 'push' });
  assert.equal(r.blocked, true);
  assert.equal(r.core.failed, null);
  assert.match(r.core.notices[0], /Skipped: staging is booked until 2026-12-10 16:00 SGT \(#1\)/);
});

test('deploy check: another branch, a manual main run, or a tag fails with the holder', async () => {
  const github = await withActiveSlot();
  for (const [ref, eventName] of [['refs/heads/feat/b', 'workflow_dispatch'], ['refs/heads/main', 'workflow_dispatch'], ['refs/tags/feat/a', 'workflow_dispatch']]) {
    const r = await deployCheck(github, { ref, eventName });
    assert.equal(r.blocked, true, ref);
    assert.match(r.core.failed, /booked by @alice for feat\/a until 2026-12-10 16:00 SGT/, ref);
  }
});
