import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const appJs = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function extractFn(name) {
  const marker = `function ${name}(`;
  const start = appJs.indexOf(marker);
  assert.ok(start >= 0, `${name} not found`);
  let depth = 0;
  let bodyStart = appJs.indexOf('{', start);
  for (let i = bodyStart; i < appJs.length; i++) {
    if (appJs[i] === '{') depth++;
    else if (appJs[i] === '}') {
      depth--;
      if (depth === 0) return appJs.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

const escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

test('bnfReasonText distinguishes margin, bootstrap, LCB, and target-stop reasons', () => {
  const ctx = {};
  vm.runInNewContext(extractFn('bnfReasonText'), ctx);
  const missing = ctx.bnfReasonText('MARGIN_EVIDENCE_MISSING');
  const stale = ctx.bnfReasonText('MARGIN_EVIDENCE_STALE_OR_NONCAUSAL');
  const mismatch = ctx.bnfReasonText('MARGIN_EVIDENCE_IDENTITY_MISMATCH');
  assert.notEqual(missing, stale);
  assert.notEqual(missing, mismatch);
  assert.notEqual(stale, mismatch);
  assert.match(stale, /stale or not causal/i);
  assert.match(missing, /No fresh broker margin quote/i);
  assert.match(ctx.bnfReasonText('BOOTSTRAP_LCB_NOT_POSITIVE'), /bootstrap lower confidence bound/i);
  assert.doesNotMatch(ctx.bnfReasonText('LCB_NOT_POSITIVE'), /at the checked price/i);
  assert.doesNotMatch(ctx.bnfReasonText('TARGET_STOP_UNSUPPORTED'), /refreshed forecast/i);
});

test('bnfWaitDiagnosticsHtml renders complete-menu attribution and flags count mismatches', () => {
  const ctx = { escapeHtml };
  vm.runInNewContext(extractFn('bnfWaitDiagnosticsHtml'), ctx);
  assert.equal(ctx.bnfWaitDiagnosticsHtml(null), '');
  const html = ctx.bnfWaitDiagnosticsHtml({
    status: 'COMPLETE',
    accounted_candidates: 640,
    expected_candidates: 640,
    economic_partitions: { EXPECTED_RETURN_NONPOSITIVE: 500, POSITIVE_RETURN_ABSORBED_BY_UNCERTAINTY: 140 },
    refusal_counts_overlap: { LCB_NOT_POSITIVE: 640, MARGIN_EVIDENCE_MISSING: 320 },
    exclusive_refusal_counts: { LCB_NOT_POSITIVE: 79 },
    source_session_count_histogram: { '3': 400, '4': 240 },
  });
  assert.match(html, /COMPLETE · 640\/640/);
  assert.match(html, /Expected ≤ ₹0: <b>500<\/b>/);
  assert.match(html, /Expected &gt; ₹0, LCB ≤ ₹0: <b>140<\/b>/);
  assert.match(html, /LCB_NOT_POSITIVE: 640 overlap \/ 79 only/);
  assert.match(html, /Source-session groups \(not 15\/40 counters\): S=3: 400 · S=4: 240/);
});

test('bnfPaperInputsTable shows COMPLETE_CACHE, EMPTY_CACHE, and spread denominator', () => {
  const ctx = {
    escapeHtml,
    BNF_INPUT_LABELS: { spread_margin_coverage: 'Spread margin cache' },
  };
  vm.runInNewContext(extractFn('bnfPaperInputsTable'), ctx);
  const partial = ctx.bnfPaperInputsTable({
    spread_margin_coverage: { status: 'PARTIAL_CACHE', fresh_count: 4, spread_evaluated_count: 320, pending_candidates: 12, oldest_age_s: 2 },
  });
  assert.match(partial, /Partial cache · 4 fresh cached · of 320 spread evals · 12 pending · age 2s/);
  const complete = ctx.bnfPaperInputsTable({
    spread_margin_coverage: { status: 'COMPLETE_CACHE', fresh_count: 8, spread_evaluated_count: 8, oldest_age_s: 1 },
  });
  assert.match(complete, /Complete cache/);
  assert.match(complete, /#16a34a/);
  const empty = ctx.bnfPaperInputsTable({
    spread_margin_coverage: { status: 'EMPTY_CACHE', fresh_count: 0, oldest_age_s: 0 },
  });
  assert.match(empty, /Empty cache/);
});

test('renderBnfPaperCard dedups why bullets, drops min-width:600px, and wires wait_diagnostics', () => {
  assert.match(appJs, /const whyTexts = \[\.\.\.new Set\(\(c\.why \|\| \[\]\)\.map\(w => bnfReasonText\(w\)\)\)\];/);
  assert.match(appJs, /\$\{bnfWaitDiagnosticsHtml\(matchedCounts\?\.wait_diagnostics\)\}/);
  assert.doesNotMatch(appJs, /min-width:600px/);
  assert.match(appJs, /Swipe table horizontally if needed\./);
  assert.match(indexHtml, /Legacy watch-mode alerts appear here\. BNF Paper recommendations and refusals are posted as OS notifications\./);
});

test('bnfAckCardDisplayed deduplicates per decision/state/cutoff and swallows missing bridge', () => {
  const calls = [];
  const ctx = {
    STATE: {},
    performance: { now: () => 1234.6 },
    nativeBridge: () => ({ ackBnfCardDisplayed: (...args) => calls.push(args) }),
  };
  vm.runInNewContext(extractFn('bnfAckCardDisplayed'), ctx);
  const card = { decision_id: 'bnfd1_abc', slot_key: '2026-12-22|10', as_of_ms: 1797913808140 };
  ctx.bnfAckCardDisplayed(card, 'WAIT');
  ctx.bnfAckCardDisplayed(card, 'WAIT');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['2026-12-22|10', 'bnfd1_abc', 'WAIT', 1235]);
  ctx.bnfAckCardDisplayed(card, 'ENTRY_REFUSED');
  assert.equal(calls.length, 2);

  const noBridgeCtx = { STATE: {}, nativeBridge: () => null };
  vm.runInNewContext(extractFn('bnfAckCardDisplayed'), noBridgeCtx);
  assert.doesNotThrow(() => noBridgeCtx.bnfAckCardDisplayed(card, 'WAIT'));
});

test('initAudio safely swallows WebView AudioContext errors', () => {
  const warns = [];
  const ctx = {
    STATE: {},
    window: { AudioContext: function() { throw new Error('audio device error'); } },
    console: { warn: (...args) => warns.push(args) },
  };
  vm.runInNewContext(extractFn('initAudio'), ctx);
  assert.doesNotThrow(() => ctx.initAudio());
  assert.equal(warns.length, 1);
});
