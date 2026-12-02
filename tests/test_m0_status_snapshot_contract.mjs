// Research card vs the native snapshot contract (post-b549 ResearchStatusCache). Renders the REAL m0ResearchView /
// renderResearchCollector / m0SetResearchEnabled in a vm with a stub NativeBridge. JVM-free, device-free: these tests prove
// what the PWA card says for each payload shape; they do not prove how the phone behaves.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const start = src.indexOf('// ── M0 full-day research collector');
const end = src.indexOf("const EV12_SET_ACK_SCHEMA = 'ev_set_ack_v1';");
assert.ok(start > 0 && end > start);
const code = src.slice(start, end);

function load(native) {
  const el = { innerHTML: '' };
  const timers = [];
  const ctx = {
    JSON, Object, Array, String, Number, Math,
    document: { getElementById: (id) => (id === 'research-m0' ? el : null) },
    setTimeout: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length; },
    clearTimeout: (h) => { if (timers[h - 1]) timers[h - 1].live = false; },
  };
  if (native !== undefined) ctx.NativeBridge = native;
  vm.createContext(ctx);
  vm.runInContext(code + '\nthis.m0ResearchView = m0ResearchView; this.renderResearchCollector = renderResearchCollector; this.m0ResearchStatus = m0ResearchStatus; this.m0SetResearchEnabled = m0SetResearchEnabled; this.m0StatusMode = m0StatusMode; this.m0EnabledAuthoritative = m0EnabledAuthoritative;', ctx);
  return { ctx, el, timers, lastToggle: () => vm.runInContext('m0LastToggle', ctx) };
}

const counts = { available: true, reason: null, expected: 78, pending: 10, captured: 60, late: 2, partial: 1, missing: 5, unavailable: 0, chain_durable_acked: 60, chain_local_or_failed: 1 };
const data = (label, enabled = true) => ({
  schema: 'research_m0_collector_v2:status', enabled, collection_start: '2026-10-22', calendar_version: 'research_m0_cal_v1', label,
  sessions: [{ session_date: '2026-10-22', BNF: counts }],
  envelopes_today: { VALID: 3, NEUTRAL: 5, MISSING: 1, MALFORMED: 0, FORECAST_UNAVAILABLE: 1 }, envelopes_upload: 'LOCAL_ONLY_UPLOAD_NOT_DEPLOYED',
  protection: { integrity: 'OK', STAGED: 4, LAG_EXCEEDED: 0, CAPACITY_REJECTED: 0 }, conflicts_total: 0, failures: {},
});
const snapshot = (state, extra = {}) => Object.assign({ schema: 'research_status_snapshot_v1', state, computed_ms: 1, age_ms: 4000, dirty: false, compute_ms: 20, lock_wait_ms: 0, scan_ms: 20, error: null }, extra);

const FRESH = Object.assign(data('COLLECTING'), { reconcile: null, snapshot: snapshot('FRESH') });
const STALE = Object.assign(data('COLLECTING'), { reconcile: null, snapshot: snapshot('STALE', { age_ms: 56000, dirty: true }) });
const INITIALIZING = { schema: 'research_m0_collector_v2:status', label: 'INITIALIZING', label_text: 'Full-day research — status initializing (no snapshot yet)',
  snapshot: snapshot('INITIALIZING', { computed_ms: null, age_ms: null, compute_ms: null, lock_wait_ms: null, scan_ms: null }) };
const ERROR = { schema: 'research_m0_collector_v2:status', label: 'ERROR', label_text: 'Full-day research — status unavailable (refresh failed)',
  snapshot: snapshot('ERROR', { computed_ms: null, age_ms: null, error: 'IOException' }) };
const WITHHELD = { schema: 'research_m0_collector_v2:status', label: 'STALE', label_text: 'Full-day research — status stale (snapshot too old to show counts)',
  snapshot: snapshot('STALE', { age_ms: 17 * 60000 }) };
const OLDER_APK = data('COLLECTING');                                   // no snapshot object: computed synchronously
const OLDER_APK_ERROR = { label: 'ERROR', label_text: 'Full-day research — status unavailable', error: 'IOException' };

const render = (payload) => { const { ctx } = load({ getResearchCollectorStatus: () => JSON.stringify(payload) }); return ctx.m0ResearchView(ctx.m0ResearchStatus()); };
const TOGGLE = /Turn collector (on|off)/;

test('FRESH snapshot: the card is as before, with the collector switch and the export action', () => {
  const h = render(FRESH);
  assert.match(h, /Full-day research — collecting/); assert.match(h, /valid 3 · neutral 5 · missing 1 · malformed 0 · unavailable 1/);
  assert.match(h, /Turn collector off/); assert.match(h, /Export research evidence \(read-only\)/);
  assert.doesNotMatch(h, /last known|not current counts|hidden until/);
  assert.match(render(Object.assign({}, FRESH, { enabled: false, label: 'DISABLED' })), /Turn collector on/);
});

test('older APK payload (no snapshot object) is authoritative and renders exactly as before', () => {
  const h = render(OLDER_APK);
  assert.match(h, /Full-day research — collecting/); assert.match(h, /Turn collector off/); assert.doesNotMatch(h, /last known|initializing/);
  assert.equal(load({}).ctx.m0StatusMode({ available: true, label: 'COLLECTING', sessions: [] }), 'CURRENT');
  const { ctx } = load({ getResearchCollectorStatus: () => JSON.stringify(OLDER_APK) });
  assert.equal(ctx.m0EnabledAuthoritative(ctx.m0ResearchStatus()), true);
});

test('INITIALIZING: unknown, no zero counts, no tables, no capacity, no collector switch; export kept', () => {
  const h = render(INITIALIZING);
  assert.match(h, /status initializing \(no snapshot yet\)/); assert.match(h, /unknown right now/);
  assert.doesNotMatch(h, TOGGLE, 'no switch while enabled is unknown');
  assert.doesNotMatch(h, /valid 0|neutral 0|Forecast envelopes today|<table|Capacity|Integrity|staged 0|conflicts 0|Collection start/);
  assert.doesNotMatch(h, /— collecting|collector off/);
  assert.match(h, /Export research evidence \(read-only\)/);
});

test('ERROR (new and older-APK shapes): the explicit error, no counts, no switch; export kept', () => {
  for (const p of [ERROR, OLDER_APK_ERROR]) {
    const h = render(p);
    assert.match(h, /status unavailable \(IOException\)/);
    assert.doesNotMatch(h, TOGGLE); assert.doesNotMatch(h, /valid 0|<table|Capacity|Forecast envelopes today/);
    assert.match(h, /Export research evidence \(read-only\)/);
  }
});

test('STALE (56 s old, was collecting): shown only as last known with its age; the switch is withheld', () => {
  const h = render(STALE);
  assert.match(h, /Full-day research — collecting — last known, 56 s ago/);
  assert.match(h, /Last known values from 56 s ago \(the collector has changed since\)/); assert.match(h, /not current counts/);
  assert.match(h, /valid 3/, 'last known counts stay visible');
  assert.doesNotMatch(h, TOGGLE); assert.match(h, /Collector switch hidden until the on\/off state is current/);
  assert.match(h, /Export research evidence \(read-only\)/);
  assert.match(render(Object.assign({}, STALE, { snapshot: snapshot('STALE', { age_ms: 400000, error: 'IOException' }) })), /last known, 7 min ago[\s\S]*last refresh failed: IOException/);
});

test('withheld over-age snapshot: no counts, no enabled claim, no switch, age shown', () => {
  const h = render(WITHHELD);
  assert.match(h, /status stale \(snapshot too old to show counts\) \(last snapshot 17 min ago\)/);
  assert.doesNotMatch(h, TOGGLE); assert.doesNotMatch(h, /valid |<table|Capacity|Forecast envelopes today|— collecting/);
  assert.match(h, /Export research evidence \(read-only\)/);
});

test('absent numbers are shown as unknown or a dash, never as a defaulted zero', () => {
  const partial = Object.assign({}, FRESH); delete partial.envelopes_today; delete partial.protection; delete partial.conflicts_total;
  const h = render(partial);
  assert.match(h, /Forecast envelopes today: unknown \(not reported\)/); assert.match(h, /Integrity: unknown \(not reported\)/);
  assert.doesNotMatch(h, /valid 0|staged 0|conflicts 0/);
  const sparse = Object.assign({}, FRESH, { envelopes_today: { VALID: 2 } });
  assert.match(render(sparse), /valid 2 · neutral — · missing — · malformed — · unavailable —/);
});

test('mode and authority helpers', () => {
  const { ctx } = load({});
  assert.equal(ctx.m0StatusMode(null), 'UNAVAILABLE');
  assert.equal(ctx.m0StatusMode({ available: true, ...FRESH }), 'CURRENT');
  assert.equal(ctx.m0StatusMode({ available: true, ...STALE }), 'STALE');
  for (const p of [INITIALIZING, ERROR, WITHHELD, OLDER_APK_ERROR]) assert.equal(ctx.m0StatusMode({ available: true, ...p }), 'PLACEHOLDER');
  assert.equal(ctx.m0EnabledAuthoritative(FRESH), true); assert.equal(ctx.m0EnabledAuthoritative(OLDER_APK), true);
  for (const p of [STALE, INITIALIZING, ERROR, WITHHELD, null, {}, { enabled: 'true' }]) assert.equal(ctx.m0EnabledAuthoritative(p), false);
});

test('toggle: an authoritative acknowledgement is the readback', () => {
  const { ctx, lastToggle, el } = load({
    setResearchCollectorEnabled: (on) => JSON.stringify(Object.assign(data(on ? 'ENABLED_NOT_CAPTURING' : 'DISABLED', on), { snapshot: snapshot('FRESH') })),
    getResearchCollectorStatus: () => JSON.stringify(Object.assign(data('DISABLED', false), { snapshot: snapshot('FRESH') })),
  });
  ctx.m0SetResearchEnabled(false);
  assert.deepEqual({ ...lastToggle() }, { requested: false, readback: false });
  assert.match(el.innerHTML, /Requested off · app reads back off/); assert.doesNotMatch(el.innerHTML, /NOT applied|not confirmed/);
});

test('toggle: a failed acknowledgement never uses stale enabled data as confirmation', () => {
  const failures = [
    // native could not recompute: explicit error payload, then the cached (stale, dirty) snapshot still says enabled
    { ack: { label: 'ERROR', label_text: 'x', error: 'REFRESH_FAILED' }, status: STALE },
    // an acknowledgement that carries a boolean but from a non-fresh snapshot confirms nothing
    { ack: STALE, status: STALE },
    // no acknowledgement at all, placeholder status
    { ack: null, status: INITIALIZING },
  ];
  for (const f of failures) {
    const { ctx, lastToggle, el } = load({ setResearchCollectorEnabled: () => JSON.stringify(f.ack), getResearchCollectorStatus: () => JSON.stringify(f.status) });
    ctx.m0SetResearchEnabled(false);                                       // STALE says enabled=true: echoing it would read back "on"
    assert.equal(lastToggle().readback, undefined, JSON.stringify(f.ack));
    assert.match(el.innerHTML, /Requested off · app readback unavailable — not confirmed/);
    assert.doesNotMatch(el.innerHTML, /app reads back (on|off)/);
  }
});

test('toggle: a refusing native (older APK or stuck) still reads back the real state and warns on mismatch', () => {
  const { ctx, el } = load({
    setResearchCollectorEnabled: () => JSON.stringify(data('COLLECTING', true)),     // older-APK style, authoritative
    getResearchCollectorStatus: () => JSON.stringify(data('COLLECTING', true)),
  });
  ctx.m0SetResearchEnabled(false);
  assert.match(el.innerHTML, /Requested off · app reads back on — NOT applied/);
});

test('re-read while not current is bounded, single-timer, reset by an external render, and stops once FRESH', () => {
  let payload = INITIALIZING;
  const { ctx, timers } = load({ getResearchCollectorStatus: () => JSON.stringify(payload) });
  ctx.renderResearchCollector();
  assert.equal(timers.filter((t) => t.live).length, 1); assert.equal(timers[0].ms, 2000);
  ctx.renderResearchCollector();                                           // an external render replaces the pending timer
  assert.equal(timers.filter((t) => t.live).length, 1, 'never two timers');
  assert.equal(timers.at(-1).ms, 2000, 'external render restarts the schedule');
  let fired = 0;
  while (timers.some((t) => t.live) && fired < 20) { const t = timers.filter((x) => x.live).at(-1); t.live = false; t.fn(); fired++; }
  assert.equal(fired, 6, 'six bounded re-reads, then it stops (no render storm)');
  assert.deepEqual(timers.slice(-6).map((t) => t.ms), [2000, 4000, 8000, 15000, 30000, 60000]);
  // once the snapshot is FRESH the loop ends and the counter resets
  payload = INITIALIZING; ctx.renderResearchCollector();
  payload = FRESH; const t = timers.filter((x) => x.live).at(-1); t.live = false; t.fn();
  assert.equal(timers.filter((x) => x.live).length, 0, 'FRESH schedules nothing');
  payload = STALE; ctx.renderResearchCollector();
  assert.equal(timers.filter((x) => x.live).length, 1); assert.equal(timers.filter((x) => x.live)[0].ms, 2000, 'counter was reset');
});

test('a CURRENT card schedules nothing, and a missing timer API does not break rendering', () => {
  const { ctx, timers } = load({ getResearchCollectorStatus: () => JSON.stringify(FRESH) });
  ctx.renderResearchCollector(); assert.equal(timers.length, 0);
  const el = { innerHTML: '' };
  const c2 = { JSON, Object, Array, String, Number, Math, document: { getElementById: () => el }, NativeBridge: { getResearchCollectorStatus: () => JSON.stringify(INITIALIZING) } };
  vm.createContext(c2); vm.runInContext(code + '\nthis.renderResearchCollector = renderResearchCollector;', c2);
  assert.doesNotThrow(() => c2.renderResearchCollector()); assert.match(el.innerHTML, /status initializing/);
});

test('the card never offers the collector switch for any non-current payload, and never prints a zero for unknown data', () => {
  for (const [name, p] of Object.entries({ STALE, INITIALIZING, ERROR, WITHHELD, OLDER_APK_ERROR })) {
    const h = render(p);
    assert.doesNotMatch(h, TOGGLE, name);
    if (name !== 'STALE') assert.doesNotMatch(h, /: 0\b| 0 ·/, name);
  }
});
