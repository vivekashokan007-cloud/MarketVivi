// Handoff 2026-12-07: when the brain stamps decision_authority = bnf_paper_entry_v1, the index authority's managed selection is
// evidence only: it cannot authorize a Paper entry from the legacy cards, and the single-leg card offers no proposal. Without the stamp
// (older stored results) the previous behaviour is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
function fn(name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name);
  return src.slice(start, src.indexOf('\n}\n', start) + 3);
}
const c = { String, Number, JSON, Object, Array, Math, Date, SINGLE_LEG_PENDING: {}, singleLegEnabled: () => false,
  resumeSingleLegPending: () => {}, getIndexSelector: () => 'BNF' };
vm.createContext(c);
vm.runInContext(fn('iaEsc') + fn('indexAuthorityEntryAuthorization') + fn('renderSingleLegCard'), c);

const cand = { index: 'BNF', id: 'c1', entryEligible: true };
const base = { by_index: { BNF: { action: { value: 'CANDIDATES', candidate_ids: ['c1'] } } },
  managed_policy: { BNF: { selected: { candidate_id: 'c1' }, reason: null } } };
const stamp = { entry_recommendation_admission_notification_management: 'bnf_paper_entry_v1' };

test('without the stamp the old managed selection still authorizes (stored results from before the cutover)', () => {
  assert.equal(c.indexAuthorityEntryAuthorization(cand, base).allowed, true);
});
test('with the stamp the managed selection cannot authorize an entry', () => {
  const r = c.indexAuthorityEntryAuthorization(cand, { ...base, decision_authority: stamp });
  assert.equal(r.allowed, false);
  assert.match(r.reason, /BNF_AUTHORITY_OWNS_ENTRY/);
});
test('with the stamp the single-leg card offers no proposal or admit button', () => {
  const html = c.renderSingleLegCard({ decision_authority: stamp, single_leg_by_index: { BNF: { status: 'ADMISSIBLE', action: 'BUY_CALL', instrument_key: 'K' } } });
  assert.match(html, /handled by the BNF recommendation/);
  assert.doesNotMatch(html, /button|onclick|ADMISSIBLE/);
});
