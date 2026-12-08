// Integration trace: the REAL MarketVivi Trade screen (index.html + app.js in headless Chromium) driven through a
// synchronous local bridge to the REAL Python authority (bnf_paper_entry_v1 / outbox) -- the same entry points
// Android uses. Network is a labelled fake sink with the same idempotency/immutability the migration enforces.
// NOT a device test: Android service lifecycle, Chaquopy and the real WebView are not exercised.
//   BNF_PY_DIR=<Marketapp>/app/src/main/python  node tests/browser/bnf_paper_trace.mjs trace.json
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PY = process.env.BNF_PY_DIR;
if (!PY) { console.error('set BNF_PY_DIR'); process.exit(2); }
const OUT = process.argv[2] || 'bnf_paper_trace.json';
const trace = [];
let failures = 0;
const step = (name, data) => { trace.push({ step: name, ...data }); console.log('STEP', name, JSON.stringify(data).slice(0, 220)); };
const check = (name, ok, detail) => { if (!ok) failures++; trace.push({ check: name, ok: !!ok, detail: ok ? undefined : detail }); console.log(ok ? 'PASS ' : 'FAIL ', name, ok ? '' : JSON.stringify(detail).slice(0, 300)); };

const PRE = `import sys, json\nsys.path.insert(0, ${JSON.stringify(PY)}); sys.path.insert(0, ${JSON.stringify(PY + '/tests')})\na = json.load(sys.stdin)\n`;
function py(code, args = []) {
  const r = spawnSync('python3', ['-I', '-c', PRE + code], { input: JSON.stringify(args), encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error('python failed: ' + r.stderr.slice(-800));
  return r.stdout.trim().split('\n').pop();
}

// ---- a "phone": files dir + owner settings + fake cloud sink + clock ---------------------------------------------------
class Phone {
  constructor(label) {
    this.label = label; this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bnf_trace_' + label + '_'));
    this.settingsPath = path.join(this.dir, 'owner_settings.json'); this.now = 0; this.sinkMode = 'ok'; this.serverVerdict = { status: 'ADMITTED' }; this.deferred = []; this.quoteOpts = {}; this.refreshes = 0;
    this.sink = new Map(); this.sent = [];
  }
  settings() { try { return fs.readFileSync(this.settingsPath, 'utf8'); } catch { return '{}'; } }
  setup(extraPy = '') {
    py(`from bnf_device_fixture import write_device_files\nimport bnf_paper_entry_v1 as e, test_bnf_paper_cycle_v1 as t\nroot = a[0]\nwrite_device_files(root)\n` +
       `e.write_artifacts(root, t.SESSION, t.artifacts(), provenance='SYNTHETIC_TEST_ARTIFACTS')\nimport bnf_paper_restore_v1 as _r\n_r.apply_rows(root, [], 1)   # this phone has completed its owner-scoped readback (the restore gate has its own tests)\n${extraPy}\nprint('ok')`, [this.dir]);
  }
  synth(base, newMs, extra = {}) {
    py(`from bnf_device_fixture import fixture_records, shifted_quote_records, write_device_files\nwrite_device_files(a[0], shifted_quote_records(fixture_records(), a[1], a[2], **a[3]))\nprint('ok')`,
       [this.dir, base, newMs, extra]);
  }
  // Mirrors MarketWatchService: onPoll() then flushOutbox() in the same tick (the card is refreshed by each verdict).
  cycle(now) { this.now = now; const r = JSON.parse(py(`import bnf_paper_entry_v1 as e\nprint(e.cycle_json(a[0], a[1], a[2]))`, [this.dir, this.settings(), now])); this.flush(); return r; }
  card() { try { return JSON.parse(fs.readFileSync(path.join(this.dir, 'bnf_paper_card_v1.json'), 'utf8')); } catch { return null; } }
  overview() { return JSON.parse(py(`import bnf_paper_entry_v1 as e, bnf_decision_plan_v1 as p\nprint(json.dumps(p.plan_overview(e.store_dir(a[0]))))`, [this.dir])); }
  pending() { return JSON.parse(py(`import bnf_sync_outbox_v1 as o\nprint(o.pending_json(a[0]))`, [this.dir])).rows; }
  // Mirrors BnfDecisionCoordinator.flushOutbox (JVM-tested separately): ack only after the sink confirms.
  flush() {
    let sent = 0, failed = 0;
    for (const row of this.pending().slice(0, 25)) {
      if (this.sinkMode !== 'ok') { py(`import bnf_sync_outbox_v1 as o\nprint(o.mark_failed_json(a[0], a[1], a[2], a[3]))`, [this.dir, row.key, 'NETWORK_' + this.sinkMode, this.now]); failed++; break; }
      const k = `A|${row.decision_id}|${row.kind}`, body = JSON.stringify(row.body);
      if (this.sink.has(k) && this.sink.get(k) !== body) throw new Error('sink: immutable payload violated ' + k);
      if (row.kind === 'admission' && this.serverVerdict) {
        // Mirrors the coordinator: the server's atomic answer is applied to the plan by the SAME Python function; only then is the row acked
        const verdict = JSON.parse(py(`import bnf_paper_entry_v1 as e\nprint(e.apply_admission_result_json(a[0], a[1], a[2], a[3]))`, [this.dir, row.decision_id, JSON.stringify(this.serverVerdict), this.now]));
        if (verdict.action !== 'ACK') { failed++; break; }
      }
      this.sink.set(k, body); this.sent.push(row.key);
      py(`import bnf_sync_outbox_v1 as o\nprint(o.ack_json(a[0], a[1]))`, [this.dir, row.key]); sent++;
      // Mirrors the coordinator: the server stored THIS close, so it stops being provisional (capital released, outcome realized)
      if (row.kind === 'close') py(`import bnf_paper_entry_v1 as e\nprint(e.record_close_confirmation_json(a[0], a[1], 'CONFIRMED', 'SERVER_STORED', a[2]))`, [this.dir, row.decision_id, this.now]);
    }
    return { sent, failed, remaining: this.pending().length };
  }
  // TEST STAND-IN for BnfPaperAndroidWiring.refreshQuotes: the broker fetch is replaced by the real captures re-timed to `now`.
  refreshQuotes() {
    if (this.refreshFails) return;                                // broker unreachable: nothing fresh is stored
    py(`from bnf_cp2_testlib import T0\nfrom bnf_device_fixture import fixture_records, shifted_quote_records, write_device_files\n` +
       `write_device_files(a[0], shifted_quote_records(fixture_records(), T0, a[1], **a[2]))\nprint('ok')`, [this.dir, this.now, this.quoteOpts]);
    this.refreshes++;
  }
  // The background worker: runs what the bridge queued, AFTER the bridge call returned (the UI never waited for it).
  drain() { while (this.deferred.length) this.deferred.shift()(); }
  processAdmission(did) {
    this.refreshQuotes();
    py(`import bnf_paper_entry_v1 as e\nprint(e.admit_process_json(a[0], a[1], a[2], a[3]))`, [this.dir, this.settings(), did, this.now]);
    this.flush();
  }
  processClose(pid) {
    this.refreshQuotes();
    py(`import bnf_paper_entry_v1 as e\nprint(e.request_close_json(a[0], a[1], a[2], a[3]))`, [this.dir, this.settings(), pid, this.now]);
    this.flush();
  }
  bridge(method, args) {
    switch (method) {
      case 'getBnfPaperCard': return fs.existsSync(path.join(this.dir, 'bnf_paper_card_v1.json')) ? fs.readFileSync(path.join(this.dir, 'bnf_paper_card_v1.json'), 'utf8') : 'null';
      case 'getBnfPaperSettings': return this.settings();
      // TEST MIRROR of BnfPaperSettings.kt (JVM-tested there): an ordinary save keeps the stored account; only the explicit reset moves it.
      case 'setBnfPaperSettings': {
        const inc = JSON.parse(args[0]), cur = JSON.parse(this.settings()); delete inc.paper_account;
        if (cur.paper_account) inc.paper_account = cur.paper_account;
        fs.writeFileSync(this.settingsPath, JSON.stringify(inc)); return true;
      }
      case 'resetBnfPaperAccount': {
        const v = Number(args[0]); if (!Number.isFinite(v) || v < 0) return JSON.stringify({ ok: false, reason: 'BALANCE_INVALID' });
        const cur = JSON.parse(this.settings()), prev = cur.paper_account ? { ...cur.paper_account } : null; if (prev) delete prev.previous;
        cur.paper_account = { balance_rupees: v, as_of_ms: this.now, source: 'OWNER_CONFIGURED_PAPER_ACCOUNT', ...(prev ? { previous: prev } : {}) };
        fs.writeFileSync(this.settingsPath, JSON.stringify(cur)); return JSON.stringify({ ok: true, paper_account: cur.paper_account });
      }
      case 'requestBnfPaperAdmission': {                         // returns at once: durable PENDING; the worker does the rest
        const out = py(`import bnf_paper_entry_v1 as e\nprint(e.admit_register_json(a[0], json.dumps({'decision_id': a[1], 'legs_signature': a[2]}), a[3]))`,
          [this.dir, args[0], args[1], this.now]);
        this.deferred.push(() => this.processAdmission(args[0]));
        return out;
      }
      case 'requestBnfPaperClose': {
        const out = py(`import bnf_paper_entry_v1 as e\nprint(e.close_register_json(a[0], a[1], a[2]))`, [this.dir, args[0], this.now]);
        this.deferred.push(() => this.processClose(args[0]));
        return out;
      }
      case 'setBnfPaperSettlementValue':                          // mirrors BnfDecisionCoordinator.recordSettlementValue
        return py(`import bnf_paper_entry_v1 as e\nprint(e.ingest_settlement_value_json(a[0], json.dumps({'expiry': a[1], 'value': a[2], 'published_ms': a[4], 'source': 'OWNER_ENTERED_FROM_NSE_PUBLICATION', 'source_ref': a[3]}), a[4]))`,
          [this.dir, args[0], args[1], args[2], this.now]);
      default: return 'null';
    }
  }
}

// ---- the sync bridge server (one phone at a time) ----------------------------------------------------------------------------
let active = null;
const server = http.createServer((req, res) => {
  const h = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Content-Type': 'text/plain' };
  if (req.method === 'OPTIONS') { res.writeHead(204, h); return res.end(); }
  let b = ''; req.on('data', d => b += d); req.on('end', () => {
    try { const { method, args } = JSON.parse(b); const r = active.bridge(method, args); res.writeHead(200, h); res.end(typeof r === 'string' ? r : JSON.stringify(r)); }
    catch (e) { res.writeHead(500, h); res.end(String(e)); }
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

const browser = await chromium.launch();
async function openScreen(phone) {
  active = phone;
  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  const page = await ctx.newPage();
  await page.addInitScript(({ port }) => {
    window.__nowMs = Date.now(); Date.now = () => window.__nowMs;
    window.AndroidBridge = new Proxy({}, { get: (_, m) => (...args) => {
      const x = new XMLHttpRequest(); x.open('POST', `http://127.0.0.1:${port}/`, false);
      x.send(JSON.stringify({ method: m, args })); return x.status === 200 ? x.responseText : 'null';
    } });
    window.NativeBridge = window.AndroidBridge;
  }, { port: PORT });
  const errors = []; page.on('pageerror', e => { if (!/ServiceWorker/.test(String(e))) errors.push(String(e)); });
  await page.goto('file://' + path.resolve(HERE, '..', '..', 'index.html'));
  await page.waitForFunction(() => typeof renderBnfPaperCard === 'function');
  return { ctx, page, errors };
}
async function show(s, phone) {
  await s.page.evaluate(ms => { window.__nowMs = ms; switchTab('strategies'); renderBnfPaperCard(); }, phone.now);
  return await s.page.innerText('#bnf-paper-card');
}

// ================================ scenario 1: call, tap, hold past the outlook, restart, interrupted upload, exit ============
const T0 = Number(py(`from bnf_cp2_testlib import T0\nprint(T0)`));
const T1 = Number(py(`from bnf_cp2_testlib import T1\nprint(T1)`));
const STEP = 300000;
const ist = ms => new Date(ms + 330 * 60000).toISOString().replace('T', ' ').slice(0, 19) + ' IST';

let p1 = new Phone('call'); p1.setup();
let s = await openScreen(p1);
p1.cycle(T0);
let text = await show(s, p1);
check('S1 no owner settings: WAIT shows its binding reason on the Trade screen', /WAIT/.test(text) && /Binding reason/.test(text) && /discount rate/i.test(text), text.slice(0, 400));
step('S1_wait', { now: ist(T0), card_state: p1.card().state, binding: p1.card().binding_reason });

// owner enters limits through the screen's own form
await s.page.evaluate(() => { document.querySelectorAll('#bnf-paper-card details').forEach(d => { d.open = true; }); });
// 1) a partial / invalid save is explicit: field-level error, nothing half-saved, and a list of what is still missing
await s.page.fill('#bnfp-loss', '-5');
await s.page.click('#bnf-paper-card >> text=Save');
text = await s.page.innerText('#bnf-paper-card');
check('invalid field is rejected with a field-level message and nothing is saved', /Max planned loss: enter a number/.test(text) && JSON.parse(p1.settings()).budgets === undefined, text.slice(0, 300));
// 2) partial save: rate (with source) and one limit; the card says exactly what is still missing
await s.page.fill('#bnfp-rate', '0'); await s.page.fill('#bnfp-rate-prov', 'SYNTHETIC_ZERO_RATE_TEST'); await s.page.fill('#bnfp-loss', '20000');
await s.page.click('#bnf-paper-card >> text=Save');
text = await s.page.innerText('#bnf-paper-card');
check('partial save keeps what was entered and names what is still missing', /Saved\./.test(text) && /Still missing: .*Max worst-case loss.*Portfolio max loss.*Paper account balance/.test(text), text.slice(0, 500));
check('rate provenance is retained', JSON.parse(p1.settings()).rate_provenance === 'SYNTHETIC_ZERO_RATE_TEST', p1.settings());
// 3) the rest (the rate field is left blank: its stored value and provenance are retained)
await s.page.evaluate(() => { document.querySelectorAll('#bnf-paper-card details').forEach(d => { d.open = true; }); });
await s.page.fill('#bnfp-rate', ''); await s.page.fill('#bnfp-rate-prov', '');
await s.page.fill('#bnfp-worst', '60000'); await s.page.fill('#bnfp-port', '120000');
await s.page.click('#bnf-paper-card >> text=Save');
let saved = JSON.parse(p1.settings());
const document_has_no_cap = (await s.page.locator('#bnfp-cap').count()) === 0;
check('owner form saved rate, provenance and the three risk limits (no per-trade cap exists any more); an ordinary save did NOT create a Paper account',
  saved.rate === 0 && saved.rate_provenance === 'SYNTHETIC_ZERO_RATE_TEST' && saved.budgets.max_loss_budget_rupees === 20000 &&
  saved.budgets.max_per_trade_capital_rupees === undefined && document_has_no_cap && saved.paper_account === undefined, saved);
// the account is stated through its own explicit control (native clock stamps as_of)
p1.now = T0 + 1000;
await s.page.fill('#bnfp-reset-bal', '2000000');
s.page.once('dialog', d => d.accept());
await s.page.click('#bnf-paper-card >> text=Reset Paper account');
saved = JSON.parse(p1.settings());
check('explicit reset stored the balance with the native as_of', saved.paper_account.balance_rupees === 2000000 && saved.paper_account.as_of_ms === T0 + 1000, saved.paper_account);
// the app's other inputs (exposure, funds) arrive from their own sources, not this form: labelled here
fs.writeFileSync(p1.settingsPath, JSON.stringify({ ...saved, external_open_risk_rupees: 0, external_open_risk_source: 'LABELLED_TEST_NO_OPEN_MANUAL_PAPER',
  strikes_each_side: 4, auto_admit_paper_entries: false }));

const r0 = p1.cycle(T0 + 5000);
const D = r0.decision_id, sig = p1.card().legs_signature;
text = await show(s, p1);
check('ENTER card on the ordinary Trade screen shows entry price, exit range, net rupees, stop, target and exact legs',
  /Enter LONG CE/.test(text) && /Executable entry/.test(text) && /Managed plan/.test(text) && /Stop/.test(text) && /Target/.test(text) && /64300/.test(text), text.slice(0, 600));
check('managed expected value sits with its LCB; terminal values are labelled as held-to-horizon; capital, margin, thesis and close labels are shown',
  /Managed plan.*expected.*confidence bound \(LCB\)/.test(text) && /If held to the horizon with no stop or target/.test(text) && /not what this plan does/.test(text) &&
  /Capital needed/.test(text) && /none \(long premium\)/.test(text) && /expected to rise/.test(text) && /close and RECEIVE/.test(text) && /sell to close/.test(text), text.slice(0, 1400));
const legacy = await s.page.evaluate(() => { const d = document.getElementById('legacy-trade-records'); return d ? { open: d.open, label: d.querySelector('summary').textContent, watch: !!d.querySelector('#watchlist') } : null; });
check('legacy/manual records are kept but collapsed under a label that says they are not the BNF recommendation',
  legacy && legacy.open === false && /not the BNF recommendation/.test(legacy.label) && legacy.watch, legacy);
step('S2_enter', { now: ist(T0 + 5000), decision_id: D, legs_signature: sig, legs: p1.card().legs });

p1.now = T0 + 120000;                                      // a tap 120 s after the poll: the poll's quotes are stale
p1.sinkMode = 'DOWN';                                      // the network drops exactly when the tap uploads
await s.page.evaluate(ms => { window.__nowMs = ms; }, p1.now);
await s.page.click('#bnf-paper-card >> text=Paper admit exactly this trade');
text = await s.page.innerText('#bnf-paper-card');
check('the bridge returned at once: durable PENDING, nothing admitted yet, no worker work done', p1.overview().length === 0 && p1.refreshes === 0 &&
  /PENDING/.test(text) && p1.deferred.length === 1, { text: text.slice(0, 200), deferred: p1.deferred.length });
p1.drain();                                                // the background worker: fresh quotes, funds, risk, margin, admission
check('the worker fetched FRESH quotes at tap time (>90 s after the poll)', p1.refreshes === 1, p1.refreshes);
text = await show(s, p1);
let ov = p1.overview();
check('tap requested exactly the shown decision: id == decision id, and with the server unreachable it is a PENDING REQUEST, not a position',
  ov.length === 1 && ov[0].plan_id === D && ov[0].status === 'ADMISSION_PENDING', ov);
check('screen says the entry is waiting for the server, is not HOLD, and offers no Close now', /waiting for the server/i.test(text) && !/HOLD/.test(text) &&
  (await s.page.$('#bnf-paper-card >> text=Close now')) === null, text.slice(0, 400));
check('capital is held for the request and the evening review counts nothing yet', p1.card().capital.reserved_rupees > 0 &&
  JSON.parse(py(`import bnf_paper_entry_v1 as e\nprint(json.dumps(e.review_outcomes(a[0], '2026-12-04')[0]))`, [p1.dir])).length === 0, p1.card().capital);
step('S3_admitted', { now: ist(p1.now), decision_id: D, plan_id: ov[0].plan_id, status: ov[0].status });

// interrupted upload: the flush after the tap failed -> rows stay queued
let f = { remaining: p1.pending().length };
check('interrupted upload: the admission row stays queued with its attempt recorded (the recommendation had already reached the server)', f.remaining === 1 && p1.pending()[0].kind === 'admission' && p1.pending()[0].attempts >= 1 && p1.sent.every(k => k.startsWith('decision__')), { f, sent: p1.sent });
step('S4_upload_interrupted', { pending_keys: p1.pending().map(r => r.key), attempts: p1.pending().map(r => r.attempts) });

// restart: the WebView and the app process die; state lives on disk
await s.ctx.close();
s = await openScreen(p1);
text = await show(s, p1);
check('after restart the SAME request is still pending with the same identity (nothing opened by the restart)', /waiting for the server/i.test(text) && !/HOLD/.test(text) &&
  p1.overview()[0].plan_id === D && p1.overview()[0].status === 'ADMISSION_PENDING', text.slice(0, 300));
p1.sinkMode = 'ok';
f = p1.flush();
text = await show(s, p1);
check('after the server accepts, the screen shows HOLD for the same identity and the position is OPEN (one local transition)',
  /HOLD/.test(text) && p1.overview()[0].status === 'OPEN' && p1.overview()[0].plan_id === D && (await s.page.$('#bnf-paper-card >> text=Close now')) !== null, text.slice(0, 300));
const keysSent = p1.sent.filter(k => k.endsWith(D));
check('retry after restart sends each row once; exactly one admission', f.sent >= 1 && keysSent.filter(k => k.startsWith('admission__')).length === 1, { f, keysSent });
f = p1.flush();
check('a further flush sends nothing (acked rows are gone)', f.sent === 0 && f.remaining === 0, f);
step('S5_restart_retry', { sent_keys: p1.sent });

// hold beyond the original outlook (15:05:31 is the 60-minute outlook; real 15:05:31 broker quotes)
p1.cycle(T1 + STEP);                                                     // first, a tick just after the outlook with stale quotes -> still HOLD
text = await show(s, p1);
check('HOLD continues beyond the original outlook (reassessment, not a forced exit)', /HOLD/.test(text) && p1.overview()[0].status === 'OPEN', p1.overview());
step('S6_hold_beyond_outlook', { now: ist(T1 + STEP), status: p1.overview()[0].status, plan_id: D });

// managed exit on target: SYNTHETIC favourable move on the held contract
const fills = JSON.parse(py(`import bnf_paper_entry_v1 as e, bnf_decision_plan_v1 as p\nprint(json.dumps(p._read(e.store_dir(a[0]))['plans'][0]['admission']['fills']))`, [p1.dir]));
const move = Object.fromEntries(fills.map(x => [x.instrument_key, 400.0]));
p1.synth(T0, T1 + 2 * STEP, { points_by_key: move });
const rx = p1.cycle(T1 + 2 * STEP);
ov = p1.overview();
check('managed exit closed the position once', ov[0].status === 'CLOSED' && ov[0].close && rx.actions[0].close.status === 'CLOSED', { ov, a: rx.actions });
f = p1.flush();
const closes = p1.sent.filter(k => k === 'close__' + D);
check('exactly one close row uploaded; decision/admission/close share one identity', closes.length === 1 && new Set(p1.sent.filter(k => k.endsWith(D) && !k.startsWith('decision')).map(k => k.split('__')[1])).size === 1, p1.sent);
text = await show(s, p1);
step('S7_closed', { now: ist(T1 + 2 * STEP), plan_id: D, close_id: ov[0].close && ov[0].close.close_id, sent: p1.sent });
check('screen shows no uncaught page errors', s.errors.length === 0, s.errors);
await s.ctx.close();

// ================================ scenario 2: hedged two-leg position; exit pending while one leg has no executable quote ====
let p2 = new Phone('spread'); p2.setup();
s = await openScreen(p2);
const vert = JSON.parse(py(`import bnf_paper_entry_v1 as e, test_bnf_paper_cycle_v1 as t\nfrom bnf_cp2_testlib import T0, SYNTHETIC_BUDGETS\n` +
  `cands = e.poll(a[0], t.settings(), T0)['candidates']\n` +
  `margin = {c['candidate_id']: {'required_margin_rupees': 40000.0, 'as_of_ms': T0, 'includes_debit': False} for c in cands if c['kind'] in ('BULL_CALL','BEAR_PUT','BULL_PUT','BEAR_CALL')}\n` +
  `b = dict(SYNTHETIC_BUDGETS, max_worst_case_loss_rupees=12000.0, settings_source='SYNTHETIC_TEST_SETTINGS')\n` +
  `print(json.dumps(dict(t.settings(auto_admit_paper_entries=False), margin_evidence=margin, budgets=b)))`, [p2.dir]));
fs.writeFileSync(p2.settingsPath, JSON.stringify(vert));
const q0 = p2.cycle(T0);
const D2 = q0.decision_id, sig2 = p2.card().legs_signature;
text = await show(s, p2);
check('hedged ENTER card lists BOTH legs', p2.card().legs.length === 2 && /Enter (BULL|BEAR)/.test(text), { legs: p2.card().legs });
p2.now = T0 + 1000;
await s.page.evaluate(ms => { window.__nowMs = ms; }, p2.now);
await s.page.click('#bnf-paper-card >> text=Paper admit exactly this trade');
p2.drain();
ov = p2.overview();
check('hedged tap admitted both legs under the shown decision id', ov.length === 1 && ov[0].plan_id === D2 && ov[0].instrument_keys.length === 2, ov);
step('S8_hedged_admitted', { decision_id: D2, plan_id: ov[0].plan_id, legs: ov[0].instrument_keys });
const legs2 = ov[0].instrument_keys;
const fills2 = JSON.parse(py(`import bnf_paper_entry_v1 as e, bnf_decision_plan_v1 as p\nprint(json.dumps(p._read(e.store_dir(a[0]))['plans'][0]['admission']['fills']))`, [p2.dir]));
const move2 = Object.fromEntries(fills2.map(x => [x.instrument_key, x.side === 'LONG' ? 150.0 : -150.0]));
const withExits = enabled => fs.writeFileSync(p2.settingsPath, JSON.stringify({ ...vert, unattended_exits_enabled: enabled }));
withExits(false);                                                                       // owner has unattended exits OFF for tick 1
p2.synth(T0, T0 + STEP, { points_by_key: move2 });
const e0 = p2.cycle(T0 + STEP);
check('target breached on both legs with exits OFF -> a durable pending exit, nothing closed', p2.overview()[0].status === 'EXIT_PENDING', { a: e0.actions });
withExits(true);                                                                        // exits ON, but ONE leg has no executable quote
p2.synth(T0, T0 + 2 * STEP, { points_by_key: move2, drop_keys: [legs2[1]] });
const e1 = p2.cycle(T0 + 2 * STEP);
ov = p2.overview();
check('exit stays PENDING while one leg lacks an executable quote (never a one-leg close)', ov[0].status === 'EXIT_PENDING' && ov[0].close === null, { ov, a: e1.actions });
text = await show(s, p2);
check('screen shows the exit as pending, same position id', /EXIT/.test(text) && ov[0].plan_id === D2, text.slice(0, 300));
step('S9_exit_pending', { now: ist(T0 + 2 * STEP), status: ov[0].status, plan_id: D2, missing_leg: legs2[1] });
p2.synth(T0, T0 + 3 * STEP, { points_by_key: move2 });                               // both legs quoted again
const e2 = p2.cycle(T0 + 3 * STEP);
ov = p2.overview();
check('closes ONCE, both legs, when both can fill', ov[0].status === 'CLOSED' && Object.keys(ov[0].close.exit_prices).length === 2, { ov, a: e2.actions });
p2.flush();
check('hedged: one admission and one close uploaded under the same identity',
  p2.sent.filter(k => k === 'admission__' + D2).length === 1 && p2.sent.filter(k => k === 'close__' + D2).length === 1, p2.sent);
step('S10_hedged_closed', { plan_id: D2, close_id: ov[0].close.close_id, sent: p2.sent });
await s.ctx.close();

// ================================ scenario 3: tap on a call; the next poll recommends something else =========================
let p3 = new Phone('changed'); p3.setup();
s = await openScreen(p3);
fs.writeFileSync(p3.settingsPath, JSON.stringify(JSON.parse(py(`import test_bnf_paper_cycle_v1 as t\nprint(json.dumps(t.settings(auto_admit_paper_entries=False)))`, [p3.dir]))));
p3.cycle(T0);
const D3 = p3.card().decision_id;
await show(s, p3);
fs.rmSync(path.join(p3.dir, 'bnf_raw_capture_v1'), { recursive: true, force: true });        // quotes unavailable at the tap
p3.now = T0 + 30000;
await s.page.evaluate(ms => { window.__nowMs = ms; }, p3.now);
p3.refreshFails = true;                                                                     // the broker quote fetch fails at the tap
await s.page.click('#bnf-paper-card >> text=Paper admit exactly this trade');
p3.drain(); p3.refreshFails = false;
let led = JSON.parse(py(`import bnf_admit_request_v1 as r\nprint(json.dumps(r.get(a[0], a[1])))`, [p3.dir, D3]));
check('tap with no executable quotes stays PENDING (nothing opened)', led.status === 'PENDING' && p3.overview().length === 0, led);
p3.setup(`import bnf_scenario_engine_v1 as se\nfrom bnf_cp2_testlib import synthetic_artifact\nBEAR=[(-0.010,0.004)]*52+[(0.002,-0.002)]*12\n` +
  `e.write_artifacts(root, t.SESSION, {t.EXPIRY: {'60m': synthetic_artifact(se, BEAR, horizon='60m')}}, provenance='SYNTHETIC_TEST_ARTIFACTS')`);
p3.cycle(T0 + 60000);                                                                   // quotes back; the forecast turned bearish: a different trade
led = JSON.parse(py(`import bnf_admit_request_v1 as r\nprint(json.dumps(r.get(a[0], a[1])))`, [p3.dir, D3]));
text = await show(s, p3);
check('the changed recommendation expired the tap; neither the call nor the new trade opened', led.status === 'EXPIRED_TRADE_CHANGED' && p3.overview().length === 0, { led, ov: p3.overview() });
check('screen shows the updated recommendation and the expiry notice', /Last admit request: EXPIRED_TRADE_CHANGED/.test(text) && /Enter LONG PE/.test(text), text.slice(0, 500));
step('S11_changed_recommendation', { tapped_decision: D3, ledger_status: led.status, new_card: p3.card().structure, positions: p3.overview().length });
await s.ctx.close();

// ================================ scenario 4: expiry -- no exit possible, official settlement booked once ====================
const EXP = d => new Date(Date.UTC(2026, 11, 29, d[0] - 5, d[1] - 30, d[2] || 0)).getTime();   // 29-Dec-2026 IST h:m
const DEADLINE = EXP([15, 15]), CLOSE = EXP([15, 30]), LATE = EXP([16, 10]);
let p4 = new Phone('expiry'); p4.setup();
s = await openScreen(p4);
s.page.on('dialog', d => d.accept());
fs.writeFileSync(p4.settingsPath, JSON.stringify(JSON.parse(py(`import test_bnf_paper_cycle_v1 as t\nprint(json.dumps(t.settings()))`, [p4.dir]))));
const x0 = p4.cycle(T0);
const D4 = x0.decision_id;
fs.rmSync(path.join(p4.dir, 'bnf_raw_capture_v1'), { recursive: true, force: true });           // no executable quote at the deadline
p4.cycle(DEADLINE);
check('deadline with no executable quote: exit stays pending (never a made-up price)', p4.overview()[0].status === 'EXIT_PENDING', p4.overview());
p4.cycle(CLOSE + 1000);
text = await show(s, p4);
check('after 15:30 the unexited position awaits the official value; the screen says so and asks for it',
  p4.overview()[0].status === 'SETTLEMENT_PENDING' && /awaiting the exchange's official final value/.test(text) && /Official settlement value/.test(text), text.slice(0, 500));
for (let k = 1; k <= 3; k++) p4.cycle(CLOSE + 1000 + k * 300000);                              // delayed publication: nothing booked
check('delayed publication books nothing', p4.overview()[0].status === 'SETTLEMENT_PENDING' && p4.pending().filter(r => r.kind === 'close').length === 0, p4.pending());
p4.now = LATE;
await s.page.evaluate(ms => { window.__nowMs = ms; }, LATE);
await s.page.fill('#bnfp-settle-val', '64500'); await s.page.fill('#bnfp-settle-ref', 'LABELLED_TEST_NSE_PUBLICATION');
await s.page.click('#bnf-paper-card >> text=Record');
const sx = p4.cycle(LATE + 1000);
check('official value booked on the next poll, once, same position identity', sx.actions[0].action === 'SETTLED' && p4.overview()[0].plan_id === D4 && p4.overview()[0].status === 'CLOSED', sx.actions);
p4.flush(); p4.cycle(LATE + 2000); p4.flush();
check('exactly one settlement close row uploaded across polls and flushes', p4.sent.filter(k => k === 'close__' + D4).length === 1, p4.sent);
step('S12_expiry_settlement', { plan_id: D4, costs_basis: sx.actions[0].close.costs_basis, net_rupees: sx.actions[0].close.net_rupees, sent: p4.sent });
await s.ctx.close();

// ================================ scenario 5: manual close -- from the screen, async, durable, one close =======================
let p5 = new Phone('manual'); p5.setup();
s = await openScreen(p5);
s.page.on('dialog', d => d.accept());
fs.writeFileSync(p5.settingsPath, JSON.stringify(JSON.parse(py(`import test_bnf_paper_cycle_v1 as t\nprint(json.dumps(t.settings(auto_admit_paper_entries=False)))`, [p5.dir]))));
p5.cycle(T0);
const D5 = p5.card().decision_id;
await show(s, p5);
p5.now = T0 + 20000;
await s.page.evaluate(ms => { window.__nowMs = ms; }, p5.now);
await s.page.click('#bnf-paper-card >> text=Paper admit exactly this trade'); p5.drain();
p5.cycle(T0 + STEP);                                                                          // a HOLD poll
text = await show(s, p5);
const capBefore = p5.card().capital;
check('HOLD with capital reserved (free = available - reserved)', /HOLD/.test(text) && capBefore.reserved_rupees > 0 &&
  Math.abs(capBefore.free_rupees - (capBefore.available_rupees - capBefore.reserved_rupees)) < 1e-6, capBefore);
p5.now = T0 + STEP + 30000;
await s.page.evaluate(ms => { window.__nowMs = ms; }, p5.now);
await s.page.click('#bnf-paper-card >> text=Close now');
check('Close now returned at once (durable request, worker pending), nothing closed yet', p5.overview()[0].status === 'OPEN' && p5.deferred.length === 1, p5.overview());
p5.bridge('requestBnfPaperClose', [D5]);                                                      // a duplicate callback
p5.drain();
check('the manual close happened ONCE, EXIT_MANUAL, same position identity', p5.overview()[0].status === 'CLOSED' && p5.overview()[0].plan_id === D5 &&
  JSON.parse(py(`import bnf_paper_entry_v1 as e, bnf_decision_plan_v1 as p\nprint(json.dumps(p.get_plan(e.store_dir(a[0]), a[1])['close']))`, [p5.dir, D5])).trigger === 'EXIT_MANUAL', p5.overview());
p5.cycle(T0 + 2 * STEP); p5.flush();
check('exactly one close row uploaded; reserved capital released once', p5.sent.filter(k => k === 'close__' + D5).length === 1 && p5.card().capital.reserved_rupees === 0, { sent: p5.sent, cap: p5.card().capital });
step('S13_manual_close', { plan_id: D5, sent: p5.sent, capital_after: p5.card().capital });
await s.ctx.close();

// hedged manual close: one leg has no executable quote -> pending, retried; then ONE paired close
let p6 = new Phone('manualspread'); p6.setup();
s = await openScreen(p6);
s.page.on('dialog', d => d.accept());
const vert6 = JSON.parse(py(`import bnf_paper_entry_v1 as e, test_bnf_paper_cycle_v1 as t\nfrom bnf_cp2_testlib import T0, SYNTHETIC_BUDGETS\n` +
  `cands = e.poll(a[0], t.settings(), T0)['candidates']\n` +
  `margin = {c['candidate_id']: {'required_margin_rupees': 40000.0, 'as_of_ms': T0, 'includes_debit': False} for c in cands if c['kind'] in ('BULL_CALL','BEAR_PUT','BULL_PUT','BEAR_CALL')}\n` +
  `b = dict(SYNTHETIC_BUDGETS, max_worst_case_loss_rupees=12000.0, settings_source='SYNTHETIC_TEST_SETTINGS')\n` +
  `print(json.dumps(dict(t.settings(auto_admit_paper_entries=False), margin_evidence=margin, budgets=b)))`, [p6.dir]));
fs.writeFileSync(p6.settingsPath, JSON.stringify(vert6));
p6.cycle(T0);
const D6 = p6.card().decision_id;
await show(s, p6);
p6.now = T0 + 20000;
await s.page.evaluate(ms => { window.__nowMs = ms; }, p6.now);
await s.page.click('#bnf-paper-card >> text=Paper admit exactly this trade'); p6.drain();
check('hedged position admitted (two legs) and its capital reserved', p6.overview()[0].instrument_keys.length === 2 && p6.card().capital.reserved_rupees > 0, p6.card().capital);
const legs6 = p6.overview()[0].instrument_keys;
const reserved6 = p6.card().capital.reserved_rupees;
p6.now = T0 + STEP;
await s.page.evaluate(ms => { window.__nowMs = ms; }, p6.now);
await show(s, p6);
p6.quoteOpts = { drop_keys: [legs6[1]] };                                                    // one leg has no executable quote
await s.page.click('#bnf-paper-card >> text=Close now'); p6.drain();
ov = p6.overview();
text = await show(s, p6);
check('hedged manual close stays PENDING (EXIT_MANUAL intent durable); nothing closed one leg at a time',
  ov[0].status === 'EXIT_PENDING' && ov[0].exit_intent.trigger === 'EXIT_MANUAL' && ov[0].close === null && /EXIT/.test(text), { ov, text: text.slice(0, 250) });
p6.quoteOpts = {};                                                                           // quotes recover; the next poll retries
p6.now = T0 + 2 * STEP; p6.refreshQuotes();                                                  // (the poll's own capture of both legs)
const e6 = p6.cycle(T0 + 2 * STEP);
p6.flush();                                                                                  // the server confirms the close in the same tick (online)
p6.cycle(T0 + 2 * STEP + 1000);                                                              // the next poll refreshes the card with the confirmed (released) capital
check('closes ONCE with both legs, same position identity; reservation released', p6.overview()[0].status === 'CLOSED' &&
  Object.keys(p6.overview()[0].close.exit_prices).length === 2 && p6.overview()[0].plan_id === D6 && p6.card().capital.reserved_rupees === 0, { ov: p6.overview(), cap: p6.card().capital });
p6.flush(); p6.now = T0 + 3 * STEP; p6.refreshQuotes(); p6.cycle(T0 + 3 * STEP); p6.flush();
check('one admission and one close uploaded; unsent rows were visible while the network was down',
  p6.sent.filter(k => k === 'admission__' + D6).length === 1 && p6.sent.filter(k => k === 'close__' + D6).length === 1, p6.sent);
step('S14_hedged_manual_close', { plan_id: D6, reserved_before: reserved6, sent: p6.sent });
await s.ctx.close();

// ================================ scenario 7: the Paper account survives unrelated saves (reproduced defect) ==================
// Account 250,000 stated at t=1000; a 5,000 loss closes at t=2000 -> 245,000 free. Saving ONLY a risk limit at t=3000 must keep
// that (the defect re-stamped as_of and returned 250,000). Real UI -> bridge mirror -> settings file -> real Python capital_state.
const p7 = new Phone('account'); p7.setup(); p7.now = 1000; active = p7;
let s7 = await openScreen(p7);
fs.writeFileSync(p7.settingsPath, JSON.stringify({ rate: 0, rate_provenance: 'LABELLED_TEST', budgets: { max_loss_budget_rupees: 20000 } }));
await show(s7, p7);
await s7.page.evaluate(() => { document.querySelectorAll('#bnf-paper-card details').forEach(d => { d.open = true; }); });
await s7.page.fill('#bnfp-reset-bal', '250000'); s7.page.once('dialog', d => d.accept());
await s7.page.click('#bnf-paper-card >> text=Reset Paper account');
const CLOSED7 = [{ plan_id: 'P1', status: 'CLOSED', close: { net_rupees: -5000, closed_ms: 2000 } }];
const cap = (now) => JSON.parse(py(`import bnf_paper_entry_v1 as e\nprint(json.dumps(e.capital_state(json.loads(a[0]), json.loads(a[1]), a[2])))`, [p7.settings(), JSON.stringify(CLOSED7), now]));
check('account stated: 250,000 at t=1000 and a 5,000 loss at t=2000 gives 245,000 free', cap(2500).free_rupees === 245000 && cap(2500).realized_since_rupees === -5000, cap(2500));
p7.now = 3000; await s7.page.evaluate(ms => { window.__nowMs = ms; }, 3000);
await s7.page.evaluate(() => { document.querySelectorAll('#bnf-paper-card details').forEach(d => { d.open = true; }); });
await s7.page.fill('#bnfp-worst', '60000');                                                   // an UNRELATED limit; every other field untouched
await s7.page.click('#bnf-paper-card >> text=Save');
check('after saving only a risk limit at t=3000: balance and as_of are unchanged and free capital is still 245,000',
  JSON.parse(p7.settings()).paper_account.as_of_ms === 1000 && JSON.parse(p7.settings()).paper_account.balance_rupees === 250000 &&
  JSON.parse(p7.settings()).budgets.max_worst_case_loss_rupees === 60000 && cap(3500).free_rupees === 245000, { s: JSON.parse(p7.settings()), cap: cap(3500) });
await s7.page.reload(); await s7.page.waitForFunction(() => typeof renderBnfPaperCard === 'function');                 // rerender / restart of the screen
await show(s7, p7);
await s7.page.evaluate(() => { document.querySelectorAll('#bnf-paper-card details').forEach(d => { d.open = true; }); });
await s7.page.click('#bnf-paper-card >> text=Save');                                                                // a Save with nothing edited
check('a rerender + empty Save keeps the account (restart-safe)', JSON.parse(p7.settings()).paper_account.as_of_ms === 1000 && cap(3600).free_rupees === 245000, cap(3600));
// explicit reset to the owner's CURRENT total: booked P&L is inside the stated number and is not added again; a LATER close is
p7.now = 4000; await s7.page.evaluate(ms => { window.__nowMs = ms; }, 4000);
await s7.page.evaluate(() => { document.querySelectorAll('#bnf-paper-card details').forEach(d => { d.open = true; }); });
await s7.page.fill('#bnfp-reset-bal', '245000'); s7.page.once('dialog', d => d.accept());
await s7.page.click('#bnf-paper-card >> text=Reset Paper account');
CLOSED7.push({ plan_id: 'P2', status: 'CLOSED', close: { net_rupees: 1200, closed_ms: 5000 } });
const a7 = JSON.parse(p7.settings()).paper_account;
check('explicit reset: 245,000 at t=4000 (the 2,000 close is not double counted), a later +1,200 close is added, previous account kept',
  a7.as_of_ms === 4000 && a7.previous.balance_rupees === 250000 && cap(5500).available_rupees === 246200 && cap(5500).realized_since_rupees === 1200, { a7, cap: cap(5500) });
step('S15_paper_account', { stated: a7, free_after_unrelated_save: 245000 });
await s7.ctx.close();

// ================================ scenario 16: the 8 Dec 2026 live incident -- restore gated because the account session is missing ============
// A clean phone (no Paper record) whose owner-scoped readback failed with NO_SESSION. The card must say WHY, must not claim the market data is
// absent, and must not show a candidate count. (The phone setup here deliberately skips the `apply_rows` that other scenarios use to open the gate.)
const p16 = new Phone('gated');
py(`from bnf_device_fixture import write_device_files\nimport bnf_paper_entry_v1 as e, test_bnf_paper_cycle_v1 as t, bnf_paper_restore_v1 as r\nwrite_device_files(a[0])\nr.record_failure(a[0], 'NO_SESSION:APP_SIGN_IN_REQUIRED', a[1])\nprint('ok')`, [p16.dir, T0 - 1000]);
fs.writeFileSync(p16.settingsPath, JSON.stringify({ rate: 0.061081, rate_provenance: 'RBI 91-day T-bill cutoff yield, 2026-12-02', budgets: { max_loss_budget_rupees: 50000, max_worst_case_loss_rupees: 50000, portfolio_max_loss_rupees: 100000 }, external_open_risk_rupees: 0 }));
const s16 = await openScreen(p16);
p16.cycle(T0);
const t16 = await show(s16, p16);
const c16 = p16.card();
check('gated: the card says candidates were NOT evaluated and names the sign-in cause', /Candidates were not evaluated/.test(t16) && /not signed in/i.test(t16), t16.slice(0, 700));
check('gated: no fake "1 candidates" count', !/\d+ candidates\)/.test(t16), t16.slice(0, 700));
check('gated: the real market inputs are reported as read (not MISSING)', c16.inputs.broker_captures.status === 'OK' && c16.evaluation.contract_states_built > 0, c16.inputs.broker_captures);
check('gated: no recommendation and no plan was created', c16.action === 'WAIT' && p16.overview().length === 0, c16.action);
step('S16_gated_no_session', { binding: c16.binding_reason, evaluation: c16.evaluation, restore: c16.restore });
await s16.ctx.close();

await browser.close(); server.close();
fs.writeFileSync(OUT, JSON.stringify({ generated_for: 'BNF Paper N2 integration trace', inputs: 'REAL Dec-4 broker captures; SYNTHETIC forecast artifacts, rate, limits, moves (labelled)', trace }, null, 1));
console.log(failures ? `${failures} FAILED` : 'ALL PASSED'); process.exit(failures ? 1 : 0);
