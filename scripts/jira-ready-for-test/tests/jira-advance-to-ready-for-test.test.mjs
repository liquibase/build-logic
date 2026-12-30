// Tests of .github/workflows/jira-advance-to-ready-for-test.yml (TECHOPS-1875).
// Run: node --test scripts/jira-ready-for-test/tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, makeGitHub, makeJira, readyPr, reposWith, adfText, step, loadWorkflow, BOT } from './harness.mjs';

const ctx = (eventName = 'schedule', payload = {}) => ({ eventName, payload, repo: { owner: 'liquibase', repo: 'liquibase-platform' } });
const writes = jira => jira.calls.filter(c => c.method !== 'GET' && !c.path.startsWith('/rest/api/3/search/jql'));
const transitions = jira => jira.calls.filter(c => c.method === 'POST' && c.path.endsWith('/transitions'));
const comments = (jira, key) => (jira.issues[key].comments || []).map(c => adfText(c.body));

// Runs the main step for one ticket in the given state. Returns { core, jira, github }.
async function advance({ key = 'NTT-1', issue = {}, platform = [], pro = [], env = {}, jiraOpts = {} }) {
  const issues = { [key]: { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [], ...issue } };
  const jira = makeJira(issues, jiraOpts);
  const github = makeGitHub(reposWith({ 'liquibase-platform': platform, 'liquibase-pro': pro }));
  const core = await run('advance', { github, fetch: jira.fetch, context: ctx(), env: { KEYS: JSON.stringify([key]), SWEEP: 'false', DRY_RUN: 'false', ...env } });
  return { core, jira, github };
}

// ---- AC 1 and 3: the move ---------------------------------------------------

test('moves a ready ticket from Code Review to Ready for Test (PRs in both repos)', async () => {
  const { core, jira } = await advance({
    platform: [readyPr(1234, 'NTT-1', 'abc1234aaaa')],
    pro: [readyPr(5678, 'NTT-1', 'def5678bbbb')],
  });
  assert.equal(core.failed, null);
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
  assert.equal(transitions(jira).length, 1);
  assert.equal(transitions(jira)[0].body.transition.id, '12'); // the transition whose destination is Ready for Test
});

test('assigns the Tester and comments with every PR, its head SHA and its approvers', async () => {
  const { jira } = await advance({
    platform: [readyPr(1234, 'NTT-1', 'abc1234aaaa')],
    pro: [readyPr(5678, 'NTT-1', 'def5678bbbb')],
  });
  assert.equal(jira.issues['NTT-1'].assignee, 'qa');
  const [moved] = comments(jira, 'NTT-1');
  assert.match(moved, /^✅ All linked PRs approved and green: /);
  assert.match(moved, /liquibase-platform#1234 \(abc1234, approved by reviewer1234\)/);
  assert.match(moved, /liquibase-pro#5678 \(def5678, approved by reviewer5678\)/);
  assert.match(moved, /Moved to Ready for Test \(was Code Review\), assigned to Name of qa\./);
});

test('keeps the assignee when Tester is empty, and says so', async () => {
  const { jira } = await advance({ issue: { tester: null }, platform: [readyPr(1, 'NTT-1', 'a1')] });
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
  assert.equal(jira.issues['NTT-1'].assignee, 'dev');
  assert.equal(jira.calls.filter(c => c.path.endsWith('/assignee')).length, 0);
  assert.match(comments(jira, 'NTT-1')[0], /kept assignee Name of dev \(Tester is empty\)/);
});

test('does not reassign when the Tester is already the assignee', async () => {
  const { jira } = await advance({ issue: { assignee: 'qa' }, platform: [readyPr(1, 'NTT-1', 'a1')] });
  assert.equal(jira.calls.filter(c => c.path.endsWith('/assignee')).length, 0);
  assert.match(comments(jira, 'NTT-1')[0], /assigned to Name of qa\./);
});

test('after the move the status comment points at it instead of listing old reasons', async () => {
  const old = { id: '1', author: { accountId: BOT }, body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '⏳ Ready for Test check: old' }] }] } };
  const { jira } = await advance({ issue: { comments: [old] }, platform: [readyPr(1, 'NTT-1', 'a1')] });
  const texts = comments(jira, 'NTT-1');
  assert.equal(texts.length, 2);
  assert.match(texts[0], /^✅ Ready for Test check: moved to Ready for Test/);
  assert.match(texts[1], /^✅ All linked PRs approved and green/);
});

// ---- AC 2: what keeps it in Code Review ------------------------------------

const blockers = {
  'a failing integration check': [{ runs: [{ name: 'Integration Tests / test (shard 2)', status: 'completed', conclusion: 'failure' }] }, /failing checks: Integration Tests \/ test \(shard 2\)/],
  'a failing E2E check that is not required': [{ runs: [{ name: 'Browser E2E / e2e', status: 'completed', conclusion: 'timed_out' }] }, /failing checks: Browser E2E \/ e2e/],
  'a cancelled check': [{ runs: [{ name: 'API CI / test', status: 'completed', conclusion: 'cancelled' }] }, /failing checks: API CI \/ test/],
  'a pending check run': [{ runs: [{ name: 'Web CI / build', status: 'in_progress', conclusion: null }] }, /checks still running/],
  'a pending commit status': [{ statuses: [{ context: 'mergefreeze', state: 'pending' }] }, /checks still running/],
  'a failing commit status': [{ statuses: [{ context: 'Secret Scan', state: 'error' }] }, /failing checks: Secret Scan/],
  'a workflow still running with no check run for its next job yet': [{ suites: [{ app: { slug: 'github-actions' }, status: 'in_progress', conclusion: null, latest_check_runs_count: 1 }] }, /checks still running/],
  'a workflow that failed to start (no check runs)': [{ suites: [{ app: { slug: 'github-actions' }, status: 'completed', conclusion: 'startup_failure', latest_check_runs_count: 0 }] }, /workflow run\(s\) that started no job/],
  'a head commit no CI ran on (no check run, no status)': [{ runs: [], statuses: [], suites: [] }, /CI has not reported on this commit yet/],
  'a head commit whose workflows are only queued': [{ runs: [], statuses: [], suites: [{ app: { slug: 'github-actions' }, status: 'queued', conclusion: null, latest_check_runs_count: 0 }] }, /CI has not reported on this commit yet/],
  'a head with only an outside status and no check run yet': [{ runs: [], statuses: [{ context: 'mergefreeze', state: 'success' }], suites: [] }, /CI has not reported on this commit yet/],
  'a missing approval': [{ reviewDecision: 'REVIEW_REQUIRED', reviews: [] }, /missing approval/],
  'no review decision at all': [{ reviewDecision: null, reviews: [] }, /missing approval/],
  'outstanding changes requested': [{ reviewDecision: 'CHANGES_REQUESTED', reviews: [{ state: 'CHANGES_REQUESTED', login: 'carol' }] }, /changes requested by carol/],
  'changes requested by someone GitHub does not count': [{ reviewDecision: 'APPROVED', reviews: [{ state: 'APPROVED', login: 'bob' }, { state: 'CHANGES_REQUESTED', login: 'dave' }] }, /changes requested by dave/],
  'a conflict': [{ mergeable: 'CONFLICTING' }, /conflicts/],
  'mergeability GitHub has not computed': [{ mergeable: ['UNKNOWN', 'UNKNOWN', 'UNKNOWN'] }, /mergeability not computed yet/],
  'a draft PR': [{ isDraft: true }, /draft/],
};

for (const [what, [over, reason]] of Object.entries(blockers)) {
  test(`keeps the ticket in Code Review with ${what}`, async () => {
    const { core, jira } = await advance({
      platform: [readyPr(1, 'NTT-1', 'a1', over)],
      pro: [readyPr(2, 'NTT-1', 'b2')],
    });
    assert.equal(core.failed, null);
    assert.equal(jira.issues['NTT-1'].status, 'Code Review');
    assert.equal(transitions(jira).length, 0);
    assert.equal(jira.calls.filter(c => c.path.endsWith('/assignee')).length, 0);
    const texts = comments(jira, 'NTT-1');
    assert.equal(texts.length, 1);
    assert.match(texts[0], /^⏳ Ready for Test check: /);
    assert.match(texts[0], reason);
    assert.match(texts[0], /liquibase-pro#2 \(b2\): approved by reviewer2, checks green, no conflicts/);
  });
}

test('a run cancelled before any job (a newer run took its place) does not block', async () => {
  const { jira } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1', { suites: [
    { app: { slug: 'github-actions' }, status: 'completed', conclusion: 'cancelled', latest_check_runs_count: 0 },
    { app: { slug: 'github-actions' }, status: 'completed', conclusion: 'stale', latest_check_runs_count: 0 },
    { app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success', latest_check_runs_count: 3 }] })] });
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
});

test('closing the PR that held a ticket back re-checks the ticket', async () => {
  const github = makeGitHub(reposWith({ 'liquibase-platform': [] }));
  github.rest.pulls.get = async () => ({ data: { number: 9, state: 'closed', title: 'NTT-7 draft', head: { ref: 'x' }, body: '' } });
  const payload = { workflow_run: { head_sha: 'z', head_repository: { full_name: 'liquibase/liquibase-platform' }, pull_requests: [{ number: 9 }] } };
  const core = await run('find', { github, context: ctx('workflow_run', payload) });
  assert.deepEqual(JSON.parse(core.outputs.keys), ['NTT-7']);
});

test('a workflow held by concurrency or an approval (pending suite, no check run yet) keeps the ticket waiting', async () => {
  for (const status of ['pending', 'waiting', 'requested']) {
    const { jira } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1', { suites: [{ app: { slug: 'github-actions' }, status, conclusion: null, latest_check_runs_count: 0 }] })] });
    assert.equal(jira.issues['NTT-1'].status, 'Code Review', status);
    assert.match(comments(jira, 'NTT-1')[0], /checks still running/, status);
  }
});

test('a move comment that fails to post still updates the status comment, and fails the run', async () => {
  const old = { id: '1', author: { accountId: BOT }, body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '⏳ Ready for Test check: old' }] }] } };
  const { jira, core } = await advance({ issue: { comments: [old] }, platform: [readyPr(1, 'NTT-1', 'a1')], jiraOpts: { fail: { 'POST /rest/api/3/issue/NTT-1/comment$': 503 } } });
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
  assert.match(adfText(jira.issues['NTT-1'].comments[0].body), /^✅ Ready for Test check: moved to Ready for Test, assigned to Name of qa\.$/);
  assert.match(core.failed, /1 ticket/);
});

test('does not post the move comment twice when another run already posted it', async () => {
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const repos = () => makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1')], 'liquibase-pro': [] }));
  await run('advance', { github: repos(), fetch: jira.fetch, context: ctx(), env });
  const posted = issues['NTT-1'].comments.map(c => c.body);
  // A second run that read Code Review just before the first moved it (the live workflow allows Ready for Test -> Ready for Test).
  issues['NTT-1'].status = 'Code Review';
  await run('advance', { github: repos(), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, posted.length);
});

test('rejects project keys that could change the sweep JQL, before any secret is read', async () => {
  const core = await run('find', { github: makeGitHub({}), context: ctx('schedule'), env: { PROJECT_KEYS: 'NTT") OR status != "x" OR ("' } });
  assert.match(core.failed, /not Jira project keys/);
  assert.equal(core.outputs.has_work, undefined);
});

test('posts the move comment again when the same text is an old one (a ticket that came back)', async () => {
  const moved = '✅ All linked PRs approved and green: liquibase-platform#1 (a1, approved by reviewer1). Moved to Ready for Test (was Code Review), assigned to Name of qa.';
  const old = { id: '3', author: { accountId: BOT }, created: '2026-12-01T10:00:00.000Z', body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: moved }] }] } };
  const { jira } = await advance({ issue: { comments: [old] }, platform: [readyPr(1, 'NTT-1', 'a1')] });
  assert.equal(jira.calls.filter(c => c.method === 'POST' && c.path.endsWith('/comment')).length, 1);
});

test("skips a workflow_run payload entry that belongs to another repository's PR", async () => {
  const github = makeGitHub(reposWith({ 'liquibase-platform': [] }));
  const asked = [];
  github.rest.pulls.get = async p => { asked.push(p.pull_number); return { data: { number: p.pull_number, state: 'open', title: 'NTT-5 x', head: { ref: 'b' }, body: '' } }; };
  const payload = { workflow_run: { head_sha: 'z', head_repository: { full_name: 'liquibase/liquibase-platform' }, pull_requests: [
    { number: 12, base: { repo: { name: 'liquibase-other' } } }, { number: 7, base: { repo: { name: 'liquibase-platform' } } }] } };
  await run('find', { github, context: ctx('workflow_run', payload) });
  assert.deepEqual(asked, [7]);
});

// The base branch's required checks (rulesets), as liquibase-pro's main has them.
const required = (...contexts) => [{ type: 'pull_request', parameters: {} }, { type: 'required_status_checks', parameters: { required_status_checks: contexts.map(context => ({ context })) } }];
const withRules = (rules, over) => {
  const repos = reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1', over)], 'liquibase-pro': [] });
  repos['liquibase-platform'].rules = rules;
  return repos;
};
const runWith = async repos => {
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  const core = await run('advance', { github: makeGitHub(repos), fetch: jira.fetch, context: ctx(), env: { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' } });
  return { core, issues };
};

test('every required check reported and passing, as a check run or a commit status, is green', async () => {
  const { issues } = await runWith(withRules(required('Run unit tests', 'mergefreeze'), {
    runs: [{ name: 'Run unit tests', status: 'completed', conclusion: 'success' }], statuses: [{ context: 'mergefreeze', state: 'success' }] }));
  assert.equal(issues['NTT-1'].status, 'Ready for Test');
});

test('the Jira events check run alone does not stand in for a required check that has not reported', async () => {
  const { core, issues } = await runWith(withRules(required('Run unit tests', 'mergefreeze'), {
    runs: [{ name: 'queue', status: 'completed', conclusion: 'success' }], statuses: [{ context: 'mergefreeze', state: 'success' }], suites: [] }));
  assert.equal(core.failed, null);
  assert.equal(issues['NTT-1'].status, 'Code Review');
  assert.match(adfText(issues['NTT-1'].comments[0].body), /CI has not reported on this commit yet/);
});

test('a branch with no required checks still needs one check run', async () => {
  const { issues } = await runWith(withRules([{ type: 'pull_request', parameters: {} }], { runs: [], statuses: [{ context: 'mergefreeze', state: 'success' }], suites: [] }));
  assert.equal(issues['NTT-1'].status, 'Code Review');
});

test('the rules of the PR\'s own base branch decide, not main\'s', async () => {
  const rules = { main: required('Run unit tests'), 'feat/stack': [] };
  const into = base => withRules(rules, { baseRefName: base, runs: [{ name: 'build', status: 'completed', conclusion: 'success' }], statuses: [], suites: [] });
  assert.equal((await runWith(into('feat/stack'))).issues['NTT-1'].status, 'Ready for Test');
  assert.equal((await runWith(into('main'))).issues['NTT-1'].status, 'Code Review');
});

test('two PRs of one repository into different bases each get their own base\'s rules in one run', async () => {
  const green = { runs: [{ name: 'build', status: 'completed', conclusion: 'success' }], statuses: [], suites: [] };
  const repos = reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1', { ...green, baseRefName: 'main' }), readyPr(2, 'NTT-2', 'b2', { ...green, baseRefName: 'feat/stack' })], 'liquibase-pro': [] });
  repos['liquibase-platform'].rules = { main: required('Run unit tests'), 'feat/stack': [] };
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] }, 'NTT-2': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  await run('advance', { github: makeGitHub(repos), fetch: jira.fetch, context: ctx(), env: { KEYS: '["NTT-1","NTT-2"]', SWEEP: 'false', DRY_RUN: 'false' } });
  assert.equal(issues['NTT-1'].status, 'Code Review');
  assert.equal(issues['NTT-2'].status, 'Ready for Test');
});

test('a refused read of the branch rules fails the ticket, it does not count as no rules', async () => {
  const repos = withRules([], {});
  repos['liquibase-platform'].rulesError = 403;
  const { core, issues } = await runWith(repos);
  assert.notEqual(core.failed, null);
  assert.equal(issues['NTT-1'].status, 'Code Review');
});

test('check runs alone, with no commit status, are enough to be green', async () => {
  const { jira } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1', { statuses: [] })] });
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
});

test('a failed check run that a newer run of the same check superseded does not block', async () => {
  const run = (id, at, conclusion, name = 'label') => ({ id, name, app: { id: 15368 }, status: 'completed', conclusion, started_at: at });
  const { jira } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1', { runs: [
    run(1, '2026-12-14T21:33:00Z', 'failure'), run(2, '2026-12-14T21:34:00Z', 'success'),
    run(4, '2026-12-14T21:30:00Z', 'success', 'Test Java 21'), run(3, '2026-12-14T21:36:00Z', 'success', 'Test Java 21')] })] });
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
});

test('the newest run of a check decides, also when it is the one that failed', async () => {
  const run = (id, at, conclusion) => ({ id, name: 'label', app: { id: 15368 }, status: 'completed', conclusion, started_at: at });
  const { jira } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1', { runs: [run(2, '2026-12-14T21:34:00Z', 'failure'), run(1, '2026-12-14T21:33:00Z', 'success')] })] });
  assert.equal(jira.issues['NTT-1'].status, 'Code Review');
  assert.match(comments(jira, 'NTT-1')[0], /failing checks: label/);
});

test('mergeability that settles on a retry counts', async () => {
  const { jira, github } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1', { mergeable: ['UNKNOWN', 'MERGEABLE'] })] });
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
  assert.equal(github.calls.filter(c => c[0] === 'graphql').length, 2);
});

test('a queued check suite with no check runs (an app that never reports) does not block', async () => {
  const { jira } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1', { suites: [{ app: { slug: 'some-app' }, status: 'queued', conclusion: null, latest_check_runs_count: 0 }, { app: { slug: 'github-actions' }, status: 'queued', conclusion: null, latest_check_runs_count: 0 }] })] });
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
});

test('one failing PR in liquibase-pro holds a ticket whose liquibase-platform PR is ready', async () => {
  const { jira } = await advance({
    platform: [readyPr(1, 'NTT-1', 'a1')],
    pro: [readyPr(2, 'NTT-1', 'b2', { runs: [{ name: 'Maven Plugin Tests', status: 'completed', conclusion: 'failure' }] })],
  });
  assert.equal(jira.issues['NTT-1'].status, 'Code Review');
});

test('a ticket with no open linked PR is neither moved nor commented', async () => {
  const { jira } = await advance({ platform: [readyPr(1, 'NTT-9', 'a1')] });
  assert.equal(writes(jira).length, 0);
});

// ---- AC 4: one status comment, edited in place ------------------------------

test('edits the status comment in place when the reasons change, and leaves it alone when they do not', async () => {
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const pending = reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1', { runs: [{ name: 'Web CI', status: 'queued', conclusion: null }] })], 'liquibase-pro': [] });
  await run('advance', { github: makeGitHub(pending), fetch: jira.fetch, context: ctx(), env });
  const [first] = issues['NTT-1'].comments;
  assert.match(adfText(first.body), /checks still running/);

  const failing = reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1', { runs: [{ name: 'Web CI', status: 'completed', conclusion: 'failure' }] })], 'liquibase-pro': [] });
  await run('advance', { github: makeGitHub(failing), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 1);
  assert.equal(issues['NTT-1'].comments[0].id, first.id);
  assert.match(adfText(issues['NTT-1'].comments[0].body), /failing checks: Web CI/);
  assert.equal(jira.calls.filter(c => c.method === 'PUT' && c.path.endsWith(`/comment/${first.id}?notifyUsers=false`)).length, 1);

  const before = jira.calls.length;
  await run('advance', { github: makeGitHub(failing), fetch: jira.fetch, context: ctx(), env });
  assert.equal(jira.calls.slice(before).filter(c => c.method !== 'GET').length, 0);
});

test('a check that finishes while others still run does not edit the status comment', async () => {
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const at = runs => makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1', { runs })], 'liquibase-pro': [] }));
  await run('advance', { github: at([{ name: 'API CI', status: 'in_progress' }, { name: 'Web CI', status: 'queued' }]), fetch: jira.fetch, context: ctx(), env });
  const before = jira.calls.length;
  await run('advance', { github: at([{ name: 'API CI', status: 'completed', conclusion: 'success' }, { name: 'Web CI', status: 'in_progress' }]), fetch: jira.fetch, context: ctx(), env });
  assert.equal(jira.calls.slice(before).filter(c => c.method !== 'GET').length, 0);
  assert.equal(issues['NTT-1'].comments.length, 1);
});

test('finds its status comment among more than one page of comments', async () => {
  const human = i => ({ id: String(i), author: { accountId: 'someone' }, body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: `note ${i}` }] }] } });
  const mine = { id: '500', author: { accountId: BOT }, body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '⏳ Ready for Test check: old' }] }] } };
  const many = [...Array.from({ length: 120 }, (_, i) => human(i + 1)), mine, ...Array.from({ length: 30 }, (_, i) => human(i + 200))];
  const { jira } = await advance({ issue: { comments: many }, platform: [readyPr(1, 'NTT-1', 'a1', { isDraft: true })] });
  assert.equal(jira.calls.filter(c => c.method === 'POST' && c.path.endsWith('/comment')).length, 0);
  assert.equal(jira.calls.filter(c => c.method === 'PUT' && c.path.endsWith('/comment/500?notifyUsers=false')).length, 1);
});

test('ignores a look-alike comment written by a person', async () => {
  const human = { id: '7', author: { accountId: 'someone' }, body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '⏳ Ready for Test check: quoted' }] }] } };
  const { jira } = await advance({ issue: { comments: [human] }, platform: [readyPr(1, 'NTT-1', 'a1', { isDraft: true })] });
  assert.equal(jira.issues['NTT-1'].comments.length, 2);
  assert.equal(adfText(jira.issues['NTT-1'].comments[0].body), '⏳ Ready for Test check: quoted');
});

test('cleans a duplicate status comment left by a run in the other repository', async () => {
  const mk = id => ({ id, author: { accountId: BOT }, body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '⏳ Ready for Test check: x' }] }] } });
  const { jira } = await advance({ issue: { comments: [mk('1'), mk('2')] }, platform: [readyPr(1, 'NTT-1', 'a1', { isDraft: true })] });
  assert.deepEqual(jira.issues['NTT-1'].comments.map(c => c.id), ['1']);
  assert.equal(jira.calls.filter(c => c.method === 'DELETE').length, 1);
});

test('a 403 on deleting a duplicate status comment is a warning, not a failed run', async () => {
  const mk = id => ({ id, author: { accountId: BOT }, body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '⏳ Ready for Test check: x' }] }] } });
  const { jira, core } = await advance({ issue: { comments: [mk('1'), mk('2')] }, platform: [readyPr(1, 'NTT-1', 'a1', { isDraft: true })], jiraOpts: { fail: { 'DELETE /rest/api/3/issue/NTT-1/comment/2$': 403 } } });
  assert.equal(core.failed, null);
  assert.ok(core.warnings.some(w => /Delete Own Comments/.test(w)));
  assert.equal(jira.issues['NTT-1'].comments.length, 2);
});

test('treats an emoji node Jira stored for the leading emoji as the same text', async () => {
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const repos = () => makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1', { isDraft: true })], 'liquibase-pro': [] }));
  await run('advance', { github: repos(), fetch: jira.fetch, context: ctx(), env });
  const c = issues['NTT-1'].comments[0];
  const lead = c.body.content[0].content[0];
  c.body.content[0].content.splice(0, 1, { type: 'emoji', attrs: { shortName: ':hourglass:', text: '⏳' } }, { ...lead, text: lead.text.slice(1) });
  const before = jira.calls.length;
  await run('advance', { github: repos(), fetch: jira.fetch, context: ctx(), env });
  assert.equal(jira.calls.slice(before).filter(x => x.method !== 'GET').length, 0);
});

// ---- AC 5: Ready for Test that stops passing --------------------------------

test('comments on a Ready for Test ticket that stops passing, never moves it, and does not repeat itself', async () => {
  const moved = { id: '9', author: { accountId: BOT }, body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '✅ All linked PRs approved and green: liquibase-platform#1 (b2b2b2b, approved by reviewer1). Moved to Ready for Test (was Code Review), assigned to Name of qa.' }] }] } };
  const issues = { 'NTT-1': { status: 'Ready for Test', assignee: 'qa', tester: 'qa', comments: [moved] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const repos = () => makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'b2b2b2b2', { runs: [{ name: 'Integration Tests', status: 'completed', conclusion: 'failure' }] })], 'liquibase-pro': [] }));
  await run('advance', { github: repos(), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].status, 'Ready for Test');
  assert.equal(transitions(jira).length, 0);
  assert.equal(issues['NTT-1'].comments.length, 2);
  assert.match(adfText(issues['NTT-1'].comments[1].body), /^⚠️ Ready for Test regression: a linked PR of this ticket no longer passes since it moved to Ready for Test\. It was not moved back\./);
  assert.match(adfText(issues['NTT-1'].comments[1].body), /liquibase-platform#1 \(b2b2b2b\): failing checks: Integration Tests/);
  await run('advance', { github: repos(), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 2);
});

test('a Ready for Test ticket whose PR only has checks running or mergeability pending gets nothing', async () => {
  const { jira } = await advance({ issue: { status: 'Ready for Test' }, platform: [readyPr(1, 'NTT-1', 'a1', {
    runs: [{ name: 'Web CI / build', status: 'in_progress', conclusion: null }], mergeable: ['UNKNOWN', 'UNKNOWN', 'UNKNOWN'],
  })] });
  assert.equal(writes(jira).length, 0);
});

test('a transition POST that errors after Jira applied it still assigns the Tester and comments', async () => {
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  const inner = jira.fetch;
  const fetch = async (url, opts = {}) => {
    const r = await inner(url, opts);
    return (opts.method === 'POST' && url.endsWith('/transitions')) ? { ...r, ok: false, status: 504, text: async () => 'gateway timeout' } : r;
  };
  const github = makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1')], 'liquibase-pro': [] }));
  const core = await run('advance', { github, fetch, context: ctx(), env: { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' } });
  assert.equal(core.failed, null);
  assert.equal(issues['NTT-1'].status, 'Ready for Test');
  assert.equal(issues['NTT-1'].assignee, 'qa');
  assert.match(adfText(issues['NTT-1'].comments.at(-1).body), /^✅ All linked PRs approved and green/);
});

const said = (id, text) => ({ id, author: { accountId: BOT }, created: '2026-12-01T10:00:00.000Z', body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } });

test('new commits on a Ready for Test ticket get one comment, even when green, and are not repeated', async () => {
  const moved = said('5', '✅ All linked PRs approved and green: liquibase-platform#1 (a1a1a1a, approved by reviewer1). Moved to Ready for Test (was Code Review), assigned to Name of qa.');
  const issues = { 'NTT-1': { status: 'Ready for Test', assignee: 'qa', tester: 'qa', comments: [moved] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const at = (sha, over = {}) => makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', sha, over)], 'liquibase-pro': [] }));
  await run('advance', { github: at('a1a1a1a1'), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 1, 'the head liquibot moved it at says nothing');
  await run('advance', { github: at('b2b2b2b2', { runs: [{ name: 'Web CI', status: 'in_progress' }] }), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 2);
  assert.match(adfText(issues['NTT-1'].comments[1].body), /has new commits since it moved to Ready for Test[\s\S]*\(b2b2b2b\): nothing failing \(new commits\)/);
  await run('advance', { github: at('b2b2b2b2'), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 2, 'the same commits going green say nothing more');
  await run('advance', { github: at('b2b2b2b2', { runs: [{ name: 'Web CI', status: 'completed', conclusion: 'failure' }] }), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 3, 'a failure on them is a new state');
  assert.match(adfText(issues['NTT-1'].comments[2].body), /no longer passes[\s\S]*failing checks: Web CI/);
  assert.equal(issues['NTT-1'].status, 'Ready for Test');
});

test('a push to a Ready for Test ticket before any CI starts is reported as new commits, not as failing', async () => {
  const moved = said('5', '✅ All linked PRs approved and green: liquibase-platform#1 (a1a1a1a, approved by reviewer1). Moved to Ready for Test (was Code Review), assigned to Name of qa.');
  const issues = { 'NTT-1': { status: 'Ready for Test', assignee: 'qa', tester: 'qa', comments: [moved] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const github = makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'b2b2b2b2', { runs: [], statuses: [], suites: [] })], 'liquibase-pro': [] }));
  await run('advance', { github, fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 2);
  assert.match(adfText(issues['NTT-1'].comments[1].body), /has new commits since it moved to Ready for Test[\s\S]*\(b2b2b2b\): nothing failing \(new commits\)/);
  assert.equal(issues['NTT-1'].status, 'Ready for Test');
});

test('a Ready for Test ticket a person moved gets its stale status comment fixed, and its next push reported', async () => {
  const issues = { 'NTT-1': { status: 'Ready for Test', assignee: 'qa', tester: 'qa', comments: [said('4', '🧪 Ready for Test check (dry run): every open linked PR is approved, green and conflict-free, so this ticket would move to Ready for Test now and be assigned to Name of qa. Nothing was changed.\nliquibase-platform#1 (a1a1a1a): approved by reviewer1, checks green, no conflicts')] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const at = sha => makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', sha)], 'liquibase-pro': [] }));
  await run('advance', { github: at('a1a1a1a1'), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 1);
  assert.equal(adfText(issues['NTT-1'].comments[0].body), '✅ Ready for Test check: this ticket is in Ready for Test; every linked PR passed when liquibot last checked.\nliquibase-platform#1 (a1a1a1a)');
  assert.equal(jira.calls.filter(c => c.method === 'POST').length, 0);
  await run('advance', { github: at('c3c3c3c3'), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 2);
  assert.match(adfText(issues['NTT-1'].comments[1].body), /\(c3c3c3c\): nothing failing \(new commits\)/);
});

test('a Ready for Test ticket liquibot never saw passing gets no regression comment, whatever its PRs say', async () => {
  const stays = said('6', '⏳ Ready for Test check: this ticket stays in Code Review until every open linked PR is approved, green and conflict-free.\nliquibase-platform#1 (a1a1a1a): conflicts');
  for (const comments of [[], [stays]]) {
    const { jira } = await advance({ issue: { status: 'Ready for Test', comments: [...comments] }, platform: [readyPr(1, 'NTT-1', 'a1a1a1a1', { mergeable: 'CONFLICTING' })] });
    assert.equal(jira.calls.filter(c => c.method === 'POST').length, 0, `${comments.length} earlier comment(s)`);
  }
});

test('dry run keeps regressions in the summary and leaves its would-move comment for the comparison', async () => {
  const would = said('7', '🧪 Ready for Test check (dry run): every open linked PR is approved, green and conflict-free, so this ticket would move to Ready for Test now. Nothing was changed.\nliquibase-platform#1 (a1a1a1a): approved by reviewer1, checks green, no conflicts');
  const { jira, core } = await advance({ env: { DRY_RUN: 'true' }, issue: { status: 'Ready for Test', comments: [would] }, platform: [readyPr(1, 'NTT-1', 'a1a1a1a1', { mergeable: 'CONFLICTING' })] });
  assert.equal(writes(jira).length, 0);
  assert.match(core.summaryText, /would report a regression \(dry run\)/);
});

test('dry run writes no comment on a ticket that would not move, and updates its would-move comment when that changes', async () => {
  let r = await advance({ env: { DRY_RUN: 'true' }, platform: [readyPr(1, 'NTT-1', 'a1', { isDraft: true })] });
  assert.equal(writes(r.jira).length, 0);
  assert.match(r.core.summaryText, /no comment in dry run/);
  const would = said('8', '🧪 Ready for Test check (dry run): every open linked PR is approved, green and conflict-free, so this ticket would move to Ready for Test now. Nothing was changed.');
  r = await advance({ env: { DRY_RUN: 'true' }, issue: { comments: [would] }, platform: [readyPr(1, 'NTT-1', 'a1', { isDraft: true })] });
  assert.equal(r.jira.calls.filter(c => c.method === 'PUT' && c.path.endsWith('/comment/8?notifyUsers=false')).length, 1);
  assert.match(comments(r.jira, 'NTT-1')[0], /^⏳ Ready for Test check: this ticket stays in Code Review[\s\S]*draft/);
});

test('a transition Jira refused while the ticket stayed in Code Review is an error, with no assignment or move comment', async () => {
  for (const code of [400, 503]) {
    const { jira, core } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1')], jiraOpts: { fail: { 'POST /rest/api/3/issue/NTT-1/transitions$': code } } });
    assert.equal(jira.issues['NTT-1'].status, 'Code Review', String(code));
    assert.equal(jira.calls.filter(c => c.path.endsWith('/assignee')).length, 0, String(code));
    assert.equal(jira.calls.filter(c => c.method === 'POST' && c.path.endsWith('/comment')).length, 0, String(code));
    assert.match(core.failed, /1 ticket/, String(code));
  }
});

test('a ticket a person moved in a failing state is reported once liquibot has seen it pass', async () => {
  const stays = said('6', '⏳ Ready for Test check: this ticket stays in Code Review until every open linked PR is approved, green and conflict-free.\nliquibase-platform#1 (a1a1a1a): failing checks: Browser E2E');
  const issues = { 'NTT-1': { status: 'Ready for Test', assignee: 'qa', tester: 'qa', comments: [stays] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const at = (sha, over = {}) => makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', sha, over)], 'liquibase-pro': [] }));
  const failing = { runs: [{ name: 'Browser E2E', status: 'completed', conclusion: 'failure' }] };
  await run('advance', { github: at('a1a1a1a1', failing), fetch: jira.fetch, context: ctx(), env });
  assert.equal(jira.calls.filter(c => c.method === 'POST').length, 0, 'never seen passing: nothing reported');
  assert.equal(adfText(issues['NTT-1'].comments[0].body), '✅ Ready for Test check: this ticket is in Ready for Test.\nliquibase-platform#1 (a1a1a1a)', 'no passed marker for a failing hand move');
  await run('advance', { github: at('a1a1a1a1', failing), fetch: jira.fetch, context: ctx(), env });
  assert.equal(jira.calls.filter(c => c.method === 'POST').length, 0, 'still nothing on the second run');
  await run('advance', { github: at('a1a1a1a1'), fetch: jira.fetch, context: ctx(), env });
  assert.match(adfText(issues['NTT-1'].comments[0].body), /every linked PR passed when liquibot last checked\.\nliquibase-platform#1 \(a1a1a1a\)$/);
  assert.equal(jira.calls.filter(c => c.method === 'POST').length, 0, 'recorded by an edit');
  await run('advance', { github: at('d4d4d4d4', failing), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 2);
  assert.match(adfText(issues['NTT-1'].comments[1].body), /no longer passes[\s\S]*\(d4d4d4d\): failing checks: Browser E2E \(new commits\)/);
  await run('advance', { github: at('d4d4d4d4'), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.length, 2, 'the reported commits going green post nothing');
  assert.match(adfText(issues['NTT-1'].comments[0].body), /liquibase-platform#1 \(d4d4d4d\)$/, 'and become the new reference');
});

test('checks that finish do not repeat a regression that stays the same', async () => {
  const moved = said('5', '✅ All linked PRs approved and green: liquibase-platform#1 (a1a1a1a, approved by r), liquibase-pro#2 (b2b2b2b, approved by r).');
  const issues = { 'NTT-1': { status: 'Ready for Test', assignee: 'qa', tester: 'qa', comments: [moved] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const at = runs => makeGitHub(reposWith({
    'liquibase-platform': [readyPr(1, 'NTT-1', 'a1a1a1a1', { mergeable: 'CONFLICTING' })],
    'liquibase-pro': [readyPr(2, 'NTT-1', 'c3c3c3c3', { runs })] }));
  await run('advance', { github: at([{ name: 'Maven Plugin Tests', status: 'in_progress' }]), fetch: jira.fetch, context: ctx(), env });
  await run('advance', { github: at([{ name: 'Maven Plugin Tests', status: 'completed', conclusion: 'success' }]), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].comments.filter(c => adfText(c.body).includes('regression')).length, 1);
});

test('a Tester that cannot be assigned fails the run, and the move comment says so', async () => {
  const { jira, core } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1')], jiraOpts: { fail: { 'PUT /rest/api/3/issue/NTT-1/assignee$': 400 } } });
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
  assert.match(comments(jira, 'NTT-1').at(-1), /could not assign Name of qa, see the workflow run/);
  assert.match(core.failed, /1 ticket/);
});

test('the runs after a live move write nothing, even after the ticket waited in Code Review', async () => {
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' };
  const at = runs => makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1a1a1a1', runs ? { runs } : {})], 'liquibase-pro': [] }));
  await run('advance', { github: at([{ name: 'Web CI', status: 'in_progress' }]), fetch: jira.fetch, context: ctx(), env });
  await run('advance', { github: at(), fetch: jira.fetch, context: ctx(), env });
  assert.equal(issues['NTT-1'].status, 'Ready for Test');
  const before = jira.calls.length;
  await run('advance', { github: at(), fetch: jira.fetch, context: ctx(), env });
  await run('advance', { github: at(), fetch: jira.fetch, context: ctx(), env });
  assert.deepEqual(jira.calls.slice(before).filter(c => c.method !== 'GET').map(c => `${c.method} ${c.path}`), []);
});

test('a passing comment from an earlier stay in Ready for Test does not count after a hand move in a failing state', async () => {
  const oldMove = { ...said('5', '✅ All linked PRs approved and green: liquibase-platform#1 (a1a1a1a, approved by r). Moved to Ready for Test (was Code Review), assigned to Name of qa.'), created: '2026-12-01T10:00:00.000Z', updated: '2026-12-01T10:00:00.000Z' };
  const waiting = { ...said('6', '⏳ Ready for Test check: this ticket stays in Code Review until every open linked PR is approved, green and conflict-free.\nliquibase-platform#1 (b2b2b2b): failing checks: Browser E2E'), created: '2026-11-30T10:00:00.000Z', updated: '2026-12-05T10:00:00.000Z' };
  const failing = { runs: [{ name: 'Browser E2E', status: 'completed', conclusion: 'failure' }] };
  const { jira } = await advance({ issue: { status: 'Ready for Test', comments: [waiting, oldMove] }, platform: [readyPr(1, 'NTT-1', 'b2b2b2b2', failing)] });
  assert.equal(jira.calls.filter(c => c.method === 'POST').length, 0);
});

test('dry run leaves a would-move comment alone when the ticket a person moved passes', async () => {
  const would = said('7', '🧪 Ready for Test check (dry run): every open linked PR is approved, green and conflict-free, so this ticket would move to Ready for Test now. Nothing was changed.\nliquibase-platform#1 (a1a1a1a): approved by reviewer1, checks green, no conflicts');
  const stays = said('8', '⏳ Ready for Test check: this ticket stays in Code Review until every open linked PR is approved, green and conflict-free.\nliquibase-platform#1 (a1a1a1a): checks still running');
  for (const comments of [[would], [stays]]) {
    const { jira } = await advance({ env: { DRY_RUN: 'true' }, issue: { status: 'Ready for Test', comments: [...comments] }, platform: [readyPr(1, 'NTT-1', 'a1a1a1a1')] });
    assert.equal(writes(jira).length, 0);
  }
});

test('a Ready for Test ticket liquibot never commented on gets nothing for a green PR', async () => {
  const { jira } = await advance({ issue: { status: 'Ready for Test' }, platform: [readyPr(1, 'NTT-1', 'a1')] });
  assert.equal(writes(jira).length, 0);
});

test('writes nothing for a ticket in another status even when its PR is not ready', async () => {
  for (const status of ['Development', 'Done']) {
    const { jira } = await advance({ issue: { status }, platform: [readyPr(1, 'NTT-1', 'a1', { isDraft: true })], env: { DRY_RUN: 'true' } });
    assert.equal(writes(jira).length, 0, status);
  }
});

test('a Ready for Test ticket that still passes gets nothing', async () => {
  const { jira } = await advance({ issue: { status: 'Ready for Test' }, platform: [readyPr(1, 'NTT-1', 'a1')] });
  assert.equal(writes(jira).length, 0);
});

// ---- AC 6: only Code Review -> Ready for Test -------------------------------

for (const status of ['Development', 'Ready to Merge', 'UAT', 'Done', 'To Do']) {
  test(`writes nothing for a ticket in ${status}`, async () => {
    const { jira } = await advance({ issue: { status }, platform: [readyPr(1, 'NTT-1', 'a1')] });
    assert.equal(writes(jira).length, 0);
    assert.equal(jira.issues['NTT-1'].status, status);
  });
}

test('does not move when the ticket left Code Review before the transition', async () => {
  const { jira } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1')], jiraOpts: { statusAfterFirstRead: { 'NTT-1': 'Ready for Test' } } });
  assert.equal(transitions(jira).length, 0);
  assert.equal(jira.calls.filter(c => c.method === 'POST' && c.path.endsWith('/comment')).length, 0);
});

test('a PR approved in a repository that requires no review (reviewDecision null) counts as approved', async () => {
  const { jira } = await advance({ platform: [readyPr(1, 'NTT-1', 'a1', { reviewDecision: null })] });
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
});

test('a transition another run applied first (Jira answers 400) is left to that run: no second comment', async () => {
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  const inner = jira.fetch;
  const fetch = async (url, opts = {}) => {
    if (opts.method === 'POST' && url.endsWith('/transitions')) {
      issues['NTT-1'].status = 'Ready for Test';
      return { ok: false, status: 400, headers: { get: () => null }, text: async () => 'transition is not valid' };
    }
    return inner(url, opts);
  };
  const github = makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1')], 'liquibase-pro': [] }));
  const core = await run('advance', { github, fetch, context: ctx(), env: { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' } });
  assert.equal(core.failed, null);
  assert.equal(issues['NTT-1'].comments.length, 0);
  assert.equal(jira.calls.filter(c => c.method === 'PUT' && c.path.endsWith('/assignee')).length, 0);
});

test('a duplicate status comment the other run already deleted (404) does not fail the run', async () => {
  const mk = id => ({ id, author: { accountId: BOT }, body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '⏳ Ready for Test check: x' }] }] } });
  const { core } = await advance({ issue: { comments: [mk('1'), mk('2')] }, platform: [readyPr(1, 'NTT-1', 'a1', { isDraft: true })], jiraOpts: { fail: { 'DELETE .*/comment/2$': 404 } } });
  assert.equal(core.failed, null);
});

test('does not move, and fails the run, when no transition leads to Ready for Test', async () => {
  const { jira, core } = await advance({ issue: { transitions: ['Development', 'Done'] }, platform: [readyPr(1, 'NTT-1', 'a1')] });
  assert.equal(transitions(jira).length, 0);
  assert.match(core.failed, /1 ticket/);
});

test('uses only the transition whose destination is Ready for Test, whatever its name', async () => {
  const named = [{ name: 'Ready for Test', to: 'Development' }, { name: 'Send to QA', to: 'Ready for Test' }];
  const { jira } = await advance({ issue: { transitions: named }, platform: [readyPr(1, 'NTT-1', 'a1')] });
  assert.equal(transitions(jira)[0].body.transition.id, '11');
  assert.equal(jira.issues['NTT-1'].status, 'Ready for Test');
});

// ---- AC 7: dry run ----------------------------------------------------------

test('dry run never transitions or assigns, and says what it would do', async () => {
  const { jira, core } = await advance({ env: { DRY_RUN: 'true' }, platform: [readyPr(1, 'NTT-1', 'a1')] });
  assert.equal(transitions(jira).length, 0);
  assert.equal(jira.calls.filter(c => c.path.endsWith('/assignee')).length, 0);
  assert.equal(jira.issues['NTT-1'].status, 'Code Review');
  assert.match(comments(jira, 'NTT-1')[0], /^🧪 Ready for Test check \(dry run\): .*would move to Ready for Test now and be assigned to Name of qa\. Nothing was changed\./s);
  assert.match(core.summaryText, /would move/);
});

test('anything but an explicit false is a dry run', async () => {
  for (const DRY_RUN of ['', 'TRUE', 'yes']) {
    const { jira } = await advance({ env: { DRY_RUN }, platform: [readyPr(1, 'NTT-1', 'a1')] });
    assert.equal(transitions(jira).length, 0, `DRY_RUN=${DRY_RUN}`);
  }
});

// ---- Rows 11 and 12: idempotence and errors ---------------------------------

test('a second run with nothing new writes nothing', async () => {
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  const env = { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'true' };
  const repos = () => makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1')], 'liquibase-pro': [] }));
  await run('advance', { github: repos(), fetch: jira.fetch, context: ctx(), env });
  const before = jira.calls.length;
  await run('advance', { github: repos(), fetch: jira.fetch, context: ctx(), env });
  assert.equal(jira.calls.slice(before).filter(c => c.method !== 'GET').length, 0);
});

test('an API error on one ticket fails the run after the other tickets are done', async () => {
  const issues = {
    'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] },
    'NTT-2': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] },
  };
  const jira = makeJira(issues, { fail: { 'GET /rest/api/3/issue/NTT-1$': 400 } });
  const github = makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1'), readyPr(2, 'NTT-2', 'b2')], 'liquibase-pro': [] }));
  const core = await run('advance', { github, fetch: jira.fetch, context: ctx(), env: { KEYS: '["NTT-1","NTT-2"]', SWEEP: 'false', DRY_RUN: 'false' } });
  assert.equal(issues['NTT-2'].status, 'Ready for Test');
  assert.match(core.failed, /1 ticket/);
  assert.ok(core.errors.some(e => e.includes('NTT-1')));
});

test('retries a Jira read that answers 503, but never retries a comment POST', async () => {
  let reads = 0;
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues);
  const flaky = async (url, opts = {}) => {
    const u = new URL(url);
    if ((opts.method || 'GET') === 'GET' && u.pathname === '/rest/api/3/issue/NTT-1' && reads++ === 0) {
      return { ok: false, status: 503, headers: { get: () => null }, text: async () => 'busy' };
    }
    if (opts.method === 'POST' && u.pathname.endsWith('/comment')) {
      jira.calls.push({ method: 'POST', path: u.pathname });
      return { ok: false, status: 503, headers: { get: () => null }, text: async () => 'busy' };
    }
    return jira.fetch(url, opts);
  };
  const github = makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1', { isDraft: true })], 'liquibase-pro': [] }));
  const core = await run('advance', { github, fetch: flaky, context: ctx(), env: { KEYS: '["NTT-1"]', SWEEP: 'false', DRY_RUN: 'false' } });
  assert.ok(reads >= 2);
  assert.equal(jira.calls.filter(c => c.method === 'POST' && c.path.endsWith('/comment')).length, 1);
  assert.match(core.failed, /1 ticket/);
});

test('stops before touching Jira when the Jira credentials are missing', async () => {
  const jira = makeJira({});
  const github = makeGitHub(reposWith({ 'liquibase-platform': [], 'liquibase-pro': [] }));
  const core = await run('advance', { github, fetch: jira.fetch, context: ctx(), env: { KEYS: '[]', SWEEP: 'true', JIRA_TOKEN: '' } });
  assert.match(core.failed, /DOCS_AGENT_JIRA/);
  assert.equal(jira.calls.length, 0);
});

// ---- Row 8: which tickets a run looks at -------------------------------------

test('sweeps the Code Review and Ready for Test tickets of the listed projects from JQL', async () => {
  const issues = { 'NTT-1': { status: 'Code Review', assignee: 'dev', tester: 'qa', comments: [] } };
  const jira = makeJira(issues, { jql: ['NTT-1'] });
  const github = makeGitHub(reposWith({ 'liquibase-platform': [readyPr(1, 'NTT-1', 'a1')], 'liquibase-pro': [] }));
  await run('advance', { github, fetch: jira.fetch, context: ctx(), env: { KEYS: '[]', SWEEP: 'true', DRY_RUN: 'false' } });
  const search = jira.calls.find(c => c.path === '/rest/api/3/search/jql');
  assert.equal(search.body.jql, 'project in ("NTT") AND status in ("Code Review", "Ready for Test")');
  assert.equal(issues['NTT-1'].status, 'Ready for Test');
});

test('finds the ticket from the PRs of a workflow_run payload', async () => {
  const github = makeGitHub(reposWith({ 'liquibase-platform': [readyPr(7, 'NTT-42', 'c3'), readyPr(8, 'NTT-43', 'd4')] }));
  github.rest.pulls.get = async p => ({ data: { number: p.pull_number, state: 'open', title: 'NTT-42 fix', head: { ref: 'feat/ntt-42-and-NTT-44' }, body: 'see ntt-45 and SECURE-1' } });
  const payload = { workflow_run: { head_sha: 'c3', head_repository: { full_name: 'liquibase/liquibase-platform' }, pull_requests: [{ number: 7 }] } };
  const core = await run('find', { github, context: ctx('workflow_run', payload) });
  assert.deepEqual(JSON.parse(core.outputs.keys), ['NTT-42', 'NTT-44', 'NTT-45']);
  assert.equal(core.outputs.sweep, 'false');
  assert.equal(core.outputs.has_work, 'true');
});

test('falls back to the PRs of the head commit when the payload lists none, closed ones included', async () => {
  const commitPulls = { c3: [
    { number: 7, state: 'open', title: 'NTT-42 fix', head: { ref: 'feat/x' }, body: null },
    { number: 6, state: 'closed', title: 'NTT-99 old', head: { ref: 'feat/y' }, body: null },
  ] };
  const github = makeGitHub(reposWith({ 'liquibase-platform': [readyPr(7, 'NTT-42', 'c3')] }), { commitPulls });
  const payload = { workflow_run: { head_sha: 'c3', head_repository: { full_name: 'liquibase/liquibase-platform' }, pull_requests: [] } };
  const core = await run('find', { github, context: ctx('workflow_run', payload) });
  assert.deepEqual(JSON.parse(core.outputs.keys), ['NTT-42', 'NTT-99']);
  assert.ok(github.calls.some(c => c[0] === 'commit.pulls'));
  assert.ok(!github.calls.some(c => c[0] === 'pulls.get'));
});

test('a run with no ticket key reads no vault (has_work false)', async () => {
  const github = makeGitHub(reposWith({ 'liquibase-platform': [readyPr(7, 'NTT-42', 'c3', {})] }));
  github.rest.pulls.get = async () => ({ data: { number: 7, state: 'open', title: 'chore: bump', head: { ref: 'deps' }, body: null } });
  const payload = { workflow_run: { head_sha: 'c3', head_repository: { full_name: 'liquibase/liquibase-platform' }, pull_requests: [{ number: 7 }] } };
  const core = await run('find', { github, context: ctx('workflow_run', payload) });
  assert.equal(core.outputs.has_work, 'false');
});

test('schedule and a manual run without a ticket sweep; a manual run with a ticket checks only it', async () => {
  const github = makeGitHub({});
  let core = await run('find', { github, context: ctx('schedule') });
  assert.equal(core.outputs.sweep, 'true');
  core = await run('find', { github, context: ctx('workflow_dispatch'), env: { TICKET: '' } });
  assert.equal(core.outputs.sweep, 'true');
  core = await run('find', { github, context: ctx('workflow_dispatch'), env: { TICKET: ' ntt-12 ' } });
  assert.deepEqual(JSON.parse(core.outputs.keys), ['NTT-12']);
  assert.equal(core.outputs.sweep, 'false');
  core = await run('find', { github, context: ctx('workflow_dispatch'), env: { TICKET: 'SECURE-1' } });
  assert.match(core.failed, /not a ticket key/);
});

test('refuses pull_request and other events', async () => {
  for (const ev of ['pull_request', 'pull_request_target', 'pull_request_review', 'push']) {
    const core = await run('find', { github: makeGitHub({}), context: ctx(ev) });
    assert.match(core.failed, /Unsupported event/, ev);
  }
});

// ---- Rows 8, 9 and 10: the workflow file itself -------------------------------

test('the job runs only for workflow_run from this repository, schedule and workflow_dispatch from the default branch', () => {
  const wf = loadWorkflow();
  const cond = wf.jobs.advance.if;
  assert.match(cond, /github\.event_name == 'workflow_dispatch' && github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/);
  assert.match(cond, /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/);
  assert.doesNotMatch(JSON.stringify(wf), /actions\/checkout|liquibase\/build-logic\/\.github\/actions\/checkout/);
});

test('one queue per repository that keeps up to 100 pending runs', () => {
  const c = loadWorkflow().jobs.advance.concurrency;
  assert.equal(c['cancel-in-progress'], false);
  assert.equal(c.queue, 'max');
  assert.doesNotMatch(c.group, /\$\{\{/);
});

test('the installation token covers only the listed repositories, read-only', () => {
  const t = step('token').with;
  assert.equal(t.repositories, '${{ inputs.repositories }}');
  const perms = Object.entries(t).filter(([k]) => k.startsWith('permission-'));
  assert.deepEqual(perms.map(([k, v]) => `${k}=${v}`).sort(), ['permission-checks=read', 'permission-pull-requests=read', 'permission-statuses=read']);
  assert.equal(step('advance')['with']['github-token'], '${{ steps.token.outputs.token }}');
});

test('dry_run defaults to true, and every caller names its repositories', () => {
  const inputs = loadWorkflow().on.workflow_call.inputs;
  assert.equal(inputs.dry_run.default, true);
  assert.equal(inputs.repositories.required, true);
  assert.equal(inputs.repositories.default, undefined);
});

test('skips the runs Dependabot started, and skipped or cancelled runs', () => {
  const cond = loadWorkflow().jobs.advance.if;
  assert.match(cond, /workflow_run\.actor\.login != 'dependabot\[bot\]'/);
  assert.match(cond, /!contains\(fromJSON\('\["skipped","cancelled"\]'\), github\.event\.workflow_run\.conclusion\)/);
});

test('a sweep that finds nothing reads no PR list and no comment', async () => {
  const jira = makeJira({}, { jql: [] });
  const github = makeGitHub(reposWith({ 'liquibase-platform': [], 'liquibase-pro': [] }));
  await run('advance', { github, fetch: jira.fetch, context: ctx(), env: { KEYS: '[]', SWEEP: 'true', DRY_RUN: 'false' } });
  assert.equal(github.calls.length, 0);
  assert.deepEqual(jira.calls.map(c => c.path), ['/rest/api/3/search/jql']);
});

test('the caller cannot choose the Jira host, the statuses or the Tester field', () => {
  const inputs = Object.keys(loadWorkflow().on.workflow_call.inputs).sort();
  assert.deepEqual(inputs, ['dry_run', 'project_keys', 'repositories', 'ticket']);
  const env = step('advance').env;
  assert.equal(env.JIRA_BASE_URL, 'https://datical.atlassian.net');
  assert.equal(env.SOURCE_STATUS, 'Code Review');
  assert.equal(env.TARGET_STATUS, 'Ready for Test');
  assert.equal(env.TESTER_FIELD, 'customfield_10702');
});

test('each vault read exports only the keys the job uses', () => {
  assert.equal(step('jira-vault').with.keys, 'DOCS_AGENT_JIRA_USER DOCS_AGENT_JIRA_API_TOKEN');
  assert.equal(step('app-vault').with.keys, 'LIQUIBASE_GITHUB_APP_ID LIQUIBASE_GITHUB_APP_PRIVATE_KEY');
});

test('vault and token steps run only when there is work', () => {
  for (const id of ['jira-vault', 'app-vault', 'token', 'advance']) {
    assert.equal(step(id).if, "steps.find.outputs.has_work == 'true'", id);
  }
});

