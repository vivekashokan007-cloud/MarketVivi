// Codex R3-lite: the PWA must not publish its copy of the open list as an edit at startup or resume, and uses ID-scoped
// commands for entry, close and allowed rollback. These tests run the REAL app.js functions (and the REAL resume handler) in a vm
// against a JavaScript model of the native contract; that model is pinned to the Kotlin OpenTradesStore by the shared
// command_vectors.json (the Kotlin test OpenTradesCommandVectorsTest runs the same file against the real store). JVM-free and
// device-free: nothing here observes a phone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'app.js'), 'utf8');
const MA = path.resolve(process.env.MARKETAPP_DIR || path.join(here, '..', '..', 'Marketapp'));
const KT = path.join(MA, 'app/src/main/java/com/marketradar/app');
const VECTORS = path.join(MA, 'app/src/test/resources/open_trades/command_vectors.json');

function fn(name, asyncFn = false) {
  const head = `\n${asyncFn ? 'async ' : ''}function ${name}(`;
  const start = src.indexOf(head);
  assert.ok(start >= 0, `function ${name} not found`);
  const end = src.indexOf('\n}\n', start);
  return src.slice(start + 1, end + 3);
}
const protocolRegion = (() => {
  const a = src.indexOf('\nfunction syncToNative() {'); const b = src.indexOf('\nfunction formatServiceLastPoll(');
  assert.ok(a > 0 && b > a); return src.slice(a + 1, b + 1);
})();
const resumeSrc = (() => {
  const head = "    document.addEventListener('visibilitychange', async () => {";
  const a = src.indexOf(head); assert.ok(a > 0, 'resume handler not found');
  const b = src.indexOf('\n    });\n', a); assert.ok(b > a);
  return '__resume = async () => {' + src.slice(a + head.length, b) + '\n};';
})();

// ───────────────────────── JavaScript model of the native contract (mirrors OpenTradesStore) ─────────────────────────
const idOf = (r) => (r && r.id != null && r.id !== null ? String(r.id).trim() : '');
function makeNative({ commands = true } = {}) {
  const m = { list: [], markers: new Set(), closedLedger: new Set(), ruleB: new Map(), gen: 0, cloudState: 'PENDING', failNext: [], calls: [] };
  const closedByRuleB = () => [...m.ruleB].filter(([, s]) => s === 'EXIT_FILLED' || s === 'MANUAL_CLOSED').map(([k]) => k);
  const durable = () => new Set([...m.closedLedger, ...closedByRuleB()]);
  const closed = () => new Set([...m.markers, ...durable()]);
  const ack = (outcome, id = null, detail = null) => ({ ok: outcome === 'APPLIED' || outcome === 'UNCHANGED', outcome, id, detail });
  const commit = () => { const f = m.failNext.shift(); return f !== 'FAIL'; };
  m.upsert = (rowJson, restore) => {
    let row; try { row = JSON.parse(rowJson); } catch { return ack('REJECTED_INVALID', null, 'ROW_NOT_JSON_OBJECT'); }
    if (!row || typeof row !== 'object' || Array.isArray(row)) return ack('REJECTED_INVALID', null, 'ROW_NOT_JSON_OBJECT');
    const id = idOf(row); if (!id) return ack('REJECTED_INVALID', null, 'ROW_HAS_NO_ID');
    if (durable().has(id)) return ack(restore ? 'REFUSED_DURABLE_CLOSE' : 'REFUSED_CLOSED', id);
    if (!restore && m.markers.has(id)) return ack('REFUSED_CLOSED', id);
    const next = []; let replaced = false;
    for (const r of m.list) { if (idOf(r) === id) { if (!replaced) { next.push(row); replaced = true; } } else next.push(r); }
    if (!replaced) next.push(row);
    if (next.length > 200) return ack('REJECTED_INVALID', id, 'TOO_MANY_ROWS');
    const changed = JSON.stringify(next) !== JSON.stringify(m.list);
    const cleared = restore && m.markers.has(id);
    if (!changed && !cleared) return ack('UNCHANGED', id);
    if (!commit()) return ack('FAILED_PERSIST', id);
    if (cleared) m.markers.delete(id);
    m.list = next; if (changed) m.gen++;
    return ack('APPLIED', id);
  };
  m.remove = (idRaw) => {
    const id = String(idRaw ?? '').trim(); if (!id || id.length > 128) return ack('REJECTED_INVALID', null, 'ID_INVALID');
    const present = m.list.some(r => idOf(r) === id);
    if (!present && m.markers.has(id)) return ack('UNCHANGED', id, 'ALREADY_REMOVED');
    if (!commit()) return ack('FAILED_PERSIST', id);
    m.markers.add(id); m.list = m.list.filter(r => idOf(r) !== id); if (present) m.gen++;
    return ack('APPLIED', id);
  };
  m.recordClosed = (json) => {
    let id = ''; try { id = idOf(JSON.parse(json)); } catch { /* invalid */ }
    if (!id) return false;
    if (!commit()) return false;
    const present = m.list.some(r => idOf(r) === id);
    m.closedLedger.add(id); m.markers.add(id); m.list = m.list.filter(r => idOf(r) !== id); if (present) m.gen++;
    return true;
  };
  m.legacyWrite = (json) => {
    let incoming; try { incoming = JSON.parse(json); } catch { return 'UNCHANGED'; }
    if (!Array.isArray(incoming)) return 'UNCHANGED';
    const have = new Set(m.list.map(idOf)); let added = 0;
    for (const r of incoming) { const id = idOf(r); if (!id || have.has(id) || closed().has(id)) continue; if (m.list.length >= 200) break; m.list.push(r); added++; }
    if (!added) return 'UNCHANGED';
    if (!commit()) { m.list = m.list.slice(0, m.list.length - added); return 'FAILED'; }
    m.gen++; return 'WRITTEN';
  };
  m.cloudApply = (rows, genAtRequest) => {
    if (rows == null) return 'UNKNOWN';
    if (!rows.length) return 'CLOUD_EMPTY';
    if (m.gen !== genAtRequest || m.list.length) return 'DISCARDED_LOCAL_WON';
    const excluded = closed(); const eligible = rows.filter(r => !excluded.has(idOf(r)));
    if (!eligible.length) return 'ALL_LOCALLY_CLOSED';
    if (!commit()) return 'FAILED_PERSIST';
    m.list = eligible; m.gen++; return 'APPLIED';
  };
  m.state = () => {
    if (m.list.length) return { state: 'LOCAL', local_count: m.list.length };
    return { state: m.cloudState, local_count: 0 };
  };
  m.bridge = () => {
    const wrap = (name, f) => (...a) => { m.calls.push(name); return f(...a); };
    const b = {
      getOpenTrades: wrap('getOpenTrades', () => JSON.stringify(m.list)),
      getOpenTradesState: wrap('getOpenTradesState', () => JSON.stringify(m.state())),
      getServiceStatus: wrap('getServiceStatus', () => JSON.stringify({ running: true })),
      setOpenTrades: wrap('setOpenTrades', (j) => { m.legacyWrite(j); }),
      recordClosedTrade: wrap('recordClosedTrade', (j) => m.recordClosed(j)),
    };
    if (commands) {
      b.openTradeUpsert = wrap('openTradeUpsert', (j) => JSON.stringify(m.upsert(j, false)));
      b.openTradeRestore = wrap('openTradeRestore', (j) => JSON.stringify(m.upsert(j, true)));
      b.openTradeRemove = wrap('openTradeRemove', (id) => JSON.stringify(m.remove(id)));
    }
    return b;
  };
  return m;
}

// ───────────────────────── the PWA side: real functions in a vm ─────────────────────────
const universal = () => new Proxy(function () {}, { get: (t, k) => (k === 'then' ? undefined : k === Symbol.toPrimitive ? () => '' : universal()), apply: () => undefined });

function loadPwa(native, { state = {}, db = {} } = {}) {
  const logs = []; const warns = [];
  const bridge = native.bridge();
  const base = {
    JSON, Object, Array, Number, String, Boolean, Math, Map, Set, Promise, Date, Symbol, Error,
    console: { log() {}, warn: (...a) => warns.push(a.join(' ')), error() {} },
    STATE: Object.assign({ openTrades: [], _nativeMode: true }, state),
    NativeBridge: bridge, DB: db,
    localStorage: { getItem: () => null }, navigator: { onLine: false },
    document: { visibilityState: 'visible', getElementById: () => null },
    addNotificationLog: (title, body, type) => logs.push({ title, body, type }),
    renderAll: () => {}, updateWatchStatusHint: () => {}, isEvRuleBTrade: () => false,
  };
  base.window = { NativeBridge: bridge };
  const ctx = new Proxy(base, {
    has: () => true,
    get: (t, k) => (k in t ? t[k] : (typeof k === 'string' ? universal() : undefined)),
    set: (t, k, v) => { t[k] = v; return true; },
  });
  vm.createContext(ctx);
  const code = [fn('nativeBridge'), fn('safeParseNB'), fn('readNativeJson'), fn('readNativeValue'), fn('mergeGrossPeak'), fn('mergeGrossTrough'),
    fn('currentOpenTrades'), fn('findOpenTradeById'), fn('ev12NativeOpenIds'), fn('ev12InstallOpen'), fn('openPositionsEmptyHtml'),
    protocolRegion, fn('validateManualPaperInputs'), fn('manualPaperContractKey'),
    fn('resolveManualPaperKeys', true), fn('showManualEntryPending'), fn('pendingManualEntry'),
    "const MANUAL_ENTRY_PENDING_KEY = 'manual_paper_entry_pending_v1';",
    fn('clearManualPaperFills'), fn('finishManualEntry', true), fn('resolvePendingManualEntry', true), fn('buildManualPaperTrade'), fn('attachManualPaperContext'), fn('logManualTrade', true), fn('loadOpenTrade', true)].join('\n');
  vm.runInContext(code, ctx);
  vm.runInContext(resumeSrc, ctx);
  return { ctx, base, native, logs, warns, bridge, resume: () => base.__resume(), STATE: base.STATE, run: (c) => vm.runInContext(c, ctx) };
}
const T = (id, extra = {}) => ({ id, paper: true, status: 'OPEN', current_pnl: 0, ...extra });
const ids = (l) => Array.from(l, t => String(t.id));   // main-realm array (objects built inside the vm have another Array.prototype)
const plain = (x) => JSON.parse(JSON.stringify(x));
const writesFromBootOrResume = (native) => native.calls.filter(c => c === 'setOpenTrades' || c === 'openTradeRemove' || c === 'openTradeUpsert' || c === 'openTradeRestore' || c === 'recordClosedTrade');

// ───────────────────────── 0. the model is pinned to the Kotlin store by the shared vectors ─────────────────────────
test('the shared command vectors hold on the JavaScript model (the Kotlin test runs the same file against the real store)', () => {
  assert.ok(fs.existsSync(VECTORS), `command vectors not found at ${VECTORS}: set MARKETAPP_DIR to a Marketapp checkout`);
  const doc = JSON.parse(fs.readFileSync(VECTORS, 'utf8'));
  assert.equal(doc.schema, 'open_trade_command_vectors_v1'); assert.ok(doc.cases.length >= 10);
  const row = (id, pnl = 0) => JSON.stringify({ id, paper: true, status: 'OPEN', current_pnl: pnl });
  for (const c of doc.cases) {
    const m = makeNative(); let captured = null;
    c.steps.forEach((st, i) => {
      const at = `${c.name} step ${i + 1} (${st.op})`; let actual = null;
      switch (st.op) {
        case 'upsert': actual = m.upsert(row(st.id, st.pnl ?? 0), false).outcome; break;
        case 'upsertRaw': actual = m.upsert(st.json, false).outcome; break;
        case 'restore': actual = m.upsert(row(st.id, st.pnl ?? 0), true).outcome; break;
        case 'remove': actual = m.remove(st.id).outcome; break;
        case 'recordClosed': actual = m.recordClosed(JSON.stringify({ id: st.id, status: 'CLOSED' })) ? 'APPLIED' : 'FAILED'; break;
        case 'legacyWrite': actual = m.legacyWrite(JSON.stringify((st.rows || []).map(r => T(r.id, { current_pnl: r.pnl ?? 0 })))); break;
        case 'cloud': actual = m.cloudApply((st.ids || []).map(id => T(id)), m.gen); break;
        case 'cloudCapture': captured = m.gen; break;
        case 'cloudApply': actual = m.cloudApply((st.ids || []).map(id => T(id)), captured ?? m.gen); break;
        case 'mark': m.list.forEach(r => { if (idOf(r) === st.id) r.current_pnl = st.pnl; }); break;
        case 'drop': m.list = m.list.filter(r => idOf(r) !== st.id); break;
        case 'ruleB': m.ruleB.set(st.id, st.state); break;
        default: assert.fail(`unknown op ${st.op}`);
      }
      if (st.expect) assert.equal(actual, st.expect, `vector ${at}`);
    });
    assert.deepEqual(ids(m.list), c.final.open, `vector ${c.name}: final open list`);
    assert.deepEqual([...m.markers].sort(), [...c.final.markers].sort(), `vector ${c.name}: final markers`);
    for (const [k, v] of Object.entries(c.final.pnl || {})) assert.equal(m.list.find(r => idOf(r) === k)?.current_pnl, v, `vector ${c.name}: pnl of ${k}`);
  }
});

test('the bridge method names the PWA calls exist in the Kotlin bridge and in the injected JS facade', () => {
  assert.ok(fs.existsSync(path.join(KT, 'NativeBridge.kt')), `Marketapp checkout not found at ${MA}: set MARKETAPP_DIR`);
  const bridgeKt = fs.readFileSync(path.join(KT, 'NativeBridge.kt'), 'utf8'); const facade = fs.readFileSync(path.join(KT, 'MainActivity.kt'), 'utf8');
  for (const n of ['openTradeUpsert', 'openTradeRestore', 'openTradeRemove']) {
    assert.match(bridgeKt, new RegExp(`fun ${n}\\(`), `NativeBridge.kt fun ${n}`);
    assert.match(facade, new RegExp(`${n}: function\\(`), `facade entry ${n}`);
    assert.ok(src.includes(`NativeBridge.${n}(`), `app.js calls ${n}`);
  }
});

// ───────────────────────── 1. boot and resume never write the list ─────────────────────────
test('startup (the real loadOpenTrade) reads the native list and publishes nothing', async () => {
  const n = makeNative(); n.list = [T('a', { current_pnl: 12 })]; n.cloudState = 'LOCAL';
  const p = loadPwa(n);
  await p.run('loadOpenTrade()');
  assert.deepEqual(ids(p.STATE.openTrades), ['a']);
  assert.deepEqual(writesFromBootOrResume(n), [], 'boot must not write, remove or tombstone anything');
  assert.deepEqual([...n.markers], []);
});

test('late recovered position: native recovers it AFTER the PWA read an empty list; the real resume handler adopts it and never deletes or tombstones it', async () => {
  const n = makeNative(); n.cloudState = 'PENDING';
  const p = loadPwa(n);
  await p.run('loadOpenTrade()');                                  // boot: native list empty, cloud check pending
  assert.deepEqual(ids(p.STATE.openTrades), []);
  assert.equal(n.cloudApply([T('recovered', { current_pnl: 40 })], n.gen), 'APPLIED');   // the bootstrap lands natively afterwards
  n.calls.length = 0;
  await p.resume();                                                 // the REAL visibilitychange handler
  assert.deepEqual(ids(p.STATE.openTrades), ['recovered'], 'resume adopts the recovered position');
  assert.deepEqual(ids(n.list), ['recovered']); assert.deepEqual([...n.markers], [], 'no close marker was created');
  assert.deepEqual(writesFromBootOrResume(n), [], 'resume wrote nothing');
});

test('empty or stale JS snapshot at resume: it can neither remove a native position nor resurrect a closed id', async () => {
  const n = makeNative(); n.list = [T('a', { current_pnl: 99 })]; n.markers.add('b'); n.cloudState = 'LOCAL';
  const p = loadPwa(n, { state: { openTrades: [T('a', { current_pnl: -5, _journey: { spot_high: 1 } }), T('b')] } });   // stale: has b (closed natively)
  await p.resume();
  assert.deepEqual(ids(p.STATE.openTrades), ['a'], 'the closed id is not kept; the native row is');
  assert.equal(p.STATE.openTrades[0].current_pnl, 99, 'native live mark wins'); assert.deepEqual(plain(p.STATE.openTrades[0]._journey), { spot_high: 1 }, 'JS-only fields are kept');
  assert.deepEqual(writesFromBootOrResume(n), []); assert.deepEqual([...n.markers], ['b'], 'the marker was neither cleared nor duplicated');
  // an empty JS list with native positions: adopted, not written
  const q = loadPwa(n, { state: { openTrades: [] } }); await q.resume();
  assert.deepEqual(ids(q.STATE.openTrades), ['a']); assert.deepEqual(ids(n.list), ['a']);
});

test('a different legitimate OPEN row is kept: the PWA holds x, native holds x and y', async () => {
  const n = makeNative(); n.list = [T('x', { current_pnl: 3 }), T('y', { current_pnl: 7 })]; n.cloudState = 'LOCAL';
  const p = loadPwa(n, { state: { openTrades: [T('x')] } });
  await p.resume();
  assert.deepEqual(ids(p.STATE.openTrades).sort(), ['x', 'y']); assert.deepEqual(ids(n.list).sort(), ['x', 'y']);
  assert.deepEqual(writesFromBootOrResume(n), []);
});

test('an empty native list with a PENDING or FAILED cloud check is UNKNOWN: the screen keeps what it shows; only an authoritative empty clears it', async () => {
  for (const cloudState of ['PENDING', 'FAILED']) {
    const n = makeNative(); n.cloudState = cloudState;
    const p = loadPwa(n, { state: { openTrades: [T('shown')] } });
    await p.resume();
    assert.deepEqual(ids(p.STATE.openTrades), ['shown'], `${cloudState}: unknown is not "no positions"`);
    assert.match(p.ctx.openPositionsEmptyHtml({ state: cloudState }), /unknown/);
  }
  const n = makeNative(); n.cloudState = 'CLOUD_EMPTY';
  const p = loadPwa(n, { state: { openTrades: [T('gone')] } }); await p.resume();
  assert.deepEqual(ids(p.STATE.openTrades), [], 'an authoritative empty answer clears it');
  assert.match(p.ctx.openPositionsEmptyHtml({ state: 'CLOUD_EMPTY' }), /No open positions/);
});

test('static: boot and resume contain no whole-list publish; syncToNative survives only as the explicit-command fallback', () => {
  assert.doesNotMatch(fn('loadOpenTrade', true), /syncToNative\(/);
  assert.doesNotMatch(resumeSrc, /syncToNative\(/); assert.match(resumeSrc, /adoptNativeOpenTrades\('resume'\)/);
  const calls = src.match(/syncToNative\(\)/g) || [];
  assert.equal(calls.length, 2, 'only the definition and the legacy fallback inside publishOpenTradeCommand');
  assert.match(fn('publishOpenTradeCommand'), /if \(ack\.legacy\)[\s\S]*syncToNative\(\)/);
  assert.equal((src.match(/NativeBridge\.setOpenTrades\(/g) || []).length, 1, 'setOpenTrades is called in exactly one place');
});

// ───────────────────────── 2. entry, close, rollback: ID-scoped and acknowledged ─────────────────────────
test('Paper entry and close work offline: native is local, the cloud check stays FAILED (unknown) and is never turned into an authoritative empty', () => {
  const n = makeNative(); n.cloudState = 'FAILED';
  const p = loadPwa(n);
  p.run("addOpenTradeToState({ id: 'paper-local-1', paper: true, status: 'OPEN', current_pnl: 0 })");
  assert.deepEqual(ids(n.list), ['paper-local-1']); assert.deepEqual(ids(p.STATE.openTrades), ['paper-local-1']);
  assert.deepEqual(n.calls.filter(c => c.startsWith('openTrade')), ['openTradeUpsert']);
  p.run("removeOpenTradeFromState('paper-local-1')");
  assert.deepEqual(n.list, []); assert.deepEqual([...n.markers], ['paper-local-1']); assert.deepEqual(ids(p.STATE.openTrades), []);
  assert.equal(n.state().state, 'FAILED', 'still unknown, not CLOUD_EMPTY');
  assert.match(p.ctx.openPositionsEmptyHtml(n.state()), /unknown/);
  assert.equal(n.calls.includes('setOpenTrades'), false, 'no whole-list write');
});

test('a closed id is refused if the PWA tries to enter it again, and is not kept in STATE', () => {
  const n = makeNative(); const p = loadPwa(n);
  p.run("addOpenTradeToState({ id: 'p1', paper: true })"); p.run("removeOpenTradeFromState('p1')");
  const ack = p.run("addOpenTradeToState({ id: 'p1', paper: true })");
  assert.equal(ack.outcome, 'REFUSED_CLOSED'); assert.deepEqual(ids(p.STATE.openTrades), []); assert.deepEqual(n.list, []);
  assert.deepEqual(plain(p.STATE.nativeOpenPending || {}), {}, 'a final refusal is not retried');
});

test('EV12 install: a plain new entry; an allowed rollback after a NOT_RECORDED manual close; a recorded close is never restored', () => {
  const n = makeNative(); const p = loadPwa(n);
  assert.equal(p.run("ev12InstallOpen({ id: 'e1', paper: true })"), true); assert.deepEqual(ids(n.list), ['e1']);
  p.run("removeOpenTradeFromState('e1')");                                          // the manual close removed it first
  assert.equal(p.run("ev12InstallOpen({ id: 'e1', paper: true })"), false, 'a plain entry for a removed id is refused');
  assert.equal(p.run("ev12InstallOpen({ id: 'e1', paper: true }, { restore: true })"), true, 'NOT_RECORDED: the allowed rollback restores it');
  assert.deepEqual(ids(n.list), ['e1']); assert.deepEqual([...n.markers], []);
  p.run("removeOpenTradeFromState('e1')"); assert.equal(n.recordClosed(JSON.stringify({ id: 'e1' })), true);   // recorded close (durable)
  assert.equal(p.run("ev12InstallOpen({ id: 'e1', paper: true }, { restore: true })"), false, 'a durable close is never restored');
  assert.deepEqual(n.list, []); assert.deepEqual(ids(p.STATE.openTrades), []);
  // Rule B / manual arbitration terminal state is a durable close too
  n.ruleB.set('e2', 'MANUAL_CLOSED');
  assert.equal(p.run("ev12InstallOpen({ id: 'e2', paper: true }, { restore: true })"), false);
});

test('a close that native did not persist is not silently done: it is shown, retried on resume and on the next poll, and the position stays visible while native says it is open', async () => {
  const n = makeNative(); n.list = [T('c1')]; n.cloudState = 'LOCAL'; const p = loadPwa(n, { state: { openTrades: [T('c1')] } });
  n.failNext = ['FAIL', 'FAIL'];                                  // the close fails, and so does the retry made by the resume
  const pend = p.run("(function () { removeOpenTradeFromState('c1'); return STATE.nativeOpenPending; })()");
  assert.deepEqual(ids(n.list), ['c1'], 'native did not persist the close: the position is still open there');
  assert.equal(pend.c1.kind, 'remove'); assert.equal(pend.c1.outcome, 'FAILED_PERSIST');
  assert.equal(p.logs.length, 1); assert.equal(p.logs[0].type, 'urgent'); assert.match(p.logs[0].body, /could not store this close/);
  await p.resume();                                               // retry (fails again), then adopt the native truth
  assert.deepEqual(ids(p.STATE.openTrades), ['c1'], 'visible again: native says it is open (never a silent close)');
  assert.equal(p.STATE.nativeOpenPending.c1.attempts, 2);
  // the next poll re-sends the close; it succeeds and clears the pending entry; no second alert
  assert.equal(p.run('retryPendingNativeOpenCommands()'), 1);
  assert.deepEqual(n.list, []); assert.deepEqual([...n.markers], ['c1']); assert.deepEqual(plain(p.STATE.nativeOpenPending), {});
  assert.equal(p.logs.length, 1, 'one alert, not one per retry');
  assert.equal(p.run('retryPendingNativeOpenCommands()'), 0);
  // when the retry made by the resume succeeds, the adoption reads the result: the position is gone, nothing is stale
  const m = makeNative(); m.list = [T('c2')]; m.cloudState = 'LOCAL'; const q = loadPwa(m, { state: { openTrades: [T('c2')] } });
  m.failNext = ['FAIL']; q.run("removeOpenTradeFromState('c2')");
  await q.resume();
  assert.deepEqual(ids(q.STATE.openTrades), []); assert.deepEqual(m.list, []); assert.deepEqual([...m.markers], ['c2']);
});

test('a failed entry stays visible and is retried; retries are bounded', () => {
  const n = makeNative(); const p = loadPwa(n);
  n.failNext = ['FAIL'];
  p.run("addOpenTradeToState({ id: 'e9', paper: true })");
  assert.deepEqual(ids(p.STATE.openTrades), ['e9'], 'the position stays on screen'); assert.deepEqual(n.list, []);
  assert.equal(p.STATE.nativeOpenPending.e9.kind, 'upsert');
  p.run('retryPendingNativeOpenCommands()');
  assert.deepEqual(ids(n.list), ['e9']); assert.deepEqual(plain(p.STATE.nativeOpenPending), {});
  // permanent failure: attempts are bounded
  const n2 = makeNative(); const q = loadPwa(n2); n2.failNext = new Array(500).fill('FAIL');
  q.run("addOpenTradeToState({ id: 'z', paper: true })");
  for (let i = 0; i < 100; i++) q.run('retryPendingNativeOpenCommands()');
  assert.equal(q.STATE.nativeOpenPending.z.attempts, 20);
});

test('bridge errors and malformed acks are never treated as success', () => {
  const n = makeNative(); const p = loadPwa(n);
  p.base.NativeBridge.openTradeUpsert = () => { throw new Error('bridge dead'); };
  p.run("addOpenTradeToState({ id: 'b1', paper: true })");
  assert.equal(p.STATE.nativeOpenPending.b1.outcome, 'BRIDGE_ERROR');
  p.base.NativeBridge.openTradeUpsert = () => 'not json';
  p.run("addOpenTradeToState({ id: 'b2', paper: true })");
  assert.equal(p.STATE.nativeOpenPending.b2.outcome, 'BAD_ACK');
});

test('an older native build without the commands: explicit entry/close fall back to the whole-list setter, boot and resume still never write', async () => {
  const n = makeNative({ commands: false }); const p = loadPwa(n);
  p.run("addOpenTradeToState({ id: 'o1', paper: true })");
  assert.deepEqual(ids(n.list), ['o1']); assert.ok(n.calls.includes('setOpenTrades'));
  n.calls.length = 0;
  await p.run('loadOpenTrade()'); await p.resume();
  assert.deepEqual(writesFromBootOrResume(n), [], 'no write at boot or resume even against an older native build');
});

test('boot offers rows from a non-native source as explicit entries (native refuses closed ids), never as a whole-list write', async () => {
  const n = makeNative(); n.upsert(JSON.stringify(T('paper-local-1', { local_only: true })), false);
  n.calls.length = 0; n.markers.add('closed'); n.cloudState = 'LOCAL';
  const p = loadPwa(n, { db: { getOpenTrades: async () => [T('k1'), T('closed')] } });
  await p.run('loadOpenTrade()');
  assert.deepEqual(ids(n.list), ['paper-local-1', 'k1']);
  assert.deepEqual(ids(p.STATE.openTrades), ['paper-local-1', 'k1']);
  assert.equal(n.calls.includes('setOpenTrades'), false);
  assert.deepEqual(n.calls.filter(c => c === 'openTradeUpsert').length, 2);
});

test('static: only the two rollback sites ask for restore; a new acceptance is a plain entry', () => {
  assert.equal((src.match(/ev12InstallOpen\([^)]*\{ restore: true \}\)/g) || []).length, 2, 'the NOT_RECORDED rollback and the recovered acceptance');
  const notRecorded = src.slice(src.indexOf("arb.state === 'NOT_RECORDED'"), src.indexOf("arb.state === 'NOT_RECORDED'") + 700);
  assert.match(notRecorded, /ev12InstallOpen\(trade, \{ restore: true \}\)/);
  assert.match(fn('ev12RecoverAcceptances', true), /ev12InstallOpen\(trade, \{ restore: true \}\)/);
  assert.match(fn('ev12PersistAcceptance', true), /if \(!ev12InstallOpen\(trade\)\)/);
});

test('actual manual Paper entry only reports saved after an offline native acknowledgement, and retries cleanly after a view reload', async()=>{
  const n=makeNative();
  const makeView=()=>{
    const alerts=[], sounds=[];
    const p=loadPwa(n,{state:{bnfExpiry:'2026-12-29',tradeMode:'intraday'},db:{insertTrade:async()=>null}});
    const entries={'mt-expiry':'2026-12-29','mt-type':'BEAR_PUT','mt-index':'BNF','mt-sell':'45000','mt-buy':'45100','mt-sell-ltp':'95','mt-buy-ltp':'110','mt-lots':'1','mt-stop':'10','mt-target':'30','mt-reason':'Owner test','mt-buy-key':'NSE_FO|1','mt-sell-key':'NSE_FO|2'};
    p.base.document.getElementById=k=>k==='mt-paper'?{checked:true}:entries[k]?{value:entries[k]}:null;
    Object.assign(p.base,{alert:x=>alerts.push(x),playSound:x=>sounds.push(x),switchTab:()=>{},
      C:{CREDIT_TYPES:[],BNF_LOT:30},bd:{},API:{minutesSinceOpen:()=>20},bnfNewEntryAllowed:()=>true,
      canPaperTrade:()=>true,parseFloat,readValidatedMorningFiiDii:()=>({}),readVixPreviousCloseAttribution:()=>({})});
    for(const k of ['getLatestPoll','getBaseline','getBnfChain','getBnfBreadth','getGlobalDirection'])p.bridge[k]=()=>'{}';
    p.bridge.getBnfChain=()=>JSON.stringify({strikes:{
      45100:{PE:{contract_expiry:'2026-12-29',underlying_key:'NSE_INDEX|Nifty Bank',instrument_key:'NSE_FO|1'}},
      45000:{PE:{contract_expiry:'2026-12-29',underlying_key:'NSE_INDEX|Nifty Bank',instrument_key:'NSE_FO|2'}}
    }});
    p.bridge.resolveManualPaperLot=()=>JSON.stringify({resolved:true,expiry:'2026-12-29',number_of_lots:1,contract_lot_size:30,quantity_units:30});
    return {p,alerts,sounds};
  };
  n.failNext=['FAIL'];
  const a=makeView();
  await a.p.run('logManualTrade()');
  assert.equal(n.list.length,0);
  assert.deepEqual(a.sounds,[]);
  assert.match(a.alerts[0],/not saved/);
  assert.deepEqual(ids(a.p.STATE.openTrades),[]);
  assert.deepEqual(plain(a.p.STATE.nativeOpenPending || {}),{});
  const b=makeView();
  await b.p.run('logManualTrade()');
  assert.equal(n.list.length,1);
  assert.equal(n.list[0].local_only,true);
  assert.deepEqual(b.sounds,['entry']);
  assert.match(b.alerts[0],/saved on this device only/);
});
