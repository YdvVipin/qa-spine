import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { TraceStore, recordRequirement } from '../src/trace/store.ts';
import { createInspector, startInspector } from '../src/inspector/server.ts';
import { reviewExport } from '../src/server.ts';
import { ingestJunit } from '../src/junit.ts';
import { recordRetraction } from '../src/retract.ts';
import { releaseView, decideRelease } from '../src/release-view.ts';

const ai = { producer: 'ai' as const, model: 'claude-opus-5', promptVersion: 'sha256:abc' };

/** Boots the inspector on an ephemeral port and hands back a fetch bound to it. */
async function serve(store: TraceStore, t: TestContext) {
  const server = createInspector(store);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  return (path: string, init?: RequestInit) => fetch(base + path, init);
}

function seed(store: TraceStore) {
  const req = store.record({
    type: 'requirement',
    sourceRef: 'PROJ-7',
    content: { text: 'The dashboard must load fast.' },
    provenance: { producer: 'human' },
  });
  const finding = store.record({
    type: 'finding',
    content: { category: 'vague_qualifier', quote: 'fast', confidence: 'high' },
    provenance: ai,
    links: [{ to: req.id, relation: 'derived_from' }],
  });
  return { req, finding };
}

test('the artifact list renders newest first and filters by type', async (t) => {
  const store = new TraceStore(':memory:');
  const { finding } = seed(store);
  const api = await serve(store, t);

  const all = await (await api('/api/artifacts')).json();
  assert.equal(all.artifacts.length, 2);
  assert.equal(all.artifacts[0].id, finding.id, 'reverse-chronological');

  const findings = await (await api('/api/artifacts?type=finding')).json();
  assert.deepEqual(
    findings.artifacts.map((a: { id: string }) => a.id),
    [finding.id],
  );

  assert.equal((await api('/api/artifacts?type=nonsense')).status, 400);
});

test('a chain request carries provenance through to the UI', async (t) => {
  const store = new TraceStore(':memory:');
  const { req, finding } = seed(store);
  const api = await serve(store, t);

  const chain = await (await api(`/api/chain/${finding.id}`)).json();
  assert.equal(chain.root.id, finding.id);
  assert.deepEqual(chain.upstream, [req.id]);
  assert.equal(chain.root.provenance.model, 'claude-opus-5');
  assert.equal((await api('/api/chain/finding_nope')).status, 404);
});

test('reviewing is one of two human-authored writes, and it lands as a linked artifact', async (t) => {
  const store = new TraceStore(':memory:');
  const { finding } = seed(store);
  const api = await serve(store, t);

  const res = await api('/api/review', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ artifactId: finding.id, verdict: 'bad', note: 'quote is out of context' }),
  });
  assert.equal(res.status, 200);

  const review = store.list('review')[0];
  assert.equal(review.provenance.producer, 'human', 'the one write is human-authored');
  assert.deepEqual(store.edgesFrom(review.id).map((e) => [e.relation, e.toArtifactId]), [
    ['reviews', finding.id],
  ]);
});

test('bad review payloads are rejected rather than stored', async (t) => {
  const store = new TraceStore(':memory:');
  const { finding } = seed(store);
  const api = await serve(store, t);

  const post = (body: unknown) =>
    api('/api/review', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  assert.equal((await post({ artifactId: finding.id, verdict: 'meh' })).status, 400);
  assert.equal((await post({ artifactId: 'finding_nope', verdict: 'good' })).status, 404);
  assert.equal(store.list('review').length, 0);
});

test('the UI is served, and nothing outside it is', async (t) => {
  const store = new TraceStore(':memory:');
  const api = await serve(store, t);

  const index = await api('/');
  assert.equal(index.status, 200);
  assert.match(await index.text(), /<title>qa-spine inspector<\/title>/);
  assert.equal((await api('/app.js')).status, 200);
  assert.equal((await api('/style.css')).status, 200);

  for (const path of ['/../package.json', '/..%2fpackage.json', '/trace/store.ts', '/.env']) {
    assert.equal((await api(path)).status, 404, `${path} must not be served`);
  }
});

test('review-export joins each label to the artifact and model that produced it', () => {
  const store = new TraceStore(':memory:');
  const { finding } = seed(store);
  store.record({
    type: 'review',
    content: { verdict: 'bad', note: 'quote is out of context' },
    provenance: { producer: 'human' },
    links: [{ to: finding.id, relation: 'reviews' }],
  });

  const lines = reviewExport(store).split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].verdict, 'bad');
  assert.equal(lines[0].artifactId, finding.id);
  assert.equal(lines[0].model, 'claude-opus-5');
  assert.equal(lines[0].promptVersion, 'sha256:abc');
  assert.deepEqual(lines[0].content, finding.content, 'the judged output travels with the label');
});

test('review-export on an empty store produces nothing, not a blank line', () => {
  assert.equal(reviewExport(new TraceStore(':memory:')), '');
});

/** A one-suite JUnit report; each case is [name, failure message or null]. */
const junit = (...cases: [string, string | null][]) =>
  `<testsuite name="s">${cases
    .map(([name, failure]) =>
      `<testcase classname="refund.spec.ts" name="${name}" time="0.5">${failure === null ? '' : `<failure message="${failure}"/>`}</testcase>`)
    .join('')}</testsuite>`;

test('the runs endpoint joins each run to its test and ticket, newest first', async (t) => {
  const store = new TraceStore(':memory:');
  const { req } = seed(store);
  ingestJunit(store, {
    reports: [{ file: 'a.xml', xml: junit(['PROJ-7 refund completes', null], ['PROJ-7 refund emails', 'expected 1 email, got 0']) }],
    runRef: 'r1',
    commit: 'aaa111',
  });
  const api = await serve(store, t);

  const { rows } = await (await api('/api/runs')).json();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].test, 'PROJ-7 refund emails', 'newest first');
  assert.deepEqual(rows[0].tickets, [{ ref: 'PROJ-7', requirementId: req.id }]);
  assert.equal(rows[0].status, 'failed');
  assert.equal(rows[0].flaky, false);
  assert.equal(rows[0].release, 'r1');
  assert.equal(rows[0].commit, 'aaa111');
  assert.equal(rows[0].message, 'expected 1 email, got 0');
  assert.equal(rows[0].durationSec, 0.5);
  assert.equal(rows[1].test, 'PROJ-7 refund completes');
  assert.equal(rows[1].status, 'passed');
});

test('the runs endpoint marks a run flaky the same way Readiness does', async (t) => {
  const store = new TraceStore(':memory:');
  seed(store);
  // The same test passing and failing in one ingest: one run, worst status, flaky.
  ingestJunit(store, {
    reports: [{ file: 'a.xml', xml: junit(['PROJ-7 refund races', null], ['PROJ-7 refund races', 'timeout']) }],
    runRef: 'r1',
    commit: 'aaa111',
  });
  const api = await serve(store, t);
  let { rows } = await (await api('/api/runs')).json();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'failed');
  assert.equal(rows[0].flaky, true);

  // A later pass on the same commit is still flaky: isFlaky looks at every run of the test.
  ingestJunit(store, { reports: [{ file: 'b.xml', xml: junit(['PROJ-7 refund races', null]) }], runRef: 'r2', commit: 'aaa111' });
  ({ rows } = await (await api('/api/runs')).json());
  assert.equal(rows[0].status, 'passed');
  assert.equal(rows[0].flaky, true);
});

test('the runs endpoint leaves out a withdrawn run, as the artifact list does', async (t) => {
  const store = new TraceStore(':memory:');
  seed(store);
  ingestJunit(store, { reports: [{ file: 'a.xml', xml: junit(['PROJ-7 refund emails', 'wrong env']) }], runRef: 'r1' });
  const [run] = store.list('test_run');
  recordRetraction(store, { id: run.id, by: 'Vipin', reason: 'ran against staging by mistake' });
  const api = await serve(store, t);
  assert.deepEqual(await (await api('/api/runs')).json(), { rows: [] });
});

test('an unkeyed test has no tickets, and an empty store has no runs', async (t) => {
  const store = new TraceStore(':memory:');
  const api = await serve(store, t);
  assert.deepEqual(await (await api('/api/runs')).json(), { rows: [] });

  ingestJunit(store, { reports: [{ file: 'a.xml', xml: junit(['renders the footer', null]) }] });
  const { rows } = await (await api('/api/runs')).json();
  assert.deepEqual(rows[0].tickets, []);
});

test('the runs endpoint takes a limit, and falls back or caps rather than erroring', async (t) => {
  const store = new TraceStore(':memory:');
  ingestJunit(store, { reports: [{ file: 'a.xml', xml: junit(['one', null], ['two', null], ['three', null]) }] });
  const api = await serve(store, t);
  assert.equal((await (await api('/api/runs?limit=1')).json()).rows.length, 1);
  for (const limit of ['0', 'abc', '99999', '-3', '1.5']) {
    const res = await api(`/api/runs?limit=${limit}`);
    assert.equal(res.status, 200, limit);
    assert.equal((await res.json()).rows.length, 3, limit);
  }
});

test('the inspector still listens on loopback only', async (t) => {
  const s = await startInspector(new TraceStore(':memory:'), 0);
  t.after(() => new Promise<void>((r) => s.close(() => r())));
  assert.equal((s.address() as AddressInfo).address, '127.0.0.1');
});

test('the UI ships the runs view', async (t) => {
  const api = await serve(new TraceStore(':memory:'), t);
  const app = await (await api('/app.js')).text();
  assert.ok(app.includes("'#/runs'"), 'app.js routes #/runs');
  assert.ok(app.includes("'/api/runs'"), 'app.js fetches /api/runs');
  assert.ok((await (await api('/style.css')).text()).includes('.run-failed'));
  assert.ok((await (await api('/')).text()).includes('href="#/runs"'));
});

// ---------------------------------------------------------------- overview

const decide = (api: (p: string, i?: RequestInit) => Promise<Response>, body: Record<string, unknown>) =>
  api('/api/release/decide', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('GET /api/overview returns null release when no verdicts exist', async (t) => {
  const store = new TraceStore(':memory:');
  const api = await serve(store, t);
  const res = await api('/api/overview');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.release, null);
});

test('GET /api/overview returns the latest decided release view', async (t) => {
  const store = new TraceStore(':memory:');
  store.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Tax shown.' }, provenance: { producer: 'human' } });
  ingestJunit(store, { reports: [{ file: 'r.xml', xml: junit(['QA-1 total has tax', null]) }], runRef: 'ci/1' });
  const api = await serve(store, t);
  const d = await decide(api, { release: 'shop-1.0', changed: ['QA-1'], action: 'ship', name: 'Alice', reason: 'All passed.' });
  assert.equal(d.status, 200, 'decide must succeed before testing overview');

  const res = await api('/api/overview');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.release, 'shop-1.0');
  assert.equal(body.decision, 'SHIP');
  assert.ok(Array.isArray(body.passed));
  assert.ok(Array.isArray(body.failed));
  assert.ok(Array.isArray(body.missing));
  assert.ok(body.decided, 'recorded decision visible');
  assert.equal(body.decided.verdict, 'ship');
});

test('GET /api/overview is read-only: no new artifacts written', async (t) => {
  const store = new TraceStore(':memory:');
  store.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Tax shown.' }, provenance: { producer: 'human' } });
  const api = await serve(store, t);
  await decide(api, { release: 'shop-1.0', changed: ['QA-1'], action: 'hold', name: 'Alice', reason: 'Held for review.' });
  const countBefore = store.list('verdict').length;
  await api('/api/overview');
  assert.equal(store.list('verdict').length, countBefore, 'GET /api/overview must not write to the store');
});

test('GET /api/overview with Not ready shows failing release', async (t) => {
  const store = new TraceStore(':memory:');
  store.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Tax shown.' }, provenance: { producer: 'human' } });
  const qa2 = store.record({ type: 'requirement', sourceRef: 'QA-2', content: { text: 'Refunds post.' }, provenance: { producer: 'human' } });
  const tc = store.record({ type: 'test_case', content: { name: 'refund posts next day' }, provenance: { producer: 'human' }, links: [{ to: qa2.id, relation: 'covers' }] });
  store.record({ type: 'test_run', content: { status: 'failed', bug_key: 'BUG-7' }, provenance: { producer: 'human' }, links: [{ to: tc.id, relation: 'verifies' }] });
  const api = await serve(store, t);
  await decide(api, { release: 'shop-2.0', changed: ['QA-2'], action: 'ship_anyway', name: 'Alice', reason: 'Known failure, proceeding.', defects: ['BUG-7'] });

  const body = await (await api('/api/overview')).json();
  assert.equal(body.release, 'shop-2.0');
  // After ship_anyway the evidence still shows QA-2 failing — must be HOLD, not SHIP
  assert.equal(body.decision, 'HOLD');
  assert.ok(Array.isArray(body.passed));
  assert.ok(Array.isArray(body.issues), 'issues array present');
  assert.ok(body.issues.some((i: any) => i.status === 'Still failing'), 'failing issue visible');
});

test('the UI ships the overview endpoint and styles', async (t) => {
  const api = await serve(new TraceStore(':memory:'), t);
  const app = await (await api('/app.js')).text();
  assert.ok(app.includes("'/api/overview'"), 'app.js fetches /api/overview');
  assert.ok(app.includes('overviewSection'), 'app.js defines overviewSection');
  const css = await (await api('/style.css')).text();
  assert.ok(css.includes('.overview'), 'style.css has .overview');
  assert.ok(css.includes('.overview-resolved'), 'style.css has .overview-resolved');
  assert.ok(css.includes('.overview-evidence'), 'style.css has .overview-evidence');
});

// ---------------------------------------------------------------- overview: contents & issues

test('overview contents lists all requirements in scope, not just those with test outcomes', async (t) => {
  const store = new TraceStore(':memory:');
  store.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Tax shown.' }, provenance: { producer: 'human' } });
  store.record({ type: 'requirement', sourceRef: 'QA-2', content: { text: 'Refunds post.' }, provenance: { producer: 'human' } });
  ingestJunit(store, { reports: [{ file: 'r.xml', xml: junit(['QA-1 total has tax', null]) }], runRef: 'ci/1' });
  const api = await serve(store, t);
  await decide(api, { release: 'r1', changed: ['QA-1', 'QA-2'], action: 'hold', name: 'Alice' });
  const body = await (await api('/api/overview')).json();
  const stories = body.contents.map((c: any) => c.story);
  assert.ok(stories.includes('QA-1'), 'QA-1 in contents');
  assert.ok(stories.includes('QA-2'), 'QA-2 in contents');
});

test('overview contents includes unmatched refs', async (t) => {
  const store = new TraceStore(':memory:');
  store.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Tax shown.' }, provenance: { producer: 'human' } });
  ingestJunit(store, { reports: [{ file: 'r.xml', xml: junit(['QA-1 total has tax', null]) }], runRef: 'ci/1' });
  const api = await serve(store, t);
  await decide(api, { release: 'r1', changed: ['QA-1', 'UNMATCHED-1'], action: 'hold', name: 'Alice' });
  const body = await (await api('/api/overview')).json();
  const stories = body.contents.map((c: any) => c.story);
  assert.ok(stories.includes('UNMATCHED-1'), 'unmatched ref in contents');
});

test('a qualifying pass shows "Passed when checked again", not empty issues', async (t) => {
  const store = new TraceStore(':memory:');
  store.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Tax shown.' }, provenance: { producer: 'human' } });
  // First: failure
  ingestJunit(store, { reports: [{ file: 'r.xml', xml: junit(['QA-1 total has tax', 'tax missing']) }], runRef: 'ci/1' });
  const api = await serve(store, t);
  await decide(api, { release: 'fail-first', changed: ['QA-1'], action: 'hold', name: 'Alice' });
  // Then: pass
  ingestJunit(store, { reports: [{ file: 'r2.xml', xml: junit(['QA-1 total has tax', null]) }], runRef: 'ci/2' });
  const body = await (await api('/api/overview')).json();
  assert.equal(body.decision, 'SHIP');
  assert.ok(body.issues.some((i: any) => i.status === 'Passed when checked again'), 'historical failure visible');
  assert.ok(!body.issues.some((i: any) => i.status === 'Still failing'), 'not marked as still failing');
});

test('an answered question shows "Question answered", not empty issues', async (t) => {
  const store = new TraceStore(':memory:');
  const qa = store.record({ type: 'requirement', sourceRef: 'QA-5', content: { text: 'Checkout is fast.' }, provenance: { producer: 'human' } });
  const finding = store.record({
    type: 'finding', sourceRef: 'QA-5',
    content: { category: 'vague', quote: 'fast', question: 'How fast?', confidence: 'high' },
    provenance: { producer: 'ai', model: 'm', promptVersion: 'v1' },
    links: [{ to: qa.id, relation: 'derived_from' }],
  });
  // Record a test so the release can be decided
  ingestJunit(store, { reports: [{ file: 'r.xml', xml: junit(['QA-5 checkout speed', null]) }], runRef: 'ci/1' });
  const api = await serve(store, t);
  // Hold because of open question
  await decide(api, { release: 'q-release', changed: ['QA-5'], action: 'hold', name: 'Alice' });
  // Answer the question
  store.record({
    type: 'answer', content: { text: '2 seconds' }, provenance: { producer: 'human' },
    links: [{ to: finding.id, relation: 'supersedes' }],
  });
  const body = await (await api('/api/overview')).json();
  assert.ok(body.issues.some((i: any) => i.status === 'Question answered'), 'answered question visible');
  assert.ok(!body.issues.some((i: any) => i.status === 'Question unanswered'), 'not marked as unanswered');
});

test('overview distinguishes unanswered questions from failing tests', async (t) => {
  const store = new TraceStore(':memory:');
  const qa1 = store.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Tax shown.' }, provenance: { producer: 'human' } });
  const qa5 = store.record({ type: 'requirement', sourceRef: 'QA-5', content: { text: 'Checkout is fast.' }, provenance: { producer: 'human' } });
  // QA-1: failing test
  const tc1 = store.record({ type: 'test_case', content: { name: 'tax test' }, provenance: { producer: 'human' }, links: [{ to: qa1.id, relation: 'covers' }] });
  store.record({ type: 'test_run', content: { status: 'failed' }, provenance: { producer: 'human', approvedBy: 'alice' }, links: [{ to: tc1.id, relation: 'verifies' }] });
  // QA-5: unanswered question + a passing test (so it's HOLD, not UNKNOWN)
  const tc5 = store.record({ type: 'test_case', content: { name: 'speed test' }, provenance: { producer: 'human' }, links: [{ to: qa5.id, relation: 'covers' }] });
  store.record({ type: 'test_run', content: { status: 'passed' }, provenance: { producer: 'human', approvedBy: 'alice' }, links: [{ to: tc5.id, relation: 'verifies' }] });
  store.record({
    type: 'finding', sourceRef: 'QA-5',
    content: { category: 'vague', quote: 'fast', question: 'How fast?', confidence: 'high' },
    provenance: { producer: 'ai', model: 'm', promptVersion: 'v1' },
    links: [{ to: qa5.id, relation: 'derived_from' }],
  });
  const api = await serve(store, t);
  const d = await decide(api, { release: 'mixed', changed: ['QA-1', 'QA-5'], action: 'ship_anyway', name: 'Alice', reason: 'Known issues, proceeding anyway.', defects: ['BUG-1'] });
  assert.equal(d.status, 200, 'decide must succeed');
  const body = await (await api('/api/overview')).json();
  assert.ok(body.issues.some((i: any) => i.status === 'Still failing'), 'failing test visible');
  assert.ok(body.issues.some((i: any) => i.status === 'Question unanswered'), 'unanswered question visible');
});

test('overview bug status is shown separately from issue status', async (t) => {
  const store = new TraceStore(':memory:');
  const qa = store.record({ type: 'requirement', sourceRef: 'QA-2', content: { text: 'Refunds post.' }, provenance: { producer: 'human' } });
  const tc = store.record({ type: 'test_case', content: { name: 'refund test' }, provenance: { producer: 'human' }, links: [{ to: qa.id, relation: 'covers' }] });
  store.record({ type: 'test_run', content: { status: 'failed', defect: { key: 'BUG-7', state: 'open' } }, provenance: { producer: 'human', approvedBy: 'priya' }, links: [{ to: tc.id, relation: 'verifies' }] });
  const api = await serve(store, t);
  await decide(api, { release: 'bugs', changed: ['QA-2'], action: 'ship_anyway', name: 'Alice', reason: 'Bug is tracked and scheduled.', defects: ['BUG-7'] });
  const body = await (await api('/api/overview')).json();
  const issue = body.issues.find((i: any) => i.bug === 'BUG-7');
  assert.ok(issue, 'bug reference present');
  assert.equal(issue.bugState, 'open', 'bug state shown');
  assert.equal(issue.status, 'Still failing', 'issue status separate from bug');
});

test('overview on empty store returns null release, no crash', async (t) => {
  const api = await serve(new TraceStore(':memory:'), t);
  const body = await (await api('/api/overview')).json();
  assert.equal(body.release, null);
});

test('release.js renders the shared overview with contents and issues', async (t) => {
  const store = new TraceStore(':memory:');
  store.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Tax shown.' }, provenance: { producer: 'human' } });
  ingestJunit(store, { reports: [{ file: 'r.xml', xml: junit(['QA-1 total has tax', null]) }], runRef: 'ci/1' });
  const api = await serve(store, t);
  await decide(api, { release: 'r1', changed: ['QA-1'], action: 'ship', name: 'Alice', reason: 'All passed.' });
  // Verify release.js is served and has the overview function
  const releaseJs = await (await api('/release.js')).text();
  assert.ok(releaseJs.includes('overview'), 'release.js has overview function');
  assert.ok(releaseJs.includes('contents'), 'release.js uses contents');
  assert.ok(releaseJs.includes('issues'), 'release.js uses issues');
});

test('overview placement: overview appears before the artifact list, evidence navigation intact', async (t) => {
  const store = new TraceStore(':memory:');
  store.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Tax shown.' }, provenance: { producer: 'human' } });
  ingestJunit(store, { reports: [{ file: 'r.xml', xml: junit(['QA-1 total has tax', null]) }], runRef: 'ci/1' });
  const api = await serve(store, t);
  await decide(api, { release: 'r1', changed: ['QA-1'], action: 'ship', name: 'Alice', reason: 'All passed.' });
  const app = await (await api('/app.js')).text();
  // Overview is rendered before filters in listView
  const overviewPos = app.indexOf('overviewSection(overviewData)');
  const filtersPos = app.indexOf('filters,', overviewPos);
  assert.ok(overviewPos < filtersPos, 'overview before filters');
  // Evidence navigation: chain, detail, audit, readiness, runs all still routed
  for (const route of ["'#/audit'", "'#/readiness'", "'#/runs'"]) {
    assert.ok(app.includes(route), `${route} still routed`);
  }
});


// ---------------------------------------------------------------- overview: review follow-ups

test('overview contents shows the current version of a replaced requirement, not the old title', () => {
  const store = new TraceStore(':memory:');
  recordRequirement(store, { type: 'requirement', sourceRef: 'QA-1', content: { text: 'Old title for tax.' }, provenance: { producer: 'human' } });
  recordRequirement(store, { type: 'requirement', sourceRef: 'QA-1', content: { text: 'New title: tax is shown at checkout.' }, provenance: { producer: 'human' } });
  ingestJunit(store, { reports: [{ file: 'r.xml', xml: junit(['QA-1 total has tax', null]) }], runRef: 'ci/1' });
  decideRelease(store, { release: 'versions', action: 'ship', name: 'Alice', reason: 'All passed.', changed: ['QA-1'] });
  const view = releaseView(store, { release: 'versions' });
  const qa1 = view.contents.filter((c) => c.story === 'QA-1');
  assert.equal(qa1.length, 1, 'one entry per story');
  assert.ok(qa1[0].title.startsWith('New title'), 'current title wins, got: ' + qa1[0].title);
});

test('"Passed when checked again" ignores failures from another build', () => {
  const store = new TraceStore(':memory:');
  store.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Tax shown.' }, provenance: { producer: 'human' } });
  ingestJunit(store, { reports: [{ file: 'a.xml', xml: junit(['QA-1 total has tax', 'tax missing']) }], runRef: 'ci/1', commit: 'old111' });
  ingestJunit(store, { reports: [{ file: 'b.xml', xml: junit(['QA-1 total has tax', null]) }], runRef: 'ci/2', commit: 'new222' });
  const onNew = releaseView(store, { release: 'builds', changed: ['QA-1'], commit: 'new222' });
  assert.ok(!onNew.issues.some((i) => i.status === 'Passed when checked again'), 'failure on old111 is not this build history');
  const anywhere = releaseView(store, { release: 'builds', changed: ['QA-1'] });
  assert.ok(anywhere.issues.some((i) => i.status === 'Passed when checked again'), 'without a build filter the earlier failure still shows');
});

test('"Passed when checked again" keeps the bug recorded on the earlier failure', () => {
  const store = new TraceStore(':memory:');
  const qa = store.record({ type: 'requirement', sourceRef: 'QA-2', content: { text: 'Refunds post.' }, provenance: { producer: 'human' } });
  const tc = store.record({ type: 'test_case', content: { name: 'refund test' }, provenance: { producer: 'human' }, links: [{ to: qa.id, relation: 'covers' }] });
  store.record({ type: 'test_run', content: { status: 'failed', defect: { key: 'BUG-7', state: 'open' } }, provenance: { producer: 'human', approvedBy: 'priya' }, links: [{ to: tc.id, relation: 'verifies' }] });
  store.record({ type: 'test_run', content: { status: 'passed' }, provenance: { producer: 'human', approvedBy: 'priya' }, links: [{ to: tc.id, relation: 'verifies' }] });
  const view = releaseView(store, { release: 'bugs', changed: ['QA-2'] });
  const again = view.issues.find((i) => i.status === 'Passed when checked again');
  assert.ok(again, 'recheck listed');
  assert.equal(again.bug, 'BUG-7', 'bug kept');
  assert.equal(again.bugState, 'open', 'bug state kept');

  const store2 = new TraceStore(':memory:');
  const qa2 = store2.record({ type: 'requirement', sourceRef: 'QA-3', content: { text: 'Refunds post.' }, provenance: { producer: 'human' } });
  const tc2 = store2.record({ type: 'test_case', content: { name: 'refund test' }, provenance: { producer: 'human' }, links: [{ to: qa2.id, relation: 'covers' }] });
  store2.record({ type: 'test_run', content: { status: 'failed', defect: { key: 'BUG-8' } }, provenance: { producer: 'human', approvedBy: 'priya' }, links: [{ to: tc2.id, relation: 'verifies' }] });
  store2.record({ type: 'test_run', content: { status: 'passed' }, provenance: { producer: 'human', approvedBy: 'priya' }, links: [{ to: tc2.id, relation: 'verifies' }] });
  const again2 = releaseView(store2, { release: 'bugs2', changed: ['QA-3'] }).issues.find((i) => i.status === 'Passed when checked again');
  assert.equal(again2?.bug, 'BUG-8');
  assert.equal(again2?.bugState, 'Bug status not recorded');
});

test('the home overview renders contents, issues, and the recorded reason and bugs without expanding anything', async () => {
  const src = await (await import('node:fs/promises')).readFile(new URL('../src/inspector/ui/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('function overviewSection(data)');
  const end = src.indexOf('\n}\n', start) + 3;
  assert.ok(start > 0 && end > start, 'overviewSection found');

  // Minimal DOM so the real overviewSection can render in Node.
  class El {
    constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.nodeType = 1; }
    append(...kids) { for (const k of kids) this.children.push(k); }
    set className(v) { this.attrs.class = v; }
    set open(v) { this.attrs.open = v; }
    get text() { return (this._text ?? '') + this.children.map((c) => (typeof c === 'string' ? c : c.text ?? '')).join(''); }
  }
  const document = { createElement: (t) => new El(t), createTextNode: (s) => ({ nodeType: 3, text: String(s) }) };
  const h = (tag, props = {}, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    for (const kid of kids.flat()) if (kid != null) node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return node;
  };
  const section = new Function('h', src.slice(start, end) + '; return overviewSection;')(h);
  const root = section({
    release: 'r1', decision: 'HOLD', summary: 'Not ready: 1 test failed',
    contents: [{ story: 'QA-1', title: 'Tax shown.' }],
    issues: [{ story: 'QA-1', desc: 'tax test', status: 'Still failing', bug: 'BUG-1', bugState: 'open', evidenceId: null }],
    missing: [],
    decided: { headline: 'Shipped anyway', when: '2026-12-20T10:00:00Z', changedSince: 0, reason: 'Known issue, fix scheduled.', by: 'Alice', defects: ['BUG-1'] },
  });
  const details = [];
  const walk = (n) => { if (n && n.tagName === 'details') details.push(n); for (const c of n?.children ?? []) if (typeof c !== 'string') walk(c); };
  walk(root);
  const byLabel = (label) => details.find((d) => d.text.includes(label));
  assert.equal(byLabel("What's in this release")?.attrs.open, true, 'contents visible at a glance');
  assert.equal(byLabel('Issues found')?.attrs.open, true, 'issue statuses visible at a glance');
  assert.ok(root.text.includes('Known issue, fix scheduled.'), 'recorded reason shown');
  assert.ok(root.text.includes('Bugs accepted: BUG-1'), 'accepted bugs shown');
  assert.ok(root.text.includes('by Alice'), 'who decided shown');
});
