'use strict';

// Staging slot booking. Each booking is an issue; the accepted booking lives in
// a bot comment (the "record"), never in the issue body, so edits after the
// start have no effect. Labels carry the state: planned → active → completed,
// or rejected. Used by staging-slot-events, staging-slot-scheduler and the
// deploy check in build-and-deploy.

const fs = require('node:fs');
const path = require('node:path');

const MARKER = 'staging-slot-record';
const BOT = 'github-actions[bot]';
const LABEL = {
  slot: 'staging-slot',
  planned: 'slot: planned',
  active: 'slot: active',
  completed: 'slot: completed',
  rejected: 'slot: rejected',
  long: 'slot: long',
  schedule: 'staging-schedule',
};
const HOUR = 3600 * 1000;

function loadConfig(root = process.env.GITHUB_WORKSPACE || process.cwd()) {
  return JSON.parse(fs.readFileSync(path.join(root, '.github/staging-slot.json'), 'utf8'));
}

// ---------- time ----------

function offsetMinutes(offset) {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  if (!m) throw new Error(`Bad utcOffset '${offset}'`);
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === '-' ? -minutes : minutes;
}

function localParts(date, offset) {
  const d = new Date(date.getTime() + offsetMinutes(offset) * 60000);
  const pad = n => String(n).padStart(2, '0');
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`,
    weekday: d.getUTCDay(),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

function formatLocal(iso, config) {
  const p = localParts(new Date(iso), config.utcOffset);
  return `${p.date} ${p.time} ${config.zoneLabel}`;
}

// "2026-12-11 14:00" in the configured zone → ISO with offset, or null.
function parseLocal(text, offset) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/.exec(String(text).trim());
  if (!m) return null;
  const iso = `${m[1]}T${m[2]}:00${offset}`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const back = localParts(d, offset);
  return back.date === m[1] && back.time === m[2] ? iso : null; // rejects 2026-02-30
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// ---------- the booking ----------

function parseForm(body) {
  const fields = {};
  for (const part of String(body || '').replace(/\r\n/g, '\n').split(/^### +/m).slice(1)) {
    const nl = part.indexOf('\n');
    const heading = (nl === -1 ? part : part.slice(0, nl)).trim().toLowerCase();
    const value = nl === -1 ? '' : part.slice(nl + 1).trim();
    fields[heading] = value === '_No response_' ? '' : value;
  }
  const pick = prefix => Object.entries(fields).find(([k]) => k.startsWith(prefix))?.[1] ?? '';
  return {
    branch: pick('branch').replace(/^`+|`+$/g, '').trim(),
    start: pick('start'),
    end: pick('end'),
    purpose: pick('ticket'),
  };
}

const overlaps = (a, b) => new Date(a.start) < new Date(b.end) && new Date(b.start) < new Date(a.end);

// Pure: everything it needs is passed in. Returns the reasons a booking is
// refused (empty when it is accepted) and the slots it clashes with.
function validate(form, { now, config, others, branchExists, authorAssociation, labels = [] }) {
  const errors = [];
  if (!config.bookers.includes(authorAssociation)) {
    errors.push(`Only repository members and collaborators can book staging (you are \`${authorAssociation}\`).`);
  }
  if (!form.branch) errors.push('The branch is missing.');
  else if (!branchExists) errors.push(`Branch \`${form.branch}\` does not exist.`);

  const start = parseLocal(form.start, config.utcOffset);
  const end = parseLocal(form.end, config.utcOffset);
  if (!start) errors.push(`Start \`${form.start}\` is not a time like \`2026-12-11 14:00\`.`);
  if (!end) errors.push(`End \`${form.end}\` is not a time like \`2026-12-11 17:00\`.`);
  if (!start || !end) return { errors, clashes: [] };

  const s = new Date(start);
  const e = new Date(end);
  if (s <= now) errors.push('The start time has already passed.');
  if (e <= s) errors.push('The end time must be after the start time.');

  const hours = config.bookingHours;
  if (hours) {
    const ls = localParts(s, config.utcOffset);
    const le = localParts(e, config.utcOffset);
    const inHours =
      ls.date === le.date &&
      hours.days.includes(ls.weekday) &&
      ls.minutes >= toMinutes(hours.start) &&
      le.minutes <= toMinutes(hours.end);
    if (!inHours) {
      errors.push(`Slots must start and end on the same day within booking hours (${hours.label}).`);
    }
  }

  if (e - s > config.maxHours * HOUR && !labels.includes(LABEL.long)) {
    errors.push(`Slots are limited to ${config.maxHours} hours. A maintainer can add the \`${LABEL.long}\` label to allow a longer one.`);
  }

  const clashes = others.filter(o => overlaps({ start, end }, o.record));
  for (const c of clashes) {
    errors.push(`It overlaps #${c.number} (\`${c.record.branch}\`, ${formatLocal(c.record.start, config)} to ${formatLocal(c.record.end, config)}, ${c.state}).`);
  }
  return { errors, clashes, start, end };
}

// ---------- the record comment ----------

// JSON inside an HTML comment: escape < and > so a branch name can't close it.
function renderRecord(record, config) {
  const json = JSON.stringify(record).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const cell = v => String(v).replace(/[|`]/g, '\\$&');
  return [
    `<!-- ${MARKER} ${json} -->`,
    record.frozen ? '**Active booking**' : '**Accepted booking**',
    '',
    '| Branch | Start | End | Booked by |',
    '|---|---|---|---|',
    `| \`${cell(record.branch)}\` | ${formatLocal(record.start, config)} | ${formatLocal(record.end, config)} | @${record.author} |`,
    '',
    record.frozen
      ? "This slot is active and can't be changed. To change it, close it and book a new one."
      : 'This is the booking the scheduler uses. You can edit the issue until the start time.',
  ].join('\n');
}

function parseRecord(body) {
  const m = new RegExp(`^<!-- ${MARKER} (\\{.*?\\}) -->`).exec(body || '');
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

// Only a comment written by the workflow counts, so a person can't forge one.
async function findRecord(github, repo, issueNumber) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...repo,
    issue_number: issueNumber,
    per_page: 100,
  });
  for (const comment of comments.reverse()) {
    if (comment.user?.login !== BOT) continue;
    const record = parseRecord(comment.body);
    if (record) return { comment, record };
  }
  return null;
}

const labelNames = issue => (issue.labels || []).map(l => (typeof l === 'string' ? l : l.name));

function stateOf(labels) {
  if (labels.includes(LABEL.active)) return 'active';
  if (labels.includes(LABEL.planned)) return 'planned';
  if (labels.includes(LABEL.completed)) return 'completed';
  if (labels.includes(LABEL.rejected)) return 'rejected';
  return null;
}

// Open slots that are planned or active, each with its record.
async function listSlots(github, repo, core) {
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: 'open',
    labels: LABEL.slot,
    per_page: 100,
  });
  const slots = [];
  for (const issue of issues) {
    if (issue.pull_request) continue;
    const state = stateOf(labelNames(issue));
    if (state !== 'planned' && state !== 'active') continue;
    const found = await findRecord(github, repo, issue.number);
    if (!found) {
      core?.warning(`#${issue.number} is labelled ${state} but has no booking record; ignored.`);
      continue;
    }
    slots.push({ number: issue.number, url: issue.html_url, state, record: found.record, commentId: found.comment.id });
  }
  return slots;
}

// ---------- small writes ----------

async function setState(github, repo, number, from, to) {
  if (from) {
    try {
      await github.rest.issues.removeLabel({ ...repo, issue_number: number, name: from });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  await github.rest.issues.addLabels({ ...repo, issue_number: number, labels: [to] });
}

const comment = (github, repo, number, body) =>
  github.rest.issues.createComment({ ...repo, issue_number: number, body });

const close = (github, repo, number, reason = 'completed') =>
  github.rest.issues.update({ ...repo, issue_number: number, state: 'closed', state_reason: reason });

function dispatchDeploy(github, repo, config, ref) {
  return github.rest.actions.createWorkflowDispatch({
    ...repo,
    workflow_id: config.deployWorkflow,
    ref,
    inputs: { deploy_target: 'staging', 'gh-release': 'false' },
  });
}

const runsLink = (context, config, branch) =>
  `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/workflows/${config.deployWorkflow}?query=${encodeURIComponent(`branch:${branch}`)}`;

async function setScheduler(github, repo, config, core, on) {
  const call = on ? github.rest.actions.enableWorkflow : github.rest.actions.disableWorkflow;
  try {
    await call({ ...repo, workflow_id: config.schedulerWorkflow });
    core.info(`Scheduler ${on ? 'enabled' : 'disabled'}.`);
    return true;
  } catch (error) {
    core.setFailed(`Could not ${on ? 'enable' : 'disable'} ${config.schedulerWorkflow}: ${error.status ?? ''} ${error.message}`);
    return false;
  }
}

async function branchExists(github, repo, branch) {
  try {
    await github.rest.repos.getBranch({ ...repo, branch });
    return true;
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
}

async function isMaintainer(github, repo, username) {
  try {
    const { data } = await github.rest.repos.getCollaboratorPermissionLevel({ ...repo, username });
    return ['admin', 'maintain'].includes(data.role_name ?? data.permission);
  } catch {
    return false;
  }
}

// ---------- the pinned schedule ----------

function renderSchedule(slots, config) {
  const rows = [...slots]
    .sort((a, b) => new Date(a.record.start) - new Date(b.record.start))
    .map(s => `| ${s.state} | \`${s.record.branch}\` | ${formatLocal(s.record.start, config)} | ${formatLocal(s.record.end, config)} | @${s.record.author} | #${s.number} |`);
  return [
    'Kept up to date by the staging slot workflows. Book a slot with the **Staging slot** issue form.',
    '',
    rows.length ? '| State | Branch | Start | End | Booked by | Booking |\n|---|---|---|---|---|---|\n' + rows.join('\n') : '_No slot is planned or active. Staging runs the main branch._',
  ].join('\n');
}

async function refreshSchedule({ github, repo, config, core }) {
  const slots = await listSlots(github, repo, core);
  const body = renderSchedule(slots, config);
  const existing = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: 'open',
    labels: LABEL.schedule,
    per_page: 100,
  });
  if (existing.length) {
    if (existing[0].body !== body) await github.rest.issues.update({ ...repo, issue_number: existing[0].number, body });
    return;
  }
  const { data } = await github.rest.issues.create({ ...repo, title: 'Staging schedule', body, labels: [LABEL.schedule] });
  try {
    await github.graphql('mutation($id: ID!) { pinIssue(input: { issueId: $id }) { issue { number } } }', { id: data.node_id });
  } catch (error) {
    core.warning(`Created #${data.number} but could not pin it: ${error.message}`);
  }
}

// ---------- staging-slot-events ----------

async function onIssueEvent({ github, context, core, config = loadConfig(), now = new Date() }) {
  const { action, issue, sender, changes } = context.payload;
  const repo = context.repo;
  const labels = labelNames(issue);
  if (!labels.includes(LABEL.slot)) return;
  const state = stateOf(labels);

  if (action === 'opened') return book({ github, context, core, config, now, issue, labels });

  if (action === 'edited') {
    if (!changes?.body) return core.info('Only the title changed; nothing to check.');
    if (state !== 'planned' && state !== 'active') return core.info(`Ignored: the slot is ${state ?? 'not booked'}.`);
    const found = await findRecord(github, repo, issue.number);
    if (!found) return core.warning('No booking record; ignored.');
    if (state === 'active' || new Date(found.record.start) <= now) {
      return comment(github, repo, issue.number, "This slot is active and can't be changed. Close it and book a new one.");
    }
    const editor = sender.login;
    if (editor !== found.record.author && !(await isMaintainer(github, repo, editor))) {
      return core.info(`Ignored: @${editor} is neither the booker nor a maintainer.`);
    }
    const form = parseForm(issue.body);
    const others = (await listSlots(github, repo, core)).filter(s => s.number !== issue.number);
    const result = validate(form, {
      now,
      config,
      others,
      branchExists: form.branch ? await branchExists(github, repo, form.branch) : false,
      authorAssociation: issue.author_association,
      labels,
    });
    if (result.errors.length) {
      return comment(github, repo, issue.number, [
        'The edit was **not applied**. The booking above is unchanged.',
        '',
        ...result.errors.map(e => `- ${e}`),
      ].join('\n'));
    }
    const record = { ...found.record, branch: form.branch, start: result.start, end: result.end, purpose: form.purpose };
    await github.rest.issues.updateComment({ ...repo, comment_id: found.comment.id, body: renderRecord(record, config) });
    await comment(github, repo, issue.number, `Booking updated: \`${record.branch}\`, ${formatLocal(record.start, config)} to ${formatLocal(record.end, config)}.`);
    return refreshSchedule({ github, repo, config, core });
  }

  if (action === 'closed') {
    if (state === 'active') {
      await setState(github, repo, issue.number, LABEL.active, LABEL.completed);
      const redeploy = config.redeployTrunkOnEarlyClose;
      if (redeploy) await dispatchDeploy(github, repo, config, trunkOf(context));
      await comment(github, repo, issue.number, `Slot closed early by @${sender.login}.${redeploy ? ` Deploying \`${trunkOf(context)}\` back to staging.` : ''}`);
      return refreshSchedule({ github, repo, config, core });
    }
    if (state === 'planned') {
      await setState(github, repo, issue.number, LABEL.planned, LABEL.completed);
      await comment(github, repo, issue.number, `Booking cancelled by @${sender.login}. Nothing was deployed.`);
      return refreshSchedule({ github, repo, config, core });
    }
    return;
  }

  if (action === 'reopened') {
    await comment(github, repo, issue.number, "Reopening doesn't bring a slot back. Open a new booking instead.");
    return close(github, repo, issue.number, 'not_planned');
  }
}

async function book({ github, context, core, config, now, issue, labels }) {
  const repo = context.repo;
  const form = parseForm(issue.body);
  const others = await listSlots(github, repo, core);
  const result = validate(form, {
    now,
    config,
    others: others.filter(s => s.number !== issue.number),
    branchExists: form.branch ? await branchExists(github, repo, form.branch) : false,
    authorAssociation: issue.author_association,
    labels,
  });
  if (result.errors.length) {
    await setState(github, repo, issue.number, null, LABEL.rejected);
    await comment(github, repo, issue.number, ['This booking was **refused**:', '', ...result.errors.map(e => `- ${e}`), '', 'Fix it in a new booking.'].join('\n'));
    return close(github, repo, issue.number, 'not_planned');
  }
  const record = { branch: form.branch, start: result.start, end: result.end, author: issue.user.login, purpose: form.purpose, frozen: false };
  await comment(github, repo, issue.number, renderRecord(record, config));
  await setState(github, repo, issue.number, null, LABEL.planned);
  await refreshSchedule({ github, repo, config, core });
  await setScheduler(github, repo, config, core, true);
}

const trunkOf = context => context.payload.repository?.default_branch || 'main';

// ---------- staging-slot-scheduler ----------

function classify(slots, now) {
  const ending = slots.filter(s => s.state === 'active' && new Date(s.record.end) <= now);
  const missed = slots.filter(s => s.state === 'planned' && new Date(s.record.end) <= now);
  const starting = slots.filter(s => s.state === 'planned' && new Date(s.record.start) <= now && new Date(s.record.end) > now);
  const done = new Set([...ending, ...missed].map(s => s.number));
  return { ending, missed, starting, remaining: slots.filter(s => !done.has(s.number)) };
}

async function runScheduler({ github, context, core, config = loadConfig(), now = new Date(), dryRun = false }) {
  const repo = context.repo;
  const slots = await listSlots(github, repo, core);
  const { ending, missed, starting, remaining } = classify(slots, now);
  const trunk = trunkOf(context);

  if (!ending.length && !missed.length && !starting.length) {
    if (slots.length) return core.info(`Nothing due. ${slots.length} slot(s) planned or active.`);
    core.info('No slot planned or active.');
    if (!dryRun) await setScheduler(github, repo, config, core, false);
    return;
  }

  const plan = [
    ...ending.map(s => `end #${s.number} (${s.record.branch})`),
    ...missed.map(s => `mark missed #${s.number}`),
    ...starting.map(s => `start #${s.number} and deploy ${s.record.branch}`),
  ];
  if (ending.length && !starting.length) plan.push(`deploy ${trunk}`);
  core.info(`${dryRun ? 'Dry run, would: ' : ''}${plan.join('; ')}`);
  if (dryRun) return;

  for (const s of ending) {
    await setState(github, repo, s.number, LABEL.active, LABEL.completed);
    await comment(github, repo, s.number, starting.length
      ? `Slot ended. The next slot starts now, so staging goes straight to its branch.`
      : `Slot ended. Deploying \`${trunk}\` back to staging.`);
    await close(github, repo, s.number);
  }
  if (ending.length && !starting.length) await dispatchDeploy(github, repo, config, trunk);

  for (const s of missed) {
    await setState(github, repo, s.number, LABEL.planned, LABEL.completed);
    await comment(github, repo, s.number, 'This slot ended before it could start (the scheduler did not run in time). Nothing was deployed.');
    await close(github, repo, s.number);
  }

  for (const s of starting) {
    // Active before the dispatch, so the deploy check lets this branch through.
    await setState(github, repo, s.number, LABEL.planned, LABEL.active);
    const record = { ...s.record, frozen: true };
    await github.rest.issues.updateComment({ ...repo, comment_id: s.commentId, body: renderRecord(record, config) });
    await dispatchDeploy(github, repo, config, s.record.branch);
    await comment(github, repo, s.number, [
      `Slot started. Deploying \`${s.record.branch}\` to staging: [deploy runs](${runsLink(context, config, s.record.branch)}).`,
      '',
      `If the deploy fails at "check-up-to-date", the branch is behind \`${trunk}\`. Merge it, push, and run **Build & Deploy** on your branch again. The slot stays yours until ${formatLocal(s.record.end, config)}.`,
    ].join('\n'));
  }

  await refreshSchedule({ github, repo, config, core });
  if (!remaining.length) await setScheduler(github, repo, config, core, false);
}

// ---------- the deploy check (build-and-deploy, staging only) ----------

async function checkDeploy({ github, context, core, config = loadConfig() }) {
  const active = (await listSlots(github, context.repo, core)).filter(s => s.state === 'active');
  if (!active.length) {
    core.info('No active staging slot.');
    return { blocked: false };
  }
  const slot = active[0];
  const isBranch = context.ref.startsWith('refs/heads/');
  const ref = context.ref.replace(/^refs\/(heads|tags)\//, '');
  const until = formatLocal(slot.record.end, config);

  if (isBranch && ref === slot.record.branch) {
    core.info(`Staging is booked for this branch until ${until} (#${slot.number}).`);
    return { blocked: false };
  }
  if (context.eventName === 'push' && isBranch && ref === trunkOf(context)) {
    const message = `Skipped: staging is booked until ${until} (#${slot.number}). Production approval still works, but the commits being approved were not deployed to staging.`;
    core.notice(message);
    await core.summary.addRaw(`${message} [Booking](${slot.url})`).write();
    return { blocked: true };
  }
  core.setFailed(`Staging is booked by @${slot.record.author} for ${slot.record.branch} until ${until}: ${slot.url}`);
  return { blocked: true };
}

module.exports = {
  LABEL,
  MARKER,
  BOT,
  loadConfig,
  parseLocal,
  formatLocal,
  parseForm,
  validate,
  renderRecord,
  parseRecord,
  renderSchedule,
  classify,
  onIssueEvent,
  runScheduler,
  checkDeploy,
};
