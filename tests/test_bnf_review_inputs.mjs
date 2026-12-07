// Handoff 2026-12-07: the evening review's input line names the BNF Paper plan store (status, rows, dropped manual duplicates and an
// unavailable authority history) so a missing or unreadable store is visible, never silently "no positions".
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
const c = { String, Number, JSON, Object, Array, Math, Date };
vm.createContext(c);
vm.runInContext(fn('iaEsc') + fn('renderReviewInputs'), c);

const base = { manual_status: 'SUPPLIED', manual_trade_rows: 2, trades_source: 'prefs.closed_trades', single_leg_outcome_rows: 0 };
test('older reports without the BNF fields render exactly the previous line', () => {
  const h = c.renderReviewInputs({ inputs: base });
  assert.ok(h.includes('manual trades SUPPLIED (2 rows, prefs.closed_trades) · local single-leg outcomes 0 rows'));
  assert.ok(!h.includes('BNF Paper plans'));
});
test('a read store, its rows, dropped duplicates and a missing authority history are all said', () => {
  const h = c.renderReviewInputs({ inputs: { ...base, bnf_plan_store_status: 'READ', bnf_plan_rows: 1,
    bnf_manual_duplicates_dropped: ['bnfd1_x'], authority_history_status: 'UNAVAILABLE_BNF_ONLY' } });
  assert.ok(h.includes('BNF Paper plans READ (1 rows, 1 manual duplicate(s) dropped)'));
  assert.ok(h.includes('authority history UNAVAILABLE_BNF_ONLY'));
});
test('an unreadable store is shown as such', () => {
  const h = c.renderReviewInputs({ inputs: { ...base, bnf_plan_store_status: 'UNREADABLE:PlanError', bnf_plan_rows: 0 } });
  assert.ok(h.includes('BNF Paper plans UNREADABLE:PlanError (0 rows)'));
});
