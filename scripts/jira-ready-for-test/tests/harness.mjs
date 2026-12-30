// Runs the github-script steps of jira-advance-to-ready-for-test.yml against
// in-memory GitHub and Jira stand-ins. The scripts are taken from the workflow
// file itself (mikefarah yq), so the tests exercise the code that ships.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
export const WORKFLOW = path.resolve(here, '../../../.github/workflows/jira-advance-to-ready-for-test.yml');

export function loadWorkflow() {
  const out = spawnSync('yq', ['-o=json', '.', WORKFLOW], { encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`yq failed on ${WORKFLOW}: ${out.stderr}`);
  return JSON.parse(out.stdout);
}

export function step(id) {
  const wf = loadWorkflow();
  const s = wf.jobs.advance.steps.find(x => x.id === id);
  if (!s) throw new Error(`no step with id ${id}`);
  return s;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

export function makeCore() {
  const core = {
    outputs: {}, failed: null, warnings: [], errors: [], summaryText: '',
    setOutput(k, v) { core.outputs[k] = v; },
    setFailed(m) { core.failed = m; },
    warning(m) { core.warnings.push(String(m)); },
    error(m) { core.errors.push(String(m)); },
    info() {},
  };
  const summary = {
    addHeading(t) { core.summaryText += `${t}\n`; return summary; },
    addRaw(t) { core.summaryText += t; return summary; },
    addTable(rows) { core.summaryText += JSON.stringify(rows); return summary; },
    async write() { return summary; },
  };
  core.summary = summary;
  return core;
}

// GitHub stand-in. repos: { name: { prs: [...], details: { number: {...} } } }
// A PR: { number, title, body, head: { ref, sha }, state }.
// details[number]: { isDraft, mergeable (string or list, one per call), reviewDecision,
//   reviews: [{ state, login }], runs: [{ name, status, conclusion }],
//   statuses: [{ context, state }], suites: [{ app, status, conclusion, latest_check_runs_count }] }
export function makeGitHub(repos, { commitPulls = {} } = {}) {
  const calls = [];
  const repo = name => {
    if (!repos[name]) throw Object.assign(new Error(`Not Found: ${name}`), { status: 404 });
    return repos[name];
  };
  const bySha = (name, sha) => {
    const r = repo(name);
    const pr = r.prs.find(p => p.head.sha === sha);
    if (!pr) throw new Error(`unknown sha ${sha} in ${name}`);
    return r.details[pr.number];
  };
  const github = {
    calls,
    rest: {
      pulls: {
        list: async p => { calls.push(['pulls.list', p.repo]); return { data: repo(p.repo).prs.filter(x => x.state === 'open') }; },
        get: async p => { calls.push(['pulls.get', p.repo, p.pull_number]); return { data: repo(p.repo).prs.find(x => x.number === p.pull_number) }; },
      },
      repos: {
        listPullRequestsAssociatedWithCommit: async p => { calls.push(['commit.pulls', p.commit_sha]); return { data: commitPulls[p.commit_sha] || [] }; },
        getCombinedStatusForRef: async p => { calls.push(['status', p.repo, p.ref]); return { data: { statuses: bySha(p.repo, p.ref).statuses || [] } }; },
        // repos[name].rules: ruleset rules, one list for every branch or { branch: list } (none by default);
        // rulesError: the read fails.
        getBranchRules: async p => { calls.push(['rules', p.repo, p.branch]); const r = repo(p.repo); if (r.rulesError) throw Object.assign(new Error('Forbidden'), { status: r.rulesError }); return { data: (Array.isArray(r.rules) ? r.rules : r.rules?.[p.branch]) || [] }; },
      },
      checks: {
        listForRef: async p => { calls.push(['check-runs', p.repo, p.ref]); return { data: bySha(p.repo, p.ref).runs || [] }; },
        listSuitesForRef: async p => { calls.push(['check-suites', p.repo, p.ref]); return { data: bySha(p.repo, p.ref).suites || [] }; },
      },
    },
    paginate: async (fn, params) => (await fn(params)).data,
    graphql: async (query, v) => {
      calls.push(['graphql', v.repo, v.number]);
      const d = repo(v.repo).details[v.number];
      const pr = repo(v.repo).prs.find(x => x.number === v.number);
      let mergeable = d.mergeable;
      if (Array.isArray(mergeable)) mergeable = d.mergeable.length > 1 ? d.mergeable.shift() : d.mergeable[0];
      return { repository: { pullRequest: {
        isDraft: !!d.isDraft, mergeable, reviewDecision: d.reviewDecision ?? null, headRefOid: pr.head.sha,
        baseRefName: d.baseRefName ?? 'main',
        latestOpinionatedReviews: { nodes: (d.reviews || []).map(r => ({ state: r.state, author: { login: r.login } })) },
      } } };
    },
  };
  return github;
}

// Jira stand-in. issues: { KEY: { status, assignee, tester, comments: [{ id, author, body }], transitions } }
export const BOT = 'bot-account';
export function makeJira(issues, { fail = {}, jql = [], statusAfterFirstRead = {} } = {}) {
  const calls = [];
  let nextId = 1000;
  const reads = {};
  const json = (status, body) => ({
    ok: status >= 200 && status < 300, status,
    headers: { get: () => null },
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
    json: async () => body,
  });
  const user = u => (u ? { accountId: u, displayName: `Name of ${u}` } : null);
  const fetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const u = new URL(url);
    const p = u.pathname;
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, path: p + u.search, body });
    for (const [pattern, status] of Object.entries(fail)) {
      if (`${method} ${p}`.match(new RegExp(pattern))) return json(status, { errorMessages: ['boom'] });
    }
    if (p === '/rest/api/3/myself') return json(200, { accountId: BOT });
    if (p === '/rest/api/3/search/jql' && method === 'POST') {
      return json(200, { issues: jql.map(key => ({ key })), isLast: true });
    }
    let m = p.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+)(\/.*)?$/);
    if (!m) return json(404, {});
    const [, key, rest = ''] = m;
    const issue = issues[key];
    if (!issue) return json(404, { errorMessages: ['Issue does not exist'] });
    if (rest === '' && method === 'GET') {
      reads[key] = (reads[key] || 0) + 1;
      if (reads[key] > 1 && statusAfterFirstRead[key]) issue.status = statusAfterFirstRead[key];
      return json(200, { key, fields: {
        status: { name: issue.status }, assignee: user(issue.assignee), customfield_10702: user(issue.tester),
      } });
    }
    if (rest === '/transitions' && method === 'GET') {
      const transitions = issue.transitions || ['Development', 'Code Review', 'Ready for Test', 'Done'];
      // An entry is a destination name, or { name, to } for a transition named unlike its destination.
      return json(200, { transitions: transitions.map((t, i) => ({ id: String(10 + i), name: t.name ?? t, to: { name: t.to ?? t } })) });
    }
    if (rest === '/transitions' && method === 'POST') {
      const transitions = issue.transitions || ['Development', 'Code Review', 'Ready for Test', 'Done'];
      const t = transitions[Number(body.transition.id) - 10];
      issue.status = t.to ?? t;
      return json(204);
    }
    if (rest === '/assignee' && method === 'PUT') { issue.assignee = body.accountId; return json(204); }
    if (rest === '/comment' && method === 'GET') {
      const startAt = Number(u.searchParams.get('startAt') || 0);
      const max = Number(u.searchParams.get('maxResults') || 50);
      const all = issue.comments || [];
      return json(200, { startAt, total: all.length, comments: all.slice(startAt, startAt + max) });
    }
    if (rest === '/comment' && method === 'POST') {
      const now = new Date(Date.now() + nextId).toISOString();
      const c = { id: String(nextId++), author: { accountId: BOT }, body: body.body, created: now, updated: now };
      (issue.comments = issue.comments || []).push(c);
      return json(201, c);
    }
    m = rest.match(/^\/comment\/(\d+)$/);
    if (m && method === 'PUT') {
      const c = issue.comments.find(x => x.id === m[1]);
      c.body = body.body;
      c.updated = new Date(Date.now() + nextId++).toISOString();
      return json(200, c);
    }
    if (m && method === 'DELETE') {
      issue.comments = issue.comments.filter(x => x.id !== m[1]);
      return json(204);
    }
    return json(404, {});
  };
  return { fetch, calls, issues };
}

export const ENV = {
  PROJECT_KEYS: 'NTT',
  REPOSITORIES: 'liquibase-platform,liquibase-pro',
  SOURCE_STATUS: 'Code Review',
  TARGET_STATUS: 'Ready for Test',
  TESTER_FIELD: 'customfield_10702',
  JIRA_BASE_URL: 'https://example.atlassian.net',
  JIRA_EMAIL: 'bot@example.com',
  JIRA_TOKEN: 'secret',
};

export async function run(id, { github, core = makeCore(), context, env = {}, fetch }) {
  const script = step(id).with.script;
  const fn = new AsyncFunction('github', 'context', 'core', 'fetch', 'process', 'setTimeout', script);
  const fakeProcess = { env: { ...ENV, ...env } };
  const instant = cb => { cb(); return 0; };
  await fn(github, context, core, fetch, fakeProcess, instant);
  return core;
}

// Plain text of an ADF document, the way the workflow compares comments.
export function adfText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text;
  if (node.type === 'emoji') return (node.attrs && node.attrs.text) || '';
  const sep = node.type === 'doc' || node.type === 'bulletList' ? '\n' : '';
  return (node.content || []).map(adfText).join(sep);
}

// A PR that passes every rule; override fields per test.
export function readyPr(number, key, sha, over = {}) {
  return {
    pr: { number, title: `${key}: change`, body: '', head: { ref: `feat/${key.toLowerCase()}`, sha }, state: 'open' },
    details: {
      isDraft: false, mergeable: 'MERGEABLE', reviewDecision: 'APPROVED',
      reviews: [{ state: 'APPROVED', login: `reviewer${number}` }],
      runs: [{ name: 'Integration Tests / test', status: 'completed', conclusion: 'success' },
        { name: 'lint', status: 'completed', conclusion: 'skipped' }],
      statuses: [{ context: 'fossa', state: 'success' }],
      suites: [{ app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success', latest_check_runs_count: 2 }],
      ...over,
    },
  };
}

export function reposWith(spec) {
  const repos = {};
  for (const [name, prs] of Object.entries(spec)) {
    repos[name] = { prs: prs.map(x => x.pr), details: Object.fromEntries(prs.map(x => [x.pr.number, x.details])) };
  }
  return repos;
}
