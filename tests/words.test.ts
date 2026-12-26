/**
 * D4 / B3: one vocabulary. The JSON keeps the codes; every screen a person reads (the gate
 * summary, the brief, the Release page) says Ready to ship, Not ready, Can't tell yet or
 * Shipped anyway, from one table.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TraceStore } from '../src/trace/store.ts';
import { REASONS, type Decision } from '../src/release.ts';
import { DECISION_WORDS, REASON_WORDS, HOW_TO_CLOSE, verdictHeadline } from '../src/words.ts';
import { renderSummary, runGate } from '../src/gate.ts';
import { renderBrief } from '../src/brief.ts';
import { recordVerdict } from '../src/release.ts';
import { passingTest } from './support.ts';

const DECISIONS: Decision[] = ['SHIP', 'HOLD', 'UNKNOWN', 'OVERRIDDEN'];

test('every decision has its sentence and colour, and every reason code has words', () => {
  assert.deepEqual(
    DECISIONS.map((d) => DECISION_WORDS[d].headline),
    ['Ready to ship', 'Not ready', "Can't tell yet", 'Shipped anyway'],
  );
  for (const d of DECISIONS) assert.ok(DECISION_WORDS[d].tone, d);
  for (const code of REASONS) {
    assert.ok(REASON_WORDS[code]?.trim(), `${code} has a plain sentence`);
    assert.ok(HOW_TO_CLOSE[code]?.trim(), `${code} says how to close it`);
    assert.doesNotMatch(REASON_WORDS[code], /[A-Z]{2,}_[A-Z]/, `${code}: no codes in the words`);
  }
});

test('the gate summary opens with the decision in the same words', () => {
  const s = new TraceStore(':memory:');
  const req = s.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Totals are right.' }, provenance: { producer: 'human' } });
  assert.match(renderSummary(runGate(s, { changed: ['QA-1'] })), /^## qa-spine: Can't tell yet/);
  passingTest(s, req.id);
  assert.match(renderSummary(runGate(s, { changed: ['QA-1'] })), /^## qa-spine: Ready to ship/);
  assert.match(renderSummary(runGate(s, { changed: ['QA-1'], advisory: true })), /^## qa-spine: Ready to ship \(advisory: not enforced\)/);
});

test('the brief headline says what was decided in the same words', () => {
  const s = new TraceStore(':memory:');
  const req = s.record({ type: 'requirement', sourceRef: 'QA-1', content: { text: 'Totals are right.' }, provenance: { producer: 'human' } });
  passingTest(s, req.id);
  const v = (verdict: 'ship' | 'hold') =>
    recordVerdict(s, { releaseRef: 'r1', verdict, reason: 'All changed areas pass on this build.', cites: [], changed: ['QA-1'], provenance: { producer: 'human' } });
  assert.match(renderBrief(s, v('ship').id), /<h1>Ready to ship<\/h1>/);
  assert.match(renderBrief(s, v('hold').id), /<h1>Not ready<\/h1>/);
  assert.equal(verdictHeadline({ verdict: 'ship', decision: 'OVERRIDDEN' }).headline, 'Shipped anyway');
  assert.equal(verdictHeadline({ verdict: 'ship' }).headline, 'Ready to ship', 'a 0.3 verdict with no decision');
  assert.equal(verdictHeadline({ verdict: 'ship', override: { reason: 'r' } }).headline, 'Shipped anyway', 'a 0.3 override');
  assert.equal(verdictHeadline({ verdict: 'hold', decision: 'SHIP' }).headline, 'Not ready', 'a hold over a shippable release');
});

test('the gate CLI default output leads with plain English, not raw codes', () => {
  // HOLD: open finding with a passing test (mirrors the gate.test.ts seed pattern)
  const s = new TraceStore(':memory:');
  const req = s.record({ type: 'requirement', sourceRef: 'QA-2', content: { text: 'Payments work.' }, provenance: { producer: 'human' } });
  s.record({
    type: 'finding', sourceRef: 'QA-2',
    content: { category: 'AMB-VAGUE', quote: 'work', question: 'Work how?', confidence: 'high' },
    provenance: { producer: 'ai', model: 'm', promptVersion: 'v1' },
    links: [{ to: req.id, relation: 'derived_from' }],
  });
  passingTest(s, req.id);
  const holdOut = renderSummary(runGate(s, { changed: ['QA-2'] }));
  assert.match(holdOut, /^## qa-spine: Not ready/, 'HOLD leads with Not ready, not the code');
  assert.doesNotMatch(holdOut.split('\n')[0], /\bHOLD\b/, 'raw HOLD code must not be on the headline');

  // SHIP: passing test, no open findings
  const s2 = new TraceStore(':memory:');
  const req2 = s2.record({ type: 'requirement', sourceRef: 'QA-3', content: { text: 'Totals correct.' }, provenance: { producer: 'human' } });
  passingTest(s2, req2.id);
  const shipOut = renderSummary(runGate(s2, { changed: ['QA-3'] }));
  assert.match(shipOut, /^## qa-spine: Ready to ship/, 'SHIP leads with Ready to ship, not the code');
  assert.doesNotMatch(shipOut.split('\n')[0], /\bSHIP\b/, 'raw SHIP code must not be on the headline');
});

test('the old words are gone from what people read', () => {
  const files = ['src/gate.ts', 'src/brief.ts', ...readdirSync('src/inspector/ui').map((f) => join('src/inspector/ui', f))];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    for (const old of ['no blockers', 'release blocked', 'cannot tell — evidence is missing', 'Cleared to ship', 'Not ready to ship']) {
      assert.ok(!text.includes(old), `${f} still says "${old}"`);
    }
  }
});


test('gate details for requirements without a source reference lead with the plain sentence, id in brackets', () => {
  const s = new TraceStore(':memory:');
  const req = s.record({ type: 'requirement', sourceRef: 'QA-9', content: { text: 'Totals are right.' }, provenance: { producer: 'human' } });
  const base = runGate(s, { changed: ['QA-9'] });

  const untested = renderSummary({
    ...base,
    untested: [{ requirementId: 'req_no_ref_1', sourceRef: null }, { requirementId: 'req_with_ref', sourceRef: 'QA-9' }],
  });
  assert.ok(untested.includes(`- ${REASON_WORDS.NO_TEST} [req_no_ref_1]`), untested);
  assert.ok(!untested.includes('- req_no_ref_1'), 'bare requirement id must not lead the line');
  assert.ok(untested.includes('- QA-9'), 'a requirement with a source reference still shows that reference');

  const suspect = renderSummary({
    ...base,
    suspect: [{ requirementId: 'req_no_ref_2', sourceRef: null, previousIds: [] }],
  });
  assert.ok(suspect.includes(`- ${REASON_WORDS.STALE_AUDIT} [req_no_ref_2]`), suspect);
  assert.ok(!suspect.includes('- req_no_ref_2'), 'bare requirement id must not lead the line');
});
