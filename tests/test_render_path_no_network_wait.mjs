// Post-b549 render path: the PWA never asks the bridge for a network-backed read during renderAll(). JVM-free, device-free: these
// tests prove what the PWA asks of the bridge and what it shows for each state; they do not measure a phone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');

/** The exact source of a top-level function declaration (ends at the first column-0 closing brace). */
function fn(name) {
  const start = src.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `function ${name} not found`);
  const end = src.indexOf('\n}\n', start);
  return src.slice(start + 1, end + 3);
}

function load(bridge) {
  const calls = [];
  const wrapped = {};
  if (bridge) for (const k of Object.keys(bridge)) wrapped[k] = (...a) => { calls.push(k); return bridge[k](...a); };
  const ctx = {
    JSON, Object, Array, Number, String, Math, console,
    NativeBridge: bridge ? wrapped : undefined,
    // collaborators of pullRenderSnapshot that are not the subject here
    latestPollData: (o) => o.latestPoll, adoptPositionTickTracking: () => {}, reconcilePaperPositionMarks: (list) => list,
    window: {},
  };
  ctx.window.NativeBridge = ctx.NativeBridge;
  vm.createContext(ctx);
  const code = ['nativeBridge', 'safeParseNB', 'readNativeJson', 'readNativeValue', 'premiumHistoryDaysLabel', 'openPositionsEmptyHtml', 'pullRenderSnapshot'].map(fn).join('\n');
  vm.runInContext(code + '\nthis.pullRenderSnapshot = pullRenderSnapshot; this.premiumHistoryDaysLabel = premiumHistoryDaysLabel; this.openPositionsEmptyHtml = openPositionsEmptyHtml;', ctx);
  return { ctx, calls };
}

const J = (o) => () => JSON.stringify(o);
const baseBridge = (extra = {}) => Object.assign({
  getServiceStatus: J({ running: true }), getPollHistory: J([]), getLatestPoll: J({}), getBaseline: J({}), getPositionMarkStates: J({}),
  getBrainResult: J({}), getOpenTrades: J([]), getBnfChain: J({}), getExecutionInfraStatus: J({}), getOrderProxyUrl: () => '',
  getNotificationTransportMode: () => '', getStage2AGuardMode: () => '', getBnfBreadth: J({}), getLastCrashReport: J({}),
  getPremiumHistoryState: J({ state: 'UNKNOWN', count: null }), getOpenTradesState: J({ state: 'PENDING', local_count: 0 }),
  getPremiumHistory: () => { throw new Error('the render path must never ask for the premium-history ROWS'); },
}, extra);

test('the render snapshot never calls getPremiumHistory (a Supabase select on the bridge thread); it reads cached state only', () => {
  const { ctx, calls } = load(baseBridge());
  const snap = ctx.pullRenderSnapshot();
  assert.ok(!calls.includes('getPremiumHistory'), 'getPremiumHistory must not be called');
  assert.ok(calls.includes('getPremiumHistoryState')); assert.ok(calls.includes('getOpenTradesState'));
  assert.equal(snap.premiumHistoryState.state, 'UNKNOWN'); assert.equal(snap.openTradesState.state, 'PENDING');
  assert.equal('premiumHistory7' in snap, false);
  assert.deepEqual(snap.openTrades, []);
});

test('app.js has no remaining render-path read of the premium-history rows', () => {
  assert.equal((src.match(/readNativeJson\('getPremiumHistory'/g) || []).length, 0);
  assert.equal((src.match(/NativeBridge\.getPremiumHistory\(/g) || []).length, 0);
});

test('debug count: unknown is never zero; zero only when the server answered empty; stale is labelled', () => {
  const { ctx } = load(baseBridge());
  assert.equal(ctx.premiumHistoryDaysLabel({ state: 'UNKNOWN', count: null }), 'unknown');
  assert.equal(ctx.premiumHistoryDaysLabel(null), 'unknown');
  assert.equal(ctx.premiumHistoryDaysLabel(undefined), 'unknown');
  assert.equal(ctx.premiumHistoryDaysLabel({ state: 'FRESH', count: 0 }), '0');
  assert.equal(ctx.premiumHistoryDaysLabel({ state: 'FRESH', count: 7 }), '7');
  assert.equal(ctx.premiumHistoryDaysLabel({ state: 'STALE', count: 7 }), '7 (stale)');
  assert.equal(ctx.premiumHistoryDaysLabel({ state: 'FRESH', count: 'x' }), 'unknown');
});

test('an empty positions list says unknown while the cloud check is pending or failed, and "No open positions" only when authoritative', () => {
  const { ctx } = load(baseBridge());
  assert.match(ctx.openPositionsEmptyHtml({ state: 'PENDING' }), /Open positions: unknown — checking the cloud/);
  assert.match(ctx.openPositionsEmptyHtml({ state: 'FAILED' }), /Open positions: unknown — the cloud check failed/);
  for (const s of [{ state: 'CLOUD_EMPTY' }, { state: 'LOCAL' }, { state: 'APPLIED' }, null, undefined, {}]) {
    const h = ctx.openPositionsEmptyHtml(s);
    assert.match(h, /No open positions/); assert.doesNotMatch(h, /unknown/);
  }
});

test('older native (no state reads): the render still works, premium count is unknown, empty positions render as before', () => {
  const b = baseBridge(); delete b.getPremiumHistoryState; delete b.getOpenTradesState;
  const { ctx, calls } = load(b);
  const snap = ctx.pullRenderSnapshot();
  assert.equal(snap.premiumHistoryState, null); assert.equal(snap.openTradesState, null);
  assert.ok(!calls.includes('getPremiumHistory'));
  assert.equal(ctx.premiumHistoryDaysLabel(snap.premiumHistoryState), 'unknown');
  assert.match(ctx.openPositionsEmptyHtml(snap.openTradesState), /No open positions/);
  assert.doesNotThrow(() => load(undefined).ctx.pullRenderSnapshot());          // no bridge at all
});

test('local open positions are rendered from the local read; the state never hides or delays them', () => {
  const trades = [{ id: 'p1', paper: true, status: 'OPEN' }];
  const { ctx } = load(baseBridge({ getOpenTrades: J(trades), getOpenTradesState: J({ state: 'LOCAL', local_count: 1 }) }));
  const snap = ctx.pullRenderSnapshot();
  assert.deepEqual(snap.openTrades, trades); assert.equal(snap.openTradesState.state, 'LOCAL');
});

test('renderPosition and the debug card are wired to the states, with the fallbacks only for a missing snapshot field', () => {
  assert.match(src, /html \+= openPositionsEmptyHtml\(snap\?\.openTradesState !== undefined \? snap\.openTradesState : readNativeJson\('getOpenTradesState', null\)\);/);
  assert.match(src, /premiumHistoryDays: premiumHistoryDaysLabel\(snap\?\.premiumHistoryState !== undefined/);
});
