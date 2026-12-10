/* CLOUD_RECOVERY_BEGIN: bootstrap before any trading/boot callbacks. */
(function cloudRecoveryBootstrap() {
    'use strict';
    const native = typeof window !== 'undefined' && window.AndroidBridge;
    if (!native || typeof native.cloudReadWeb !== 'function') return;
    const storage = window.localStorage;
    const proto = Object.getPrototypeOf(storage);
    const original = {set: proto.setItem, remove: proto.removeItem, clear: proto.clear};
    const secret = /(^|[_-])(token|auth_token|access_token|refresh_token|password|secret|api_key|apikey|sandbox_token|authorization|cookie|bearer)([_-]|$)/i;
    const portable = key => !secret.test(key) && !key.startsWith('sb-') && !key.startsWith('g1_') && !key.startsWith('cloud_');
    try {
        const restored = JSON.parse(native.cloudReadWeb() || 'null');
        // Native cache has already been hydrated from the verified account checkpoint.
        // A missing snapshot on first upgrade leaves all existing phone state intact.
        if (restored !== null) {
            Object.keys(storage).filter(portable).forEach(k => { if (!(k in restored)) original.remove.call(storage, k); });
            Object.entries(restored).forEach(([k,v]) => { if (portable(k) && typeof v === 'string') original.set.call(storage,k,v); });
        }
    } catch (_) { window.mrCloudCaptureError = true; }
    function flush() {
        try {
            const values = {};
            for (let i=0; i<storage.length; i++) { const k=storage.key(i); if (portable(k)) values[k]=storage.getItem(k); }
            window.mrCloudCaptureError = native.cloudSaveWeb(JSON.stringify(values)) !== true;
        } catch (_) { window.mrCloudCaptureError = true; }
    }
    proto.setItem = function(k,v) { original.set.call(this,k,v); if (this===storage) flush(); };
    proto.removeItem = function(k) { original.remove.call(this,k); if (this===storage) flush(); };
    proto.clear = function() { original.clear.call(this); if (this===storage) flush(); };
    window.mrCloudFlush = flush;
    flush();
    function showStatus() {
        let badge = document.getElementById('mr-cloud-state');
        if (!badge) {
            badge = document.createElement('div'); badge.id='mr-cloud-state'; badge.setAttribute('role','status');
            badge.style.cssText='padding:8px 12px;font-size:12px;border-bottom:1px solid #68538a;background:var(--bg-card,#24202e);color:var(--text-primary,#ddd)';
            document.body.prepend(badge);
        }
        try {
            const s = JSON.parse(native.cloudStatus());
            badge.textContent = window.mrCloudCaptureError ? 'Cloud: screen data capture failed — keep your phone export' :
                s.state==='VERIFIED_CHECKPOINT' ? 'Cloud checkpoint verified · '+s.verified_at : 'Cloud: '+s.state+' · pending data stays on this phone';
        } catch (_) { badge.textContent='Cloud status unavailable — backup not confirmed'; }
    }
    window.addEventListener('load',()=>{ flush(); native.cloudRequestSync(); showStatus(); setInterval(showStatus,15000); },{once:true});
    document.addEventListener('visibilitychange',flush);
})();
/* CLOUD_RECOVERY_END */
// Active product scope. Legacy position/history readers remain intact for close-only migration.
function bnfNewEntryAllowed(value) {
    return String(value?.index ?? value?.index_key ?? value ?? '').toUpperCase() === 'BNF';
}
function bnfAnalysisView(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    const out = { ...raw };
    for (const k of Object.keys(out)) if (k.toLowerCase().startsWith('nf') || k === 'candle_nf') delete out[k];
    for (const k of ['by_index', 'candidates_by_index', 'managed_policy', 'single_leg_by_index']) {
        if (raw[k] && typeof raw[k] === 'object') out[k] = raw[k].BNF == null ? {} : { BNF: raw[k].BNF };
    }
    for (const k of ['watchlist', 'generated_candidates', 'ranked_candidates_full'])
        if (Array.isArray(raw[k])) out[k] = raw[k].filter(bnfNewEntryAllowed);
    out.index_selector = 'BNF';
    return out;
}

/* ═══════════════════════════════════════════════════════════════
   Market Radar v2.0 — Premium-First Trading Engine

   Philosophy: Premium direction is the ONLY thing that matters.
   Three forces on every trade: Intrinsic (Δspot), Theta (Δtime), IV (Δvol)
   Score by force alignment, not market direction.

   Single continuous loop. σ-based adaptive noise filtering.
   ═══════════════════════════════════════════════════════════════ */

// ═══ CONSTANTS ═══
const C = {
    CAPITAL: 250000,
    MAX_RISK_PCT: 10,
    NF_LOT: 65,
    BNF_LOT: 30,
    NF_MARGIN_EST: 97000,
    BNF_MARGIN_EST: 28000,

    // b91: Broker margin estimates per lot for short options (SPAN approximate)
    // Based on Upstox screenshot: BNF IB W:1000 = ₹1,50,738 margin
    BNF_SHORT_MARGIN: 75000,   // ~₹75K per BNF ATM short option lot
    NF_SHORT_MARGIN: 50000,    // ~₹50K per NF ATM short option lot

    // Width options for candidate generation
    NF_WIDTHS: [100, 150, 200, 250, 300, 400],
    BNF_WIDTHS: [200, 300, 400, 500, 600, 800, 1000],

    NF_MARGIN_THRESHOLD: 0.7,

    // Polling intervals
    POLL_INTERVAL_MS: 5 * 60 * 1000,
    ROUTINE_NOTIFY_MS: 60 * 60 * 1000,

    // σ thresholds
    SIGMA_ENTRY_THRESHOLD: 1.5,
    SIGMA_EXIT_THRESHOLD: 1.0,
    SIGMA_IMPORTANT_THRESHOLD: 2.0,

    // Time gates
    NOISE_WINDOW: 15,
    SWEET_SPOT_START: 135,
    SWEET_SPOT_END: 315,
    LAST_ENTRY_CUTOFF: 345,

    FORCE_LABELS: { 1: '✅', 0: '⚠️', '-1': '❌' },

    // IV regime thresholds
    IV_LOW: 15,
    IV_NORMAL_LOW: 16,
    IV_NORMAL_HIGH: 19,
    IV_HIGH: 20,
    IV_VERY_HIGH: 24,

    // Filters
    MIN_PROB: 0.50,          // allow 50%+ through, ranking by EV picks sweet spot
    MIN_CREDIT_RATIO: 0.10,  // credit/width must be ≥10%

    // Strike selection — from calibration v1 (25 trades) + backtest v2 (8372 trades, 552 days)
    // Calibration: ATM sells (<0.2σ) lose on reversals. OTM sells (>0.5σ) win.
    // Backtest Table 5: 0.5-0.8σ = 66-84% win. CLIFF at 0.8σ → drops to 52%.
    // IB exempt — ATM correct for IB (profits from vol crush, not direction).
    MIN_SIGMA_OTM: 0.5,          // credit sells must be ≥0.5σ from ATM
    MAX_SIGMA_OTM: 0.8,          // credit sells should be ≤0.8σ — beyond this, credit too thin
    MIN_WIDTH_BNF: 400,           // BNF minimum width (narrow = stop loss hunting)
    MIN_WIDTH_NF: 150,            // NF minimum width

    // Realistic slippage — from Upstox cross-verification (Apr 2 2026)
    // Paper P&L overstates by 40-60% on 4-leg trades due to sequential execution
    SLIPPAGE: {
        NF_2LEG: 1.0,    // ₹1.0 per unit per leg — NF has tighter spreads
        NF_4LEG: 2.0,    // ₹2.0 per unit per leg — more time to leg in
        BNF_2LEG: 2.0,   // ₹2.0 per unit per leg — BNF wider spreads
        BNF_4LEG: 4.0    // ₹4.0 per unit per leg — maximum slippage
    },

    // Transaction costs (effective Apr 1, 2026 — Budget 2026 STT hike)
    STT_OPTIONS: 0.0015,     // 0.15% on options sell side
    STT_FUTURES: 0.0005,     // 0.05% on futures sell side
    BROKERAGE_PER_ORDER: 20, // ₹20 flat per order (Zerodha)
    EXCHANGE_PER_LEG: 15,    // ~₹15 exchange charges per leg
    GST_RATE: 0.18,          // 18% GST on brokerage + exchange
    SLIPPAGE_PER_UNIT: 1.5,  // ₹1.5 per unit per leg (conservative bid-ask spread estimate)
    MIN_PROFIT_COST_PCT: 8,  // block trades where cost > 8% of max profit (raised from 5% — 5% was blocking valid trades)

    // Strategy categories
    CREDIT_TYPES: ['BEAR_CALL', 'BULL_PUT', 'IRON_CONDOR', 'IRON_BUTTERFLY'],
    DEBIT_TYPES: ['BEAR_PUT', 'BULL_CALL', 'DOUBLE_DEBIT'],
    NEUTRAL_TYPES: ['IRON_CONDOR', 'IRON_BUTTERFLY', 'DOUBLE_DEBIT'],
    DIRECTIONAL_BULL: ['BULL_CALL', 'BULL_PUT'],
    DIRECTIONAL_BEAR: ['BEAR_CALL', 'BEAR_PUT'],

    // Global direction thresholds (CALIBRATION PENDING — refine after 20+ observations)
    DOW_THRESHOLD: 0.5,     // % change to count as signal (derived: Dow -1.5% → NF -500pts, halved)
    CRUDE_THRESHOLD: 1.5,   // % change to count as signal (crude avg daily range ~1-2%)
    GIFT_THRESHOLD: 0.3     // % change to count as GIFT signal (direct NF correlation, ~75pts)
};

// A normal poll is five minutes. After two missed refresh opportunities plus
// a two-minute completion allowance, an old Brain payload becomes display-only
// and cannot authorize either Real or Paper candidate entry.
const BRAIN_RESULT_STALE_MS = (2 * C.POLL_INTERVAL_MS) + (2 * 60 * 1000);

const DEFAULT_TRADE_MODE = 'intraday';
const LS_TRADE_MODE = 'mr2_trade_mode';
const LS_TRADE_MODE_EXPLICIT = 'mr2_trade_mode_explicit';
const PAPER_CLOSE_QUOTE_IN_FLIGHT = new Map();

// ═══ CALIBRATION DATA — paper trades (25) + backtest (8372 trades, 552 days, Apr 2026) ═══
const CALIBRATION = {
    // Win rates per strategy type — paper trades + [backtest range across 3 dampening presets]
    win_rates: {
        IRON_BUTTERFLY: { wins: 6, total: 6, rate: 1.00, avg_pnl: 10787, verdict: '🔥',
                          bt_range: '34-48%', bt_note: 'dampening-sensitive, intraday only' },
        IRON_CONDOR:    { wins: 4, total: 4, rate: 1.00, avg_pnl: 3500,  verdict: '✅',
                          bt_range: '38-49%', bt_note: 'dampening-sensitive, intraday only' },
        BEAR_CALL:      { wins: 7, total: 9, rate: 0.78, avg_pnl: 1683,  verdict: '⚠️',
                          bt_range: '45-77%', bt_note: 'OTM 0.5-0.8σ sweet spot' },
        BULL_PUT:       { wins: 0, total: 6, rate: 0.00, avg_pnl: -1414, verdict: '❌',
                          bt_range: '46-74%', bt_note: '0/6 was ATM narrow, OTM works' },
        BEAR_PUT:       { wins: 0, total: 0, rate: null, avg_pnl: null,  verdict: '?',
                          bt_range: '54-68%', bt_note: 'ROBUST — swing 54% after DOWN' },
        BULL_CALL:      { wins: 0, total: 0, rate: null, avg_pnl: null,  verdict: '?',
                          bt_range: '64-72%', bt_note: 'MOST ROBUST — swing 60% after UP' }
    },
    // Directional vs non-directional
    directional:     { wins: 7,  total: 15, rate: 0.47, avg_pnl: 356 },
    non_directional: { wins: 10, total: 10, rate: 1.00, avg_pnl: 7872 },
    // Bias outcomes
    bias_rates: {
        'STRONG BEAR': { wins: 7, total: 7, rate: 1.00 },
        'MILD BULL':   { wins: 8, total: 10, rate: 0.80 },
        'MILD BEAR':   { wins: 2, total: 4, rate: 0.50 },
        'STRONG BULL': { wins: 0, total: 4, rate: 0.00 }
    },
    // Cost impact
    avg_cost_pct: 21.4,  // costs eat 21.4% of paper P&L
    // Meta
    last_updated: '2026-04-02',
    total_trades: 25,
    note: 'Update after every 10 new closed trades via radar_analysis.py'
};

// Native brain note: strategy analysis lives in Marketapp/Chaquopy brain.py.
// MarketVivi must remain display-only.

// ═══ APP STATE ═══
const STATE = {
    // Morning baseline (locked on user input)
    baseline: null,     // { timestamp, nfSpot, bnfSpot, vix, nfAtmIv, bnfAtmIv, pcr, maxPain, futuresPremBnf }
    morningInput: null, // { fiiCash, fiiShortPct, closeChar, upstoxBias }

    // Live data (updated every poll)
    live: null,         // same shape as baseline + candidates

    // Chains (from initial fetch)
    bnfChain: null,
    nfChain: null,
    bnfExpiry: null,
    nfExpiry: null,

    // Candidates supplied by native brain.
    candidates: [],
    watchlist: [],      // top candidates being tracked

    // Open trades (multiple positions supported)
    openTrades: [],

    // Premium history (from Supabase, for IV percentile)
    premiumHistory: [],

    // Direction intelligence
    bnfBreadth: null,
    nf50Breadth: null,
    contrarianPCR: [],      // legacy — kept for compatibility
    pcrContext: null,       // Phase 8.1: dynamic institutional PCR read
    fiiTrend: null,
    trajectory: null,
    controlIndex: null,
    gapInfo: null,
    nfGapInfo: null,
    marketPhase: null,
    yesterdayHistory: [],
    morningBias: null,      // Morning plan bias (persisted to localStorage)
    biasDrift: 0,           // live.biasNet - morningBias.net
    driftOverridden: false, // true when ±2 drift auto-switched to live bias
    // Afternoon positioning STATE retired in 2.6.66

    // Loop control
    pollTimer: null,
    routineTimer: null,
    isWatching: false,
    lastPollTime: null,
    pollCount: 0,

    // Notification tracking
    lastRoutineNotify: 0,
    lastForceState: {},  // candidateId → alignment string, to detect changes

    // σ tracking for noise filter (per-poll confirmations)
    sigmaTracking: {
        spotDirection: [],    // last N polls: +1 / -1 / 0
        vixDirection: [],
        confirmed: false
    },

    // Audio context (initialized on first user tap)
    audioCtx: null,

    // Global direction (morning reference + 3:15 PM live → auto-computed direction)
    globalDirection: { dowClose: null, crudeSettle: null, dowNow: null, crudeNow: null, giftNow: null },

    // Evening close reference (stored at 6 AM, compared with morning inputs for overnight delta)
    eveningClose: null,  // { dow, crude, gift, date }
    overnightDelta: null, // { signals, summary } — computed on morning scan

    // Phase 11: Poll history — every 5-min snapshot for intraday pattern matching
    pollHistory: [],  // [{t, nf, bnf, vix, pcr, nfPcr, callWall, callWallOI, putWall, putWallOI, maxPain, futPrem, breadth}]
    _chartIndex: 'BNF',  // chart toggle: NF or BNF
    rangeDetected: false,  // b68: true when last 3 polls show ±0.3σ range
    rangeSigma: 0,         // b68: actual range in σ (for display)

    // Trade mode: 'intraday' (default, 0-1 DTE, ATM OK) or 'swing' (3-7 DTE, OTM near wall)
    tradeMode: DEFAULT_TRADE_MODE,
    settingsConfig: null,

    // Native Kotlin/Chaquopy brain state.
    brainReady: false,        // true after native brain result is available
    brainInsights: { verdict: null, market: [], positions: {}, candidates: {}, timing: [], risk: [] },
    effectiveBias: null,
    brainLastRun: 0,          // timestamp of last brain run
    brainError: null,         // last error (for debug)
    brainRefreshPending: false,
    brainRefreshReason: '',
    morningExpandedAfterLock: false,
    mlModelStatus: null,
    mlModelStatusAt: 0,
    mlStatusRefreshAt: 0,
    mlDecisions: null,
    mlDecisionsAt: 0,
    evaluatorJob: null,
    evaluatorProposals: [],
    evaluatorBusy: false,
    evaluatorError: '',
    evaluatorPollTimer: null,
    approvedBranchProposals: [],
    approvedBranchProposalsAt: 0,
    mlTeacherResearchReport: null,
    mlTeacherResearchReportAt: 0,
    _mlEvaluationStatusKey: '',

    // Active tab
    activeTab: 'market'
};

try {
    const savedChartIndex = localStorage.getItem('mr2_chart_index');
    STATE._chartIndex = 'BNF';
} catch (e) {}

function switchChartIndex(nextIndex) {
    const idx = 'BNF';
    STATE._chartIndex = idx;
    try { localStorage.setItem('mr2_chart_index', idx); } catch (e) {}
    renderMarket();
}


// ═══════════════════════════════════════════════════════════════
// SOUND ENGINE — Corporate-subtle Web Audio notifications
// ═══════════════════════════════════════════════════════════════

/* F.2 helpers — bridge to Kotlin/brain.py single source of truth */

// `bd` is the latest brain_result snapshot. Refreshed inside renderAll() and
// any other function that needs fresh data. Defined at module-top so all
// downstream code can read bd.effective_bias, bd.candidates, etc. without
// having to call getBrainData() repeatedly per render.
let bd = {};
let CURRENT_RENDER_SNAPSHOT = null;

// F.2.7 — Safe parser for NativeBridge JSON returns. Handles the literal
// "null" string from Kotlin prefs defaults and JSON null payloads.
function safeParseNB(rawValue, fallback) {
    try {
        if (rawValue === null || rawValue === undefined || rawValue === '' || rawValue === 'null') return fallback;
        if (Array.isArray(rawValue)) return rawValue;
        if (typeof rawValue === 'object') return rawValue;
        const parsed = JSON.parse(rawValue);
        return (parsed === null || parsed === undefined) ? fallback : parsed;
    } catch (e) {
        return fallback;
    }
}

function nativeBridge() {
    if (typeof NativeBridge !== 'undefined') return NativeBridge;
    return window.NativeBridge || window.AndroidBridge || null;
}

function readNativeJson(methodName, fallback, ...args) {
    try {
        const bridge = nativeBridge();
        if (!bridge || typeof bridge[methodName] !== 'function') return fallback;
        return safeParseNB(bridge[methodName](...args), fallback);
    } catch (e) {
        return fallback;
    }
}

function readNativeValue(methodName, fallback = '', ...args) {
    try {
        const bridge = nativeBridge();
        if (!bridge || typeof bridge[methodName] !== 'function') return fallback;
        const value = bridge[methodName](...args);
        return value == null ? fallback : value;
    } catch (e) {
        return fallback;
    }
}

function normalizeLatestPoll(poll) {
    const l = poll && typeof poll === 'object' ? { ...poll } : {};
    if (l.bnfSpot == null && l.bnf != null) l.bnfSpot = l.bnf;
    if (l.nfSpot == null && l.nf != null) l.nfSpot = l.nf;
    return l;
}

function renderSnapshot(snapshot) {
    return snapshot || CURRENT_RENDER_SNAPSHOT || null;
}

function latestPollData(snapshot = null) {
    const snap = renderSnapshot(snapshot);
    if (snap && snap.latestPoll) return normalizeLatestPoll(snap.latestPoll);
    return normalizeLatestPoll(readNativeJson('getLatestPoll', {}));
}

/**
 * Post-b549 render-path states (native OpenTradesBootstrap / PremiumHistoryCache). Both are pure so a test can render them.
 * Premium history is a debug count: UNKNOWN or an older APK without the state read is "unknown", never 0; 0 is shown only when
 * the server answered with an empty list (state FRESH, count 0).
 */
function premiumHistoryDaysLabel(state) {
    if (!state || typeof state !== 'object' || state.state === 'UNKNOWN' || typeof state.count !== 'number' || !Number.isFinite(state.count)) return 'unknown';
    return state.state === 'STALE' ? `${state.count} (stale)` : String(state.count);
}
/** What an EMPTY open-positions list means: authoritative (local state, cloud answered empty, or an older APK) vs still unknown. */
function openPositionsEmptyHtml(state) {
    const st = state && typeof state === 'object' ? state.state : null;
    if (st === 'PENDING') return '<div class="empty-state">Open positions: unknown — checking the cloud (nothing stored on this device yet)</div>';
    if (st === 'FAILED') return '<div class="empty-state">Open positions: unknown — the cloud check failed; nothing is stored on this device</div>';
    return '<div class="empty-state">No open positions</div>';
}

function pullRenderSnapshot() {
    const serviceStatus = readNativeJson('getServiceStatus', {});
    const pollHistoryRaw = readNativeJson('getPollHistory', []);
    const pollHistory = Array.isArray(pollHistoryRaw) ? pollHistoryRaw : [];
    const latestPoll = latestPollData({ latestPoll: readNativeJson('getLatestPoll', {}) });
    const baseline = readNativeJson('getBaseline', {});
    const positionMarkStates = readNativeJson('getPositionMarkStates', {});
    adoptPositionTickTracking(serviceStatus);
    if (positionMarkStates && typeof positionMarkStates === 'object') {
        for (const id of Object.keys(positionMarkStates)) {
            const m = positionMarkStates[id];
            if (m && typeof m === 'object' && typeof m.tracking_complete === 'boolean') {
                adoptPositionTickTracking(m);
                break;
            }
        }
    }
    const snapshot = {
        serviceStatus,
        pollHistory,
        latestPoll,
        baseline,
        brainResult: readNativeJson('getBrainResult', {}),
        openTrades: reconcilePaperPositionMarks(
            readNativeJson('getOpenTrades', []),
            positionMarkStates
        ),
        bnfChain: readNativeJson('getBnfChain', {}),
        nfChain: {}, // retired; no active NF bridge read
        executionInfraStatus: readNativeJson('getExecutionInfraStatus', {}),
        orderProxyUrl: readNativeValue('getOrderProxyUrl', ''),
        notificationTransportMode: readNativeValue('getNotificationTransportMode', ''),
        stage2aGuardMode: readNativeValue('getStage2AGuardMode', ''),
        bnfBreadth: readNativeJson('getBnfBreadth', {}),
        nf50Breadth: {}, // retired
        // Post-b549: no network wait in the render path. The premium history is only a debug-card count, so the render reads its
        // cached STATE (never the rows, never a Supabase select on the bridge thread); open trades come local-first with a state
        // that says whether an empty list is authoritative.
        premiumHistoryState: readNativeJson('getPremiumHistoryState', null),
        openTradesState: readNativeJson('getOpenTradesState', null),
        crashReport: readNativeJson('getLastCrashReport', {})
    };
    if (!Array.isArray(snapshot.openTrades)) snapshot.openTrades = [];
    return snapshot;
}

/**
 * The Kotlin position tick service owns strict executable bid/ask marks. The
 * Brain remains the source of contextual insight, but a temporary chain gap
 * must not erase a previously verified Paper MTM from the rendered UI.
 *
 * LIVE_FULL is current display data. STALE_LAST_VALID is deliberately
 * display-only: callers retain the value for analysis, while close/execution
 * remains blocked until a fresh exit quote is available.
 */
function reconcilePaperPositionMarks(trades, markStates) {
    if (!Array.isArray(trades) || !markStates || typeof markStates !== 'object') return Array.isArray(trades) ? trades : [];
    return trades.map(trade => {
        if (!trade?.paper) return trade; // Real behaviour is intentionally unchanged.
        const mark = markStates[String(trade.id)] || null;
        if (!mark || typeof mark !== 'object') return trade;
        const state = String(mark.display_state || '').toUpperCase();
        const pnl = asFiniteNumber(mark.last_valid_current_pnl);
        // B3/A1: newer APKs publish mark trust for Paper rows. Absent => legacy.
        const trustState = mark.mark_trust_state ? String(mark.mark_trust_state).toUpperCase() : null;
        const trustFields = trustState ? {
            position_mark_trust_state: trustState,
            position_mark_trust_cause: mark.mark_trust_cause || null,
            position_mark_quote_validity: mark.quote_validity_state || null,
        } : {};
        if (pnl === null || (state !== 'LIVE_FULL' && state !== 'STALE_LAST_VALID')) {
            // Never-validated or untrusted-only: keep P&L untouched, surface the label.
            return trustState === 'UNTRUSTED' ? { ...trade, ...trustFields, positionDataDegraded: true } : trade;
        }
        const stale = state === 'STALE_LAST_VALID';
        const trackingComplete = typeof mark.tracking_complete === 'boolean'
            ? mark.tracking_complete
            : true;
        const overflowActive = mark.overflow_active === true;
        return {
            ...trade,
            current_pnl: pnl,
            // P1 requires a complete executable book. Preserve a distinct stale
            // value instead of mislabelling it as a fresh Brain valuation.
            valuation_quality: stale ? 'stale' : 'full',
            position_mark_state: state,
            position_mark_timestamp: mark.last_valid_tick_ts || null,
            position_mark_source: mark.source || 'P1_REST_60S',
            position_mark_actionable: false,
            ...trustFields,
            positionDataDegraded: stale || trustState === 'UNTRUSTED' || trade.positionDataDegraded === true,
            // R8: history-capture completeness from position-mark broadcast / store.
            tracking_complete: trackingComplete,
            overflow_active: overflowActive,
            overflow_rejected_count: Number.isFinite(Number(mark.overflow_rejected_count))
                ? Number(mark.overflow_rejected_count)
                : (trade.overflow_rejected_count ?? 0),
        };
    });
}

/** True when Paper position tick history capture is incomplete (overflow rejects). */
function isPaperHistoryCaptureIncomplete(tradeOrStatus = null) {
    if (tradeOrStatus && typeof tradeOrStatus === 'object') {
        if (tradeOrStatus.tracking_complete === false) return true;
        if (tradeOrStatus.overflow_active === true) return true;
        if (tradeOrStatus.positionTickTrackingComplete === false) return true;
        if (tradeOrStatus.positionTickOverflowActive === true) return true;
    }
    if (STATE.positionTickTrackingComplete === false) return true;
    if (STATE.positionTickOverflowActive === true) return true;
    return false;
}

function adoptPositionTickTracking(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.tracking_complete === 'boolean') {
        STATE.positionTickTrackingComplete = payload.tracking_complete;
    } else if (typeof payload.positionTickTrackingComplete === 'boolean') {
        STATE.positionTickTrackingComplete = payload.positionTickTrackingComplete;
    }
    if (typeof payload.overflow_active === 'boolean') {
        STATE.positionTickOverflowActive = payload.overflow_active;
    } else if (typeof payload.positionTickOverflowActive === 'boolean') {
        STATE.positionTickOverflowActive = payload.positionTickOverflowActive;
    }
    const rejected = payload.overflow_rejected_count ?? payload.positionTickOverflowRejectedCount;
    if (rejected != null && Number.isFinite(Number(rejected))) {
        STATE.positionTickOverflowRejectedCount = Number(rejected);
    }
}

function paperHistoryCaptureBannerHtml(serviceStatus = null) {
    if (!isPaperHistoryCaptureIncomplete(serviceStatus) && !isPaperHistoryCaptureIncomplete()) return '';
    const rejected = Number(
        STATE.positionTickOverflowRejectedCount
        ?? serviceStatus?.overflow_rejected_count
        ?? serviceStatus?.positionTickOverflowRejectedCount
        ?? 0
    );
    const rejectedNote = rejected > 0 ? ` · rejected ticks: <b>${rejected}</b>` : '';
    return `<div style="font-size:10px;padding:4px 8px;margin:6px 0 0;color:var(--warn);border:1px solid var(--warn);border-radius:4px;background:rgba(180,120,0,0.08)">
        ⚠️ History capture incomplete — Paper position tick queue overflow refused new ticks (tracking_complete=false). Prior queued ticks preserved; some recent ticks were not stored.${rejectedNote}
    </div>`;
}

function formatPositionMarkTime(timestamp) {
    if (!timestamp) return '--';
    const time = new Date(timestamp);
    if (Number.isNaN(time.getTime())) return '--';
    return time.toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false
    });
}

function brainResultTimestampMs(brain = bd) {
    const timestamp = Number(brain?.brain_result_completed_at_ms);
    return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
}

function brainFreshnessStatus(brain = bd, nowMs = Date.now()) {
    // b507 R1 (F1): current-decision authority first requires the acknowledged input identity.
    const authority = b507ResultAuthority(brain, b507NativeState());
    if (!authority.current) {
        return { fresh: false, completedAtMs: brainResultTimestampMs(brain), ageMs: null, reason: authority.reason, historical: true };
    }
    // b507 R1 (F4): age is the OLDER of analysis completion and market-data collection, so a refresh over a
    // cached snapshot cannot make old quotes look newly collected.
    const collectedAtMs = Number(brain?.input_identity?.market_collected_at_ms);
    if (brain?.input_identity && (!Number.isFinite(collectedAtMs) || collectedAtMs <= 0 || collectedAtMs > nowMs + 60_000)) {
        return { fresh: false, completedAtMs: brainResultTimestampMs(brain), ageMs: null,
            reason: 'Market collection timestamp unavailable or invalid', historical: true };
    }
    const completedAtMs = collectedAtMs > 0 ? Math.min(brainResultTimestampMs(brain) || collectedAtMs, collectedAtMs) : brainResultTimestampMs(brain);
    if (!completedAtMs) {
        return {
            fresh: false,
            completedAtMs: 0,
            ageMs: null,
            reason: 'Brain result timestamp unavailable',
        };
    }
    if (completedAtMs > nowMs + 60_000) {
        return {
            fresh: false,
            completedAtMs,
            ageMs: null,
            reason: 'Brain result timestamp is in the future',
        };
    }
    const ageMs = Math.max(0, nowMs - completedAtMs);
    const ageMinutes = Math.max(1, Math.round(ageMs / 60_000));
    return {
        fresh: ageMs <= BRAIN_RESULT_STALE_MS,
        completedAtMs,
        ageMs,
        reason: ageMs <= BRAIN_RESULT_STALE_MS
            ? ''
            : `Brain result is stale (${ageMinutes}m old)`,
    };
}

/**
 * P1 mark validated ≠ Brain verdict available.
 * Never use missing current_premium alone as Brain-readiness proxy.
 * "Brain verdict available" only when a real Brain verdict exists and is not
 * DATA_UNAVAILABLE.
 */
function paperBrainVerdictStatus(trade) {
    const freshness = brainFreshnessStatus();
    if (!freshness.fresh) {
        return {
            available: false,
            label: 'stale',
            reason: freshness.reason,
        };
    }
    const tradeId = trade?.id;
    const data = (typeof bd !== 'undefined' && bd?.positions)
        ? (bd.positions[tradeId] || bd.positions[String(tradeId)] || null)
        : null;
    const verdict = data?.verdict || null;
    if (!verdict || typeof verdict !== 'object' || !verdict.action) {
        return {
            available: false,
            label: 'unavailable',
            reason: 'Brain verdict not yet attached',
        };
    }
    const urgency = String(verdict.urgency || '');
    const reasonText = String(verdict.reason || '');
    if (
        urgency === 'DATA_UNAVAILABLE' ||
        reasonText.includes('DATA_UNAVAILABLE') ||
        reasonText.toLowerCase().includes('live position mark is unavailable')
    ) {
        return {
            available: false,
            label: 'unavailable',
            reason: reasonText || 'DATA_UNAVAILABLE',
            action: verdict.action || null,
            urgency,
        };
    }
    return {
        available: true,
        label: 'available',
        reason: reasonText,
        action: verdict.action,
        urgency,
    };
}

function formatPaperValuationBrainStatusLine(trade) {
    const brain = paperBrainVerdictStatus(trade);
    const brainPart = brain.available
        ? `Brain verdict: available (${brain.action}${brain.urgency ? ' · ' + brain.urgency : ''})`
        : `Brain verdict: unavailable${brain.reason ? ' — ' + String(brain.reason).slice(0, 120) : ''}`;
    return `✅ Valuation: <b>P1 VALIDATED</b> · ${brainPart} · Manual Paper close: fresh quote required`;
}

function validDateOrBlank(value) {
    if (!value || typeof value !== 'string') return '';
    return value >= API.todayIST() ? value : '';
}

function maybeAutoRefreshMlStatus(serviceStatus = {}) {
    const evaluationDone = serviceStatus?.evaluationDoneForTarget === true || serviceStatus?.evaluationDoneToday === true;
    const evaluationRunning = serviceStatus?.evaluationRunning === true;
    const statusKey = [
        serviceStatus?.evaluationTargetDate || '',
        serviceStatus?.evaluationDoneDate || '',
        evaluationDone ? 'done' : (evaluationRunning ? 'running' : 'idle'),
        serviceStatus?.evaluationPhase || '',
        Number.isFinite(serviceStatus?.evaluationProgressCurrent) ? serviceStatus.evaluationProgressCurrent : 0,
        Number.isFinite(serviceStatus?.evaluationProgressTotal) ? serviceStatus.evaluationProgressTotal : 0,
        Number.isFinite(serviceStatus?.lastEvaluationOutcomeCount) ? serviceStatus.lastEvaluationOutcomeCount : 0,
        Number.isFinite(serviceStatus?.lastEvaluationProducedCount) ? serviceStatus.lastEvaluationProducedCount : 0,
        serviceStatus?.lastEvaluationMessage || ''
    ].join('|');

    if (STATE._mlEvaluationStatusKey === statusKey) return false;
    STATE._mlEvaluationStatusKey = statusKey;

    if (!evaluationDone && !evaluationRunning) return false;

    getMLModelStatusCached(true);
    if (evaluationDone) {
        getMLEvaluationOutcomesCached(true);
        getMLEvaluationLaneSummaryCached(true);
        getMLTeacherResearchReportCached(true);
        getMLBrainSnapshotsCached(true);
    }
    STATE.mlStatusRefreshAt = Date.now();
    return true;
}

function reportNativeCrash(payload) {
    try {
        if (!window.NativeBridge?.reportJsCrash) return false;
        return window.NativeBridge.reportJsCrash(JSON.stringify(payload || {})) === true;
    } catch (e) {
        console.warn('[crash-report] native bridge failed:', e.message);
        return false;
    }
}

if (!window.__MARKET_RADAR_CRASH_HOOKS__) {
    window.__MARKET_RADAR_CRASH_HOOKS__ = true;
    window.addEventListener('error', (event) => {
        reportNativeCrash({
            type: 'JS_WINDOW_ERROR',
            message: event?.message || 'Unknown JS error',
            source: event?.filename || '',
            line: Number.isFinite(event?.lineno) ? event.lineno : -1,
            column: Number.isFinite(event?.colno) ? event.colno : -1,
            stack: event?.error?.stack || ''
        });
    });
    window.addEventListener('unhandledrejection', (event) => {
        const reason = event?.reason;
        reportNativeCrash({
            type: 'JS_UNHANDLED_REJECTION',
            message: typeof reason === 'string' ? reason : (reason?.message || 'Unhandled promise rejection'),
            stack: reason?.stack || ''
        });
    });
}

function isTodayRecord(record) {
    return !!record && record.date === API.todayIST();
}

function getTodayNativeBaseline(snapshot = null) {
    if (!nativeBridge() && !snapshot) return null;
    const snap = renderSnapshot(snapshot);
    const baseline = snap?.baseline || readNativeJson('getBaseline', {});
    return isTodayRecord(baseline) ? baseline : null;
}

function getTodayLocalBaseline() {
    try {
        const baseline = safeParseNB(localStorage.getItem('mr2_morning_baseline'), null);
        return isTodayRecord(baseline) ? baseline : null;
    } catch (e) {
        return null;
    }
}

// ═══ B507 OVERNIGHT INPUT AUTHORITY (2.6.76 / b507) ═══
// One acknowledged native identity for the morning snapshot + evening reference (NativeBridge.getOvernightInputState).
// Header, morning summary, lock state and the overnight card all read this; restored form values never create a lock.
const B507_REQUIRED_APK = '2.6.76 (b507)';
const B507_REASON_TEXT = {
    MORNING_NOT_LOCKED: 'morning data not locked for this session',
    NO_EVENING_REFERENCE: 'no evening reference saved for this session',
    MISSING_IDENTITY: 'saved inputs have no identity (re-enter them)',
    NO_INPUT_IDENTITY: 'no acknowledged inputs',
    UNKNOWN_SCHEMA: 'unrecognised input record',
    WRONG_SESSION: 'inputs belong to another session',
    MORNING_WRONG_SESSION: 'morning lock is from another session',
    REFERENCE_WRONG_SESSION: 'evening reference is for another session',
    REFERENCE_OUTSIDE_WINDOW: 'evening reference is stale',
    REFERENCE_SESSION_INCONSISTENT: 'evening reference session inconsistent',
    FUTURE_CAPTURE: 'input time is in the future',
    NON_TRADING_SESSION: 'not a trading session',
    CALENDAR_UNAVAILABLE: 'trading calendar unavailable',
    INVALID_VALUES: 'saved values invalid',
    REVISION_MISMATCH: 'saved values do not match their identity',
    MALFORMED_INPUT: 'saved inputs malformed',
    BRIDGE_UNAVAILABLE: `install APK ${B507_REQUIRED_APK}`,
    AUTHORITY_UNAVAILABLE: 'saved input authority could not be read; retrying',
};

function b507ReasonText(code) {
    return B507_REASON_TEXT[code] || String(code || 'unknown');
}

function b507FmtIstTime(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '--';
    const d = new Date(n + 330 * 60000);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} IST`;
}

// Once this page has seen b507 capability, a failed/lost bridge must never enable legacy authority.
let b507AuthoritySeen = false;
function b507UnavailableAuthority() {
    return { schema: 'overnight_inputs_v1', status: 'AUTHORITY_UNAVAILABLE', authority_read_status: 'UNAVAILABLE' };
}

/** null means genuinely unsupported; an unreadable supported capability has an explicit unavailable state. */
function b507ReadNativeInputState(bridge) {
    let getter;
    try { getter = bridge?.getOvernightInputState; }
    catch (_) { b507AuthoritySeen = true; return b507UnavailableAuthority(); }
    if (typeof getter !== 'function') {
        return b507AuthoritySeen ? b507UnavailableAuthority() : null;
    }
    b507AuthoritySeen = true;
    try {
        const s = JSON.parse(getter.call(bridge));
        if (!s || typeof s !== 'object' || Array.isArray(s) || s.schema !== 'overnight_inputs_v1'
            || typeof s.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s.session)
            || typeof s.input_revision !== 'string' || !s.input_revision
            || typeof s.status !== 'string' || !s.status) return b507UnavailableAuthority();
        return s;
    } catch (_) { return b507UnavailableAuthority(); }
}

/** Condition 4: a save counts only with an authoritative ack carrying the stored record + revision. */
function b507CheckedAck(response, kind) {
    if (!response || response.ok !== true) {
        return { ok: false, error: (response && response.error) || `${kind} was not saved` };
    }
    if (!response.revision || !response.record || response.kind !== kind) {
        return { ok: false, error: `${kind} save not confirmed by the app — install APK ${B507_REQUIRED_APK}` };
    }
    b507AuthoritySeen = true;
    return { ok: true, revision: response.revision, record: response.record, state: response.state || null };
}

/** The lock exists only when native holds a morning record for today's session. */
function b507MorningLockedToday(state, today) {
    const m = state && state.morning;
    return !!(m && typeof m === 'object' && m.session === today && m.revision);
}

/**
 * Condition 5/9: model for the overnight card. CURRENT only when the result was computed for the exact acknowledged
 * input revision; otherwise PENDING (named) or UNAVAILABLE (named). A result without b507 identity is HISTORICAL.
 */
function b507OvernightCardModel(result, state) {
    const r = result && typeof result === 'object' ? result : {};
    const od = r.overnightDelta && typeof r.overnightDelta === 'object' ? r.overnightDelta : null;
    const id = r.input_identity && typeof r.input_identity === 'object' ? r.input_identity : null;
    const base = {
        computedAt: id ? b507FmtIstTime(id.computed_at_ms) : '--',
        poll: id ? (id.mode === 'REFRESH' ? `refresh of poll ${id.poll_t || '--'}` : `poll ${id.poll_t || '--'}`) : '--',
        session: (state && state.session) || (id && id.session) || '--',
        pairRevision: (state && state.pair_revision) || '--',
        referenceAt: state && state.evening ? b507FmtIstTime(state.evening.captured_at_ms) : '--',
        morningAt: state && state.morning ? b507FmtIstTime(state.morning.captured_at_ms) : '--',
    };
    if (!state) return { ...base, kind: 'UNAVAILABLE', reason: 'BRIDGE_UNAVAILABLE', signals: [], summary: '' };
    if (state.status !== 'OK') return { ...base, kind: 'UNAVAILABLE', reason: state.status, signals: [], summary: '' };
    if (!id) return { ...base, kind: 'HISTORICAL', reason: 'RESULT_WITHOUT_IDENTITY', signals: od?.signals || [], summary: od?.summary || '' };
    if (id.session !== state.session || id.input_revision !== state.input_revision) {
        const waiting = state.refresh && state.refresh.state === 'WAITING_FOR_POLL';
        return { ...base, kind: 'PENDING', reason: waiting ? 'WAITING_FOR_POLL' : 'RECALCULATING', signals: [], summary: '' };
    }
    if (!od || od.status !== 'OK') {
        return { ...base, kind: 'UNAVAILABLE', reason: (od && od.reason) || 'NOT_COMPUTED', signals: [], summary: '' };
    }
    return { ...base, kind: 'CURRENT', reason: null, signals: Array.isArray(od.signals) ? od.signals : [], summary: od.summary || '' };
}

function b507Esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function b507FmtPct(p) {
    const n = Number(p);
    if (!Number.isFinite(n)) return '--';
    return `${n > 0 ? '+' : ''}${n}%`;
}

function b507RenderOvernightCard(model) {
    const prov = `<div class="b507-provenance" style="font-size:10px; color:var(--text-muted); margin-top:3px">` +
        `Session ${b507Esc(model.session)} · computed ${b507Esc(model.computedAt)} (${b507Esc(model.poll)}) · ` +
        `pair ${b507Esc(model.pairRevision)} · morning lock ${b507Esc(model.morningAt)} · evening ref ${b507Esc(model.referenceAt)}</div>`;
    if (model.kind === 'UNAVAILABLE' || model.kind === 'PENDING') {
        const head = model.kind === 'PENDING'
            ? (model.reason === 'WAITING_FOR_POLL' ? '⏳ Overnight comparison pending — waiting for the next poll'
                : '⏳ Overnight comparison pending — recalculating for the saved inputs')
            : `⚪ Overnight comparison unavailable — ${b507Esc(b507ReasonText(model.reason))}`;
        return `<div class="b507-overnight b507-${model.kind.toLowerCase()}" data-kind="${model.kind}" data-reason="${b507Esc(model.reason)}" ` +
            `style="padding:6px 10px; margin:4px 0; border-radius:8px; background:rgba(128,128,128,0.06); border-left:3px solid var(--text-muted)">` +
            `<div style="font-weight:600; font-size:12px">${head}</div>${prov}</div>`;
    }
    const tone = model.summary.includes('BEARISH') ? ['rgba(211,47,47,0.08)', 'var(--danger)']
        : model.summary.includes('BULLISH') ? ['rgba(56,142,60,0.08)', 'var(--green)'] : ['rgba(128,128,128,0.06)', 'var(--text-muted)'];
    const label = model.kind === 'HISTORICAL' ? '<span class="b507-historical-tag">HISTORICAL — not computed for the current inputs · </span>' : '';
    const sigs = model.signals.map((s) => {
        const color = s.dir === 'BEAR' ? 'var(--danger)' : s.dir === 'BULL' ? 'var(--green)' : 'var(--text-muted)';
        return `<span style="color:${color}">${b507Esc(s.name)}: ${b507Esc(s.from)}→${b507Esc(s.to ?? '?')} (${b507FmtPct(s.pct)})</span>`;
    }).join(' · ');
    return `<div class="b507-overnight b507-${model.kind.toLowerCase()}" data-kind="${model.kind}" style="padding:6px 10px; margin:4px 0; border-radius:8px; background:${tone[0]}; border-left:3px solid ${tone[1]}">` +
        `<div style="font-weight:600; font-size:12px; margin-bottom:3px">${label}${b507Esc(model.summary)}</div>` +
        `<div style="font-size:11px; color:var(--text-muted)">${sigs}</div>${prov}</div>`;
}

/** b507 R1 (F5): every locked-summary row comes from the acknowledged native snapshot (never form fields). */
const B507_SUMMARY_FIELDS = [
    ['FII Cash', 'fiiCash', 'in-fii-cash'], ['FII Short%', 'fiiShortPct', 'in-fii-short'], ['DII Cash', 'diiCash', 'in-dii-cash'],
    ['Idx Fut', 'fiiIdxFut', 'in-fii-idx-fut'], ['Stk Fut', 'fiiStkFut', 'in-fii-stk-fut'], ['Dow', 'dowClose', 'in-dow-close'],
    ['Crude', 'crudeSettle', 'in-crude-settle'], ['GIFT', 'giftSpot', 'in-gift-spot'], ['Upstox', 'upstoxBias', 'in-upstox-bias'],
];

function b507MorningSummaryRows(state) {
    const m = state && state.morning;
    if (!m || !m.snapshot || typeof m.snapshot !== 'object') return null;
    const snap = m.snapshot;
    const rows = B507_SUMMARY_FIELDS.map(([label, key]) => [label,
        snap[key] === null || snap[key] === undefined || snap[key] === '' ? (key === 'upstoxBias' ? 'Not entered' : '--') : String(snap[key])]);
    rows.push(['Locked', b507FmtIstTime(m.captured_at_ms)], ['Snapshot', String(m.snapshot_revision || '--')],
        ['Evening ref', state.evening ? `${state.evening.dow} / ${state.evening.crude} / ${state.evening.gift} (${b507FmtIstTime(state.evening.captured_at_ms)})` : 'not saved'],
        ['Overnight', state.status === 'OK' ? 'inputs OK' : b507ReasonText(state.status)]);
    return rows;
}

/** Form values that differ from the acknowledged snapshot are drafts (shown separately, never as locked). */
function b507DraftDifferences(state, readField) {
    const snap = state && state.morning && state.morning.snapshot;
    if (!snap) return [];
    const norm = (v) => { const t = String(v ?? '').trim(); const n = Number(t); return t !== '' && Number.isFinite(n) ? String(n) : t; };
    return B507_SUMMARY_FIELDS.filter(([, key, id]) => {
        const draft = readField(id);
        return draft !== null && draft !== undefined && String(draft).trim() !== '' && norm(draft) !== norm(snap[key]);
    }).map(([label, key, id]) => [label, String(readField(id)).trim()]);
}

/**
 * b507 R1 (F1): one identity check for every current-decision consumer (verdict, confidence, ranking/selection,
 * entry/notification authority, readiness). With a b507 bridge a result is current only for the acknowledged
 * session + input revision; otherwise it is historical (still viewable for research, never authoritative).
 */
function b507ResultAuthority(result, state) {
    if (!state) return result?.input_identity
        ? { current: false, reason: 'Saved input authority unavailable' }
        : { current: true, reason: '' };          // genuinely pre-b507 result/capability: legacy time-only rule
    if (state.authority_read_status === 'UNAVAILABLE') {
        return { current: false, reason: 'Saved input authority unavailable — retrying' };
    }
    const id = result && result.input_identity;
    if (!id) return { current: false, reason: 'Brain result has no input identity (historical)' };
    if (id.session !== state.session) return { current: false, reason: 'Brain result is from another session (historical)' };
    if (id.input_revision !== state.input_revision) {
        return { current: false, reason: 'Brain result was computed for earlier inputs — recalculating' };
    }
    return { current: true, reason: '' };
}

/** After an acknowledged save: the retained result is no longer current (until a matching result arrives). */
function b507InvalidateCurrentAuthority() {
    if (typeof STATE === 'undefined') return;
    const authority = b507ResultAuthority(typeof bd !== 'undefined' ? bd : null, b507NativeState());
    if (!authority.current) {
        STATE.brainReady = false;
        STATE.brainRefreshPending = true;
        STATE.brainRefreshReason = 'inputs_changed_recalculating';
        STATE.brainResultHistoricalReason = authority.reason;
    }
}

function b507NativeState() {
    return b507ReadNativeInputState(typeof NativeBridge !== 'undefined' ? NativeBridge : null);
}
// ═══ END B507 ═══

function hasLockedMorningForToday(snapshot = null) {
    // b507: with a b507 APK the lock is the native morning record for today; a restored local baseline or form
    // values cannot claim a lock.
    const st = b507ReadNativeInputState(typeof NativeBridge !== 'undefined' ? NativeBridge : null);
    if (st) return b507MorningLockedToday(st, API.todayIST());
    return !!getTodayNativeBaseline(snapshot) || !!getTodayLocalBaseline();
}

function todayNativeSessionActive(serviceStatus = null, latestPoll = null, pollHistory = null, baseline = null) {
    const snap = renderSnapshot();
    serviceStatus = serviceStatus || snap?.serviceStatus || readNativeJson('getServiceStatus', {});
    latestPoll = latestPoll || snap?.latestPoll || latestPollData(snap);
    pollHistory = pollHistory || snap?.pollHistory || readNativeJson('getPollHistory', []);
    baseline = baseline || snap?.baseline || null;
    const latestPollToday = latestPoll && latestPoll.date === API.todayIST();
    return !!(
        serviceStatus?.sessionActive ||
        serviceStatus?.polls > 0 ||
        latestPollToday ||
        (Array.isArray(pollHistory) && pollHistory.length > 0) ||
        getTodayNativeBaseline({ baseline })
    );
}

function reconcileNativeSessionUi(snapshot = null) {
    // 20 Nov: saved single-leg requests are restored on every native reconcile (bridge may have just become ready)
    try { if (typeof resumeSingleLegPending === 'function') resumeSingleLegPending('reconcile'); } catch (e) { /* recovery retried later */ }
    if (!nativeBridge()) return false;
    const snap = snapshot || renderSnapshot();
    const serviceStatus = snap?.serviceStatus || readNativeJson('getServiceStatus', {});
    const latestPoll = snap?.latestPoll || latestPollData(snap);
    const pollHistory = snap?.pollHistory || readNativeJson('getPollHistory', []);
    const baseline = getTodayNativeBaseline(snap);
    // Acknowledged native inputs remain locked across an APK update even while
    // Android is restarting the polling service. A fresh service state is not
    // required to restore the form; only the current-session input authority is.
    if (!hasLockedMorningForToday(snap)) return false;
    const watching = serviceStatus?.running === true
        && todayNativeSessionActive(serviceStatus, latestPoll, pollHistory, baseline);

    STATE.morningExpandedAfterLock = false;
    STATE.pollHistory = Array.isArray(pollHistory) ? pollHistory : STATE.pollHistory;
    const historyPollCount = Array.isArray(pollHistory) ? pollHistory.length : 0;
    const servicePollCount = Number(serviceStatus?.polls || 0);
    STATE.pollCount = Math.max(historyPollCount, servicePollCount, Number(STATE.pollCount || 0));
    collapseMorning({ force: true });
    const lockBtn = document.getElementById('btn-lock');
    if (lockBtn) {
        lockBtn.textContent = watching ? 'Watching...' : 'Locked';
        lockBtn.disabled = true;
    }
    document.querySelectorAll('.morning-input').forEach(el => { el.disabled = true; });
    const watchEl = document.getElementById('watch-status');
    if (watchEl) watchEl.textContent = watching
        ? `🟢 Watching · Poll #${STATE.pollCount}`
        : '🔒 Morning data locked · waiting for polling';
    updateLockScanUi();
    return true;
}

function nextAutoStartText(serviceStatus) {
    const ts = Number(serviceStatus?.autoStartAt || 0);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    try {
        return new Date(ts).toLocaleString('en-IN', {
            hour: 'numeric',
            minute: '2-digit',
            day: 'numeric',
            month: 'short'
        });
    } catch (e) {
        return '';
    }
}

function updateWatchStatusHint(serviceStatus = null) {
    const watchEl = document.getElementById('watch-status');
    if (!watchEl) return;
    const snap = renderSnapshot();
    serviceStatus = serviceStatus || snap?.serviceStatus || readNativeJson('getServiceStatus', {});
    const lockedToday = hasLockedMorningForToday(snap);
    const polls = Number.isFinite(serviceStatus?.polls) ? serviceStatus.polls : (STATE.pollCount || 0);
    const expectedByNow = Number.isFinite(serviceStatus?.expectedPollsByNow) ? serviceStatus.expectedPollsByNow : 0;
    const expectedFullDay = Number.isFinite(serviceStatus?.expectedPollsFullDay) ? serviceStatus.expectedPollsFullDay : 78;
    const missed = Number.isFinite(serviceStatus?.missedPollsToday) ? serviceStatus.missedPollsToday : Math.max(expectedByNow - polls, 0);
    const coverage = serviceStatus?.pollCoverageState || '';
    const coverageLabel = expectedByNow > 0 ? ` · polls ${polls}/${expectedByNow} slots` : '';
    if (!lockedToday) {
        if (!serviceStatus?.tokenReady) {
            watchEl.textContent = '🟠 Paste Upstox token to enable 9:15 auto polling';
            return;
        }
        if (serviceStatus?.marketReason === 'OPEN') {
            watchEl.textContent = serviceStatus?.running
                ? '🟢 Passive capture running · Lock & Scan to arm brain'
                : '🟢 Auto capture starting · Lock & Scan to arm brain';
            return;
        }
        const nextText = nextAutoStartText(serviceStatus);
        const suffix = nextText ? ` · Next ${nextText}` : '';
        watchEl.textContent = `🔒 Enter morning data and scan${suffix}`;
        return;
    }
    if (serviceStatus?.running) {
        const missLabel = missed > 0 ? ` · missed ${missed}` : '';
        watchEl.textContent = `🟢 Auto polling${coverageLabel}${missLabel}`;
        return;
    }
    if (!serviceStatus?.tokenReady) {
        watchEl.textContent = '🟠 Paste Upstox token to enable 9:15 auto polling';
        return;
    }
    const nextText = nextAutoStartText(serviceStatus);
    const suffix = nextText ? ` · Next ${nextText}` : '';
    switch (serviceStatus?.marketReason) {
        case 'WEEKEND':
            watchEl.textContent = `⏸ Weekend${suffix}`;
            break;
        case 'HOLIDAY':
            watchEl.textContent = `⏸ NSE holiday${suffix}`;
            break;
        case 'OPEN':
            if (polls > 0 || serviceStatus?.sessionActive) {
                watchEl.textContent = `🟠 Auto polling paused${coverageLabel}${missed > 0 ? ` · missed ${missed}` : ''}`;
            } else {
                watchEl.textContent = `🔄 Market open · recovering auto polling${expectedByNow > 0 ? ` · ${expectedByNow} slots elapsed` : ''}`;
            }
            break;
        case 'OUT_OF_HOURS':
            if (coverage === 'COMPLETE' && polls >= expectedFullDay) {
                watchEl.textContent = `✅ Session complete · polls ${polls}/${expectedFullDay} slots${suffix}`;
            } else if (expectedByNow > 0 && polls > 0) {
                watchEl.textContent = `⏸ Session partial · polls ${polls}/${expectedByNow} slots${missed > 0 ? ` · missed ${missed}` : ''}${suffix}`;
            } else {
                watchEl.textContent = `⏸ Waiting for 9:15 auto polling${suffix}`;
            }
            break;
        default:
            watchEl.textContent = `⏸ Auto polling idle${coverageLabel}${suffix}`;
            break;
    }
}

function isLiveRecommendationWindow(serviceStatus = null) {
    serviceStatus = serviceStatus || renderSnapshot()?.serviceStatus || readNativeJson('getServiceStatus', {});
    return serviceStatus?.marketReason === 'OPEN';
}

function maybeAutoStartNativeIngestion(reason = 'ui') {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.getServiceStatus !== 'function') return false;
    const serviceStatus = readNativeJson('getServiceStatus', {});
    const lockedToday = hasLockedMorningForToday();
    updateWatchStatusHint(serviceStatus);
    if (serviceStatus.running) {
        STATE.isWatching = true;
        startNativePollWatchdog();
        return true;
    }
    if (!serviceStatus.tokenReady || !serviceStatus.marketOpen) return false;
    console.log(`[auto-ingestion] starting native service from ${reason}${lockedToday ? '' : ' (passive pre-scan capture)'}`);
    startWatchLoop();
    try {
        if (typeof NativeBridge.requestImmediatePoll === 'function') {
            NativeBridge.requestImmediatePoll();
        }
    } catch (e) {
        console.warn(`[auto-ingestion] immediate poll request failed from ${reason}:`, e.message);
    }
    updateWatchStatusHint(readNativeJson('getServiceStatus', serviceStatus));
    return true;
}

function clearSessionDerivedState() {
    bd = {};
    STATE.brainReady = false;
    STATE.brainInsights = { verdict: null, market: [], positions: {}, candidates: {}, timing: [], risk: [] };
    STATE.brainLastRun = null;
    STATE.brainError = null;
    STATE._nativeBrainAlerts = [];
    STATE.candidates = [];
    STATE.watchlist = [];
    // positioningCandidates/Bias retired
    STATE.effectiveBias = null;
    STATE.pollHistory = [];
    STATE.pollCount = 0;
    STATE.live = null;
    STATE.rangeSigma = 0;
    STATE.lastScanTime = null;
    STATE.brainRefreshPending = false;
    STATE.brainRefreshReason = '';
}

function clearMorningStorage() {
    localStorage.removeItem('mr2_morning_inputs');
    localStorage.removeItem('mr2_morning');
    localStorage.removeItem('mr2_morning_baseline');
}

function localTradeModeExplicit() {
    return localStorage.getItem(LS_TRADE_MODE_EXPLICIT) === '1';
}

function setLocalTradeMode(mode, explicit = true) {
    STATE.tradeMode = mode === 'swing' ? 'swing' : DEFAULT_TRADE_MODE;
    localStorage.setItem(LS_TRADE_MODE, STATE.tradeMode);
    if (explicit) {
        localStorage.setItem(LS_TRADE_MODE_EXPLICIT, '1');
    } else {
        localStorage.removeItem(LS_TRADE_MODE_EXPLICIT);
    }
}

function persistSettingsPatch(patch) {
    const nextSettings = { ...(STATE.settingsConfig || {}), ...(patch || {}) };
    STATE.settingsConfig = nextSettings;
    if (typeof DB !== 'undefined' && DB.setConfig) {
        DB.setConfig('settings', nextSettings);
    }
}

function firstCandidateFor(index) {
    if (typeof NativeBridge !== 'undefined' && !getTodayNativeBaseline()) return {};
    return (bd.generated_candidates || []).find(c => c.index === index) || {};
}

function callNativeJson(methodName, ...args) {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge[methodName] !== 'function') {
        throw new Error(`NativeBridge.${methodName} unavailable. Install latest APK.`);
    }
    const response = safeParseNB(NativeBridge[methodName](...args), { ok: true });
    if (response.ok === false) throw new Error(response.error || `${methodName} failed`);
    return response;
}

function currentOpenTrades() {
    if (Array.isArray(STATE.openTrades) && STATE.openTrades.length) return STATE.openTrades;
    return readNativeJson('getOpenTrades', []);
}

function rememberRenderedOpenTrade(trade) {
    const id = String(trade?.id ?? '');
    if (!id) return;
    if (!STATE.renderedOpenTradesById || typeof STATE.renderedOpenTradesById !== 'object') {
        STATE.renderedOpenTradesById = {};
    }
    STATE.renderedOpenTradesById[id] = { ...trade };
}

function findOpenTradeById(tradeId) {
    const id = String(tradeId ?? '');
    if (!id) return null;
    const rendered = STATE.renderedOpenTradesById?.[id];
    const sources = [
        rendered ? [rendered] : [],
        Array.isArray(STATE.openTrades) ? STATE.openTrades : [],
        readNativeJson('getOpenTrades', [])
    ];
    for (const source of sources) {
        const match = source.find(t => String(t?.id ?? '') === id);
        if (match) return match;
    }
    return null;
}

function jsArg(value) {
    return JSON.stringify(String(value ?? ''));
}

/**
 * LEGACY whole-list publish. Used ONLY as the fallback of an explicit entry/close when the installed native build has no
 * ID-scoped open-trade commands (an older APK). It is never called from boot or resume: the PWA does not publish its copy of
 * the open list as an edit (Codex R3-lite).
 */
function syncToNative() {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.setOpenTrades !== 'function') return;
    try {
        const openTrades = Array.isArray(STATE.openTrades) ? STATE.openTrades : [];
        NativeBridge.setOpenTrades(JSON.stringify(openTrades));
    } catch (e) {
        console.warn('[syncToNative] failed:', e.message);
    }
}

// ═══ Open-trade command protocol (b550, Codex R3-lite) ═══
// Native owns the open list. The PWA sends ID-scoped commands: entry (openTradeUpsert), allowed rollback of a removal
// (openTradeRestore: not-recorded manual close, recovered acceptance) and intentional close (openTradeRemove). Every command is
// acknowledged {ok, outcome, id, detail}. Boot and resume ADOPT the native list (adoptNativeOpenTrades) and never write it back.
const OPEN_TRADE_FINAL_REFUSALS = new Set(['REFUSED_CLOSED', 'REFUSED_DURABLE_CLOSE', 'REJECTED_INVALID']);
const OPEN_TRADE_RETRY_LIMIT = 20;

function openTradeCommandsAvailable() {
    return typeof NativeBridge !== 'undefined' && !!NativeBridge
        && typeof NativeBridge.openTradeUpsert === 'function'
        && typeof NativeBridge.openTradeRestore === 'function'
        && typeof NativeBridge.openTradeRemove === 'function';
}

/** One command; never throws. Returns the native ack, or {ok:false, outcome:'COMMANDS_UNAVAILABLE', legacy:true}. */
function sendOpenTradeCommand(kind, arg) {
    if (!openTradeCommandsAvailable()) return { ok: false, outcome: 'COMMANDS_UNAVAILABLE', legacy: true };
    try {
        const raw = kind === 'remove' ? NativeBridge.openTradeRemove(String(arg ?? ''))
            : kind === 'restore' ? NativeBridge.openTradeRestore(JSON.stringify(arg))
            : NativeBridge.openTradeUpsert(JSON.stringify(arg));
        const ack = safeParseNB(raw, null);
        if (ack && typeof ack === 'object' && typeof ack.ok === 'boolean') return ack;
        return { ok: false, outcome: 'BAD_ACK' };
    } catch (e) {
        return { ok: false, outcome: 'BRIDGE_ERROR', detail: String(e?.message || e) };
    }
}

function pendingNativeOpenCommands() {
    if (!STATE.nativeOpenPending || typeof STATE.nativeOpenPending !== 'object') STATE.nativeOpenPending = {};
    return STATE.nativeOpenPending;
}

/**
 * Send a command and keep the outcome honest: an acknowledged command clears any pending retry; a final refusal (the id was
 * closed locally / invalid) is never retried; anything else (failed commit, busy, bridge error) stays pending, is retried on the
 * next poll/resume, and is shown once, so a close or entry that native did not persist is never silently treated as done.
 */
function publishOpenTradeCommand(kind, arg) {
    const id = String(kind === 'remove' ? (arg ?? '') : (arg?.id ?? ''));
    const ack = sendOpenTradeCommand(kind, arg);
    if (ack.legacy) {
        syncToNative();   // an older native build: the previous whole-list behaviour, for this explicit entry/close only
        return { ok: true, outcome: 'LEGACY_SYNC', legacy: true, id };
    }
    const pend = pendingNativeOpenCommands();
    if (ack.ok || OPEN_TRADE_FINAL_REFUSALS.has(ack.outcome)) {
        delete pend[id];
        if (!ack.ok) console.warn(`[openTrade] ${kind} ${id} refused by native: ${ack.outcome}`);
        return ack;
    }
    const prev = pend[id];
    pend[id] = { kind, id, trade: kind === 'remove' ? null : arg, attempts: (prev?.attempts || 0) + 1, outcome: ack.outcome };
    if (!prev || prev.kind !== kind) {
        try {
            addNotificationLog(kind === 'remove' ? 'Close not saved on this device yet' : 'Entry not saved on this device yet',
                `${id}: the app could not store this ${kind === 'remove' ? 'close' : 'position'} natively (${ack.outcome}). Retrying; check the Positions tab.`, 'urgent');
        } catch (_) { /* the log is best effort */ }
    }
    console.warn(`[openTrade] ${kind} ${id} not acknowledged by native (${ack.outcome}); will retry`);
    return ack;
}

/** Re-send commands native did not acknowledge (called on poll and resume). Bounded per id. */
function retryPendingNativeOpenCommands() {
    const pend = STATE.nativeOpenPending;
    if (!pend || typeof pend !== 'object') return 0;
    let sent = 0;
    for (const id of Object.keys(pend)) {
        const p = pend[id];
        if (!p || p.attempts >= OPEN_TRADE_RETRY_LIMIT) continue;
        sent++;
        publishOpenTradeCommand(p.kind, p.kind === 'remove' ? id : p.trade);
    }
    return sent;
}

/**
 * Boot/resume: take the native positions into STATE (native fields win, JS-only fields such as the in-memory journey are kept,
 * the best gross peak/trough is kept). NEVER writes. An empty native list with a PENDING/FAILED cloud check is UNKNOWN, not "no
 * positions", so it never drops what the screen already shows. Rows whose entry command is still pending are kept.
 */
function adoptNativeOpenTrades(reason) {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.getOpenTrades !== 'function') return { adopted: false, reason: 'NO_BRIDGE' };
    const native = safeParseNB(NativeBridge.getOpenTrades(), null);
    if (!Array.isArray(native)) return { adopted: false, reason: 'UNREADABLE' };
    const nst = readNativeJson('getOpenTradesState', null);
    const authoritativeEmpty = !!nst && (nst.state === 'LOCAL' || nst.state === 'APPLIED' || nst.state === 'CLOUD_EMPTY');
    const current = Array.isArray(STATE.openTrades) ? STATE.openTrades : [];
    if (!native.length && current.length && !authoritativeEmpty) return { adopted: false, reason: 'NATIVE_EMPTY_UNKNOWN' };
    const pend = STATE.nativeOpenPending || {};
    const byId = new Map(current.map(t => [String(t?.id ?? ''), t]));
    const next = native.map(nt => {
        const old = byId.get(String(nt?.id ?? ''));
        return old ? { ...old, ...nt, peak_pnl: mergeGrossPeak(old.peak_pnl, nt.peak_pnl), trough_pnl: mergeGrossTrough(old.trough_pnl, nt.trough_pnl) } : nt;
    });
    const nativeIds = new Set(next.map(t => String(t?.id ?? '')));
    for (const t of current) {
        const id = String(t?.id ?? '');
        if (!nativeIds.has(id) && pend[id] && pend[id].kind !== 'remove') next.push(t);   // entered, native has not acknowledged it yet
    }
    STATE.openTrades = next;
    return { adopted: true, reason: reason || 'adopt', count: next.length };
}

function addOpenTradeToState(trade, opts) {
    const tradeId = String(trade?.id ?? '');
    const openTrades = currentOpenTrades().filter(t => String(t.id) !== tradeId);
    STATE.openTrades = [...openTrades, trade];
    const ack = publishOpenTradeCommand(opts && opts.restore ? 'restore' : 'upsert', trade);
    if (!ack.ok && OPEN_TRADE_FINAL_REFUSALS.has(ack.outcome)) {
        // native closed this id locally: never show or keep it as an open position
        STATE.openTrades = (Array.isArray(STATE.openTrades) ? STATE.openTrades : []).filter(t => String(t.id) !== tradeId);
    }
    return ack;
}

function presentCloudSavedEntry(trade) {
    const ack = addOpenTradeToState(trade);
    if (ack.ok) playSound('entry');
    else if (trade.paper) alert('Paper entry saved in Supabase, but this device did not confirm it for position monitoring. Do not submit the entry again; check Positions after sync.');
    switchTab('positions');
    renderAll();
    return ack;
}

function saveOfflinePaperEntry(trade) {
    // Only the typed native acknowledgement proves a save. Avoid an unacknowledged legacy whole-list write.
    if (!openTradeCommandsAvailable()) {
        alert('Paper entry was not saved on this device. Check the app connection and try again.');
        return false;
    }
    const id = trade.id || `paper-local-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    trade.id = id;
    trade.local_only = true;
    const ack = sendOpenTradeCommand('upsert', trade);
    if (!ack.ok) {
        // No invisible process-local retry for an unsaved offline action. Leave the user free to retry.
        addNotificationLog('Paper entry not saved', `${id}: ${ack.outcome || 'UNKNOWN'}`, 'urgent');
        alert('Paper entry was not saved on this device. It was not opened. You can try again.');
        return false;
    }
    const open = currentOpenTrades().filter(t => String(t.id) !== String(id));
    STATE.openTrades = [...open, trade];
    playSound('entry');
    switchTab('positions');
    renderAll();
    addNotificationLog('Paper Trade Local Only', 'Paper entry saved on this device. Supabase did not confirm an insert.', 'caution');
    alert('Paper entry saved on this device only.');
    return true;
}

function removeOpenTradeFromState(tradeId, { alreadyRemovedNatively = false } = {}) {
    const id = String(tradeId ?? '');
    const stateTrades = Array.isArray(STATE.openTrades) ? STATE.openTrades : [];
    const nativeTrades = readNativeJson('getOpenTrades', []);
    const source = nativeTrades.length ? nativeTrades : stateTrades;
    STATE.openTrades = source.filter(t => String(t.id) !== id);
    if (STATE.renderedOpenTradesById && id) delete STATE.renderedOpenTradesById[id];
    if (id && !alreadyRemovedNatively) publishOpenTradeCommand('remove', id);
    return STATE.openTrades.length;
}

function formatServiceLastPoll(raw) {
    if (raw === null || raw === undefined || raw === '' || raw === 'Never') return '';
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        return new Date(raw).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
    }
    const text = String(raw).trim();
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) {
        return parsed.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
    }
    return text;
}

// G1 Phase 1b stub: optional user JWT on the existing anon client.
// Flag default is OFF. Recording keeps using the publishable anon key until
// Auth cutover. Never store or send a service_role key from this PWA.
const AUTH_ACCESS = {
    FLAG_KEY: 'g1_auth_session_enabled',
    TOKEN_KEY: 'g1_supabase_user_access_token',
    defaultEnabled: false,
    containment: 'anon_write_until_auth_cutover',
    isEnabled() {
        try { return localStorage.getItem(this.FLAG_KEY) === '1'; } catch (_) { return false; }
    },
    getUserJwt() {
        try { return (localStorage.getItem(this.TOKEN_KEY) || '').trim(); } catch (_) { return ''; }
    },
    isDisallowedClientSecret(token) {
        const t = String(token || '').trim();
        return t.startsWith('sb_secret_') || t.includes('service_role');
    },
    clientOptions() {
        const jwt = this.getUserJwt();
        if (this.isEnabled() && jwt && !this.isDisallowedClientSecret(jwt)) {
            return { global: { headers: { Authorization: 'Bearer ' + jwt } } };
        }
        return {};
    },
    createClient(url, anonKey) {
        if (!window.supabase?.createClient) return null;
        return window.supabase.createClient(url, anonKey, this.clientOptions());
    },
    status() {
        const jwt = this.getUserJwt();
        const enabled = this.isEnabled();
        return {
            enabled,
            has_user_jwt: Boolean(jwt) && !this.isDisallowedClientSecret(jwt),
            bearer_mode: (enabled && jwt && !this.isDisallowedClientSecret(jwt)) ? 'user_jwt' : 'anon',
            flag_default: this.defaultEnabled,
            containment: this.containment
        };
    }
};

// Storage-only Supabase adapter. Strategy analysis remains native-only.
/**
 * R4: real updateTrade implementation, injectable supabase client for tests.
 * DB.updateTrade delegates here — do not mirror this logic in tests.
 */
async function updateTradeWithSupabase(sb, id, patch) {
    // R5: missing/null client returns false (do not throw) so closeTrade can
    // record Trade Close Sync Failed. close_trace_json retained on success paths.
    if (!sb) return false;
    try {
        const { error } = await sb.from('trades_v2').update(patch).eq('id', id);
        if (error) throw error;
        return true;
    } catch (e) {
        // Optional additive fields may be stripped on schema fallback.
        // close_trace_json is NEVER stripped — a successful close must not
        // silently discard provenance (R3/R4 reject-fix).
        const optionalAdditiveCloseFields = [
            'friction_cost',
            'friction_breakdown_json',
            'net_pnl',
            'net_won',
            'friction_version'
        ];
        const hadCloseTrace = !!(patch && Object.prototype.hasOwnProperty.call(patch, 'close_trace_json'));
        const hasOptionalAdditive = !!(patch && optionalAdditiveCloseFields.some(
            k => Object.prototype.hasOwnProperty.call(patch, k)
        ));
        if (hadCloseTrace || hasOptionalAdditive) {
            try {
                const fallbackPatch = buildTradeUpdateFallbackPatch(patch);
                if (!shouldAcceptTradeUpdateFallback(patch, fallbackPatch)) {
                    console.warn('[DB] updateTrade refusing fallback that would drop close_trace_json provenance');
                    return false;
                }
                const { error } = await sb.from('trades_v2').update(fallbackPatch).eq('id', id);
                if (!error) {
                    console.warn('[DB] updateTrade retried without optional additive close fields (close_trace_json retained):', e.message);
                    return true;
                }
                if (hadCloseTrace) {
                    console.warn('[DB] updateTrade failed including close_trace_json; refusing silent provenance drop:', e.message);
                    return false;
                }
            } catch (_) {}
        }
        console.warn('[DB] updateTrade failed:', e.message);
        return false;
    }
}

const DB = {
    _client: null,
    get supabase() {
        if (this._client) return this._client;
        if (!window.supabase?.createClient) return null;
        this._client = AUTH_ACCESS.createClient(EXPORT_SUPABASE_URL, EXPORT_SUPABASE_ANON_KEY);
        return this._client;
    },
    async insertTrade(trade) {
        try {
            const sb = this.supabase;
            if (!sb) throw new Error('Supabase client unavailable');
            const dbTrade = sanitizeTradeForInsert(trade);
            const { data, error } = await sb.from('trades_v2').insert(dbTrade).select('id').single();
            if (error) throw error;
            return data || { id: trade.id };
        } catch (e) {
            console.warn('[DB] insertTrade failed:', e.message);
            addNotificationLog('Trade Insert Failed', e.message, 'urgent');
            return null;
        }
    },
    /** EV12 (Codex R1): the row stamped with this acceptance uid, or null. */
    async findTradeByEvUid(uid) {
        try {
            const sb = this.supabase;
            if (!sb) return null;
            const { data, error } = await sb.from('trades_v2').select('id,status,exit_reason')
                .eq('entry_snapshot->>ev_trade_uid', String(uid)).limit(1);
            if (error) throw error;
            return Array.isArray(data) && data.length ? data[0] : null;
        } catch (e) {
            console.warn('[DB] findTradeByEvUid failed:', e.message);
            return null;
        }
    },
    /** EV12 (Codex R3): authoritative readback of one row (null on failure; never "closed"). */
    async readTrade(id) {
        try {
            const sb = this.supabase;
            if (!sb) return null;
            const { data, error } = await sb.from('trades_v2')
                .select('id,status,exit_reason,close_trace_json,entry_snapshot,strategy_type,paper,actual_pnl,net_pnl,exit_date')
                .eq('id', id).maybeSingle();
            if (error) throw error;
            return data || null;
        } catch (e) {
            console.warn('[DB] readTrade failed:', e.message);
            return null;
        }
    },
    /** EV12 (Codex R3): conditional update - applies only while the row is still OPEN (manual close wins). */
    async updateOpenTrade(id, patch) {
        try {
            const sb = this.supabase;
            if (!sb) return false;
            const { error } = await sb.from('trades_v2').update(patch).eq('id', id).eq('status', 'OPEN');
            if (error) throw error;
            return true;
        } catch (e) {
            console.warn('[DB] updateOpenTrade failed:', e.message);
            return false;
        }
    },
    async updateTrade(id, patch) {
        // R4: real path is updateTradeWithSupabase (mocked-client tests call that /
        // DB.updateTrade with an injected _client).
        return updateTradeWithSupabase(this.supabase, id, patch);
    },
    async setConfig(key, value) {
        try {
            const sb = this.supabase;
            if (!sb) throw new Error('Supabase client unavailable');
            const { error } = await sb.from('app_config').upsert({ key, value }, { onConflict: 'key' });
            if (error) throw error;
            return true;
        } catch (e) {
            console.warn('[DB] setConfig failed:', key, e.message);
            return false;
        }
    },
    async getConfig(key) {
        try {
            const sb = this.supabase;
            if (!sb) throw new Error('Supabase client unavailable');
            const { data, error } = await sb.from('app_config').select('value').eq('key', key).maybeSingle();
            if (error) throw error;
            return data?.value ?? null;
        } catch (e) {
            console.warn('[DB] getConfig failed:', key, e.message);
            return null;
        }
    }
};

function sanitizeTradeForInsert(trade = {}) {
    const clone = { ...trade };
    const entrySnapshot = clone.entry_snapshot && typeof clone.entry_snapshot === 'object'
        ? { ...clone.entry_snapshot }
        : {};
    const marginSnapshot = {
        real_margin: clone.real_margin ?? null,
        upstox_required_margin: clone.upstox_required_margin ?? null,
        upstox_final_margin: clone.upstox_final_margin ?? null,
        margin_quote_status: clone.margin_quote_status ?? null,
        margin_quote_source: clone.margin_quote_source ?? null
    };
    // R2.6: Paper provenance lives in entry_snapshot.paper_test (+ compact mirrors).
    // Until schema capability is proven, strip unsupported top-level trades_v2 fields
    // so every Paper insert does not force the reduced fallback.
    const paperTest = clone.paper_test || entrySnapshot.paper_test || null;
    const paperLane = clone.paper_lane || entrySnapshot.paper_lane || paperTest?.paper_lane || null;
    const snapContractLot = entrySnapshot.contract_lot_size
        ?? entrySnapshot.contractLotSize
        ?? clone.contract_lot_size
        ?? clone.lot_size
        ?? clone.lotSize
        ?? null;
    const snapNumberOfLots = entrySnapshot.number_of_lots ?? clone.number_of_lots ?? clone.lots ?? null;
    const snapQuantityUnits = entrySnapshot.quantity_units
        ?? clone.quantity_units
        ?? (snapContractLot != null && snapNumberOfLots != null
            ? Number(snapContractLot) * Number(snapNumberOfLots)
            : null);
    // R3.1: legacy lot_size in snapshot = total quantity_units when triplet present.
    const snapLegacyLotSize = snapQuantityUnits
        ?? entrySnapshot.lot_size
        ?? entrySnapshot.lotSize
        ?? clone.lot_size
        ?? clone.lotSize
        ?? null;
    // Keep top-level lots agreeing with authorized number_of_lots when present.
    if (snapNumberOfLots != null && Number.isFinite(Number(snapNumberOfLots)) && Number(snapNumberOfLots) > 0) {
        clone.lots = Number(snapNumberOfLots);
    }
    clone.entry_snapshot = {
        ...entrySnapshot,
        contract_lot_size: snapContractLot,
        number_of_lots: snapNumberOfLots,
        quantity_units: snapQuantityUnits,
        lot_size: snapLegacyLotSize,
        sell_oi2: entrySnapshot.sell_oi2 ?? clone.entry_sell_oi2 ?? null,
        margin_quote: marginSnapshot,
        // Observation-only provenance has no trades_v2 column either. Mirror it
        // into the snapshot so the record still declares why it is unvaluable,
        // instead of failing the whole insert into the reduced fallback.
        analysis_only: entrySnapshot.analysis_only ?? clone.analysis_only ?? false,
        valuation_status: entrySnapshot.valuation_status ?? clone.valuation_status ?? null,
        ...(paperTest ? {
            paper_test: paperTest,
            paper_lane: paperLane,
            selection_source: paperTest.selection_source || entrySnapshot.selection_source || null,
            paper_policy_version: paperTest.paper_policy_version || entrySnapshot.paper_policy_version || null,
            brain_authorization_id: paperTest.brain_authorization_id || entrySnapshot.brain_authorization_id || null,
        } : {}),
    };
    // Current trades_v2 schema lacks top-level lot_size / entry_sell_oi2 / paper provenance.
    delete clone.lot_size;
    delete clone.lotSize;
    delete clone.contract_lot_size;
    delete clone.number_of_lots;
    delete clone.quantity_units;
    delete clone.entry_sell_oi2;
    delete clone.real_margin;
    delete clone.upstox_required_margin;
    delete clone.upstox_final_margin;
    delete clone.margin_quote_status;
    delete clone.margin_quote_source;
    delete clone.paper_lane;
    delete clone.selection_source;
    delete clone.paper_policy_version;
    delete clone.brain_authorization_id;
    delete clone.paper_test;
    // 2.6.46 regression: these two have no trades_v2 column, so PostgREST
    // rejected the entire insert (PGRST204) and every trade — paper and real —
    // was written through the reduced "essential fields" fallback, losing all
    // instrument keys and the second leg. Mirrored into entry_snapshot above.
    delete clone.analysis_only;
    delete clone.valuation_status;
    return clone;
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function evaluatorStatusLabel(status) {
    switch (String(status || '').toLowerCase()) {
        case 'queued': return 'QUEUED';
        case 'processing': return 'PROCESSING';
        case 'completed': return 'COMPLETED';
        case 'failed': return 'FAILED';
        default: return 'IDLE';
    }
}

function formatCompactTs(ts) {
    if (!ts) return '--';
    const date = typeof ts === 'number' ? new Date(ts) : new Date(String(ts));
    if (Number.isNaN(date.getTime())) return String(ts);
    return date.toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true
    });
}

function formatSessionDateLabel(dateStr) {
    if (!dateStr || typeof dateStr !== 'string') return '';
    const date = new Date(`${dateStr}T00:00:00+05:30`);
    if (Number.isNaN(date.getTime())) return dateStr;
    return date.toLocaleDateString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short'
    });
}

function restoreEvaluatorJob() {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.getCachedEvaluationJob !== 'function') return;
    const parsed = safeParseNB(NativeBridge.getCachedEvaluationJob(), {});
    if (parsed && typeof parsed === 'object' && parsed.job_id) {
        STATE.evaluatorJob = parsed;
    }
}

function clearEvaluatorPollTimer() {
    if (STATE.evaluatorPollTimer) {
        clearTimeout(STATE.evaluatorPollTimer);
        STATE.evaluatorPollTimer = null;
    }
}

function scheduleEvaluatorPoll(jobId) {
    clearEvaluatorPollTimer();
    STATE.evaluatorPollTimer = setTimeout(() => {
        refreshEvaluatorJobStatus(jobId).catch(err => {
            STATE.evaluatorError = err.message || String(err);
            STATE.evaluatorBusy = false;
            renderAll();
        });
    }, 12000);
}

function normalizeProposalRow(row) {
    const payload = typeof row?.proposal_json === 'string'
        ? safeParseNB(row.proposal_json, {})
        : (row?.proposal_json || {});
    return {
        rowId: row?.id || '',
        proposalId: payload.proposal_id || row?.proposal_id || row?.id || '',
        status: row?.status || payload?.status || '',
        indexKey: payload?.index || row?.index_key || payload?.index_key || 'ALL',
        category: row?.category || payload?.category || '',
        priority: row?.priority || payload?.priority || '',
        hypothesis: payload?.hypothesis || '',
        explanation: payload?.explanation || '',
        conditions: payload?.conditions || {},
        action: payload?.action || {},
        evidence: payload?.evidence || {},
        validationNotes: row?.validation_notes || '',
        approvedAt: row?.approved_at || '',
        raw: row || {}
    };
}

function proposalSummaryText(row) {
    const p = normalizeProposalRow(row);
    const parts = [];
    const cond = p.conditions || {};
    const action = p.action || {};
    if (Array.isArray(cond.regime) && cond.regime.length) parts.push(`Regime ${cond.regime.join('/')}`);
    if (cond.vix_min != null || cond.vix_max != null) parts.push(`VIX ${cond.vix_min ?? '-'} to ${cond.vix_max ?? '-'}`);
    if (action.min_sigma_otm != null || action.max_sigma_otm != null) parts.push(`σ ${action.min_sigma_otm ?? '-'} to ${action.max_sigma_otm ?? '-'}`);
    const allow = Array.isArray(action.strategy_allow) ? action.strategy_allow : [];
    const block = Array.isArray(action.strategy_block) ? action.strategy_block : [];
    if (allow.length) parts.push(`Allow ${allow.join(', ')}`);
    if (block.length) parts.push(`Block ${block.join(', ')}`);
    if (p.evidence?.sample_size != null) parts.push(`n=${p.evidence.sample_size}`);
    return parts.join(' · ');
}

async function loadApprovedBranchProposals(force = false) {
    if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLDisplaySnapshot === 'function') {
        const cached = readNativeJson('getApprovedBranchProposals', []);
        const rows = readMLDisplaySnapshot('proposals', 50, cached);
        STATE.approvedBranchProposals = Array.isArray(rows) ? rows : [];
        STATE.approvedBranchProposalsAt = Date.now();
        return STATE.approvedBranchProposals;
    }
    const ttlMs = 2 * 60 * 1000;
    const now = Date.now();
    if (!force && Array.isArray(STATE.approvedBranchProposals) && (now - STATE.approvedBranchProposalsAt) < ttlMs) {
        return STATE.approvedBranchProposals;
    }
    const nativeMethod = force ? 'refreshApprovedBranchProposals' : 'getApprovedBranchProposals';
    const nativeRows = safeParseNB(typeof NativeBridge !== 'undefined' ? NativeBridge[nativeMethod]?.() : '[]', []);
    if (Array.isArray(nativeRows)) {
        STATE.approvedBranchProposals = nativeRows;
        STATE.approvedBranchProposalsAt = now;
        return nativeRows;
    }
    if (nativeRows && nativeRows.ok === false && nativeRows.error) {
        console.warn('[evaluator] approved proposal load failed:', nativeRows.error);
        STATE.evaluatorError = nativeRows.error;
    }
    STATE.approvedBranchProposals = [];
    STATE.approvedBranchProposalsAt = now;
    return STATE.approvedBranchProposals;
}

async function loadEvaluationProposals(jobId) {
    const response = callNativeJson('getEvaluationJobProposals', jobId);
    STATE.evaluatorProposals = Array.isArray(response.proposals) ? response.proposals : [];
    if (STATE.evaluatorJob) {
        STATE.evaluatorJob.proposal_count = STATE.evaluatorProposals.length;
    }
    return STATE.evaluatorProposals;
}

async function refreshEvaluatorJobStatus(jobId, { allowReschedule = true } = {}) {
    const response = callNativeJson('getEvaluationJobStatus', jobId);
    STATE.evaluatorJob = {
        ...(STATE.evaluatorJob || {}),
        ...response,
        job_id: response.job_id || jobId,
        updated_at: Date.now()
    };
    const status = String(STATE.evaluatorJob.status || '').toLowerCase();
    if (status === 'completed') {
        STATE.evaluatorBusy = false;
        STATE.evaluatorError = '';
        clearEvaluatorPollTimer();
        await loadEvaluationProposals(jobId);
    } else if (status === 'failed') {
        STATE.evaluatorBusy = false;
        STATE.evaluatorError = STATE.evaluatorJob.error || 'Evaluation failed';
        clearEvaluatorPollTimer();
    } else {
        STATE.evaluatorBusy = true;
        if (allowReschedule) scheduleEvaluatorPoll(jobId);
    }
    renderAll();
    return STATE.evaluatorJob;
}

async function triggerGeminiEvaluation(indexScope = ['BNF']) {
    indexScope = ['BNF'];
    if (!window.NativeBridge?.triggerEvaluationJob) {
        alert('Native bridge not available. Use APK version.');
        return;
    }
    try {
        STATE.evaluatorBusy = true;
        STATE.evaluatorError = '';
        STATE.evaluatorProposals = [];
        renderAll();
        const response = callNativeJson('triggerEvaluationJob', JSON.stringify({
            index_scope: ['BNF']
        }));
        if (!response.job_id) throw new Error('Oracle did not return job_id');
        STATE.evaluatorJob = {
            job_id: response.job_id || '',
            status: response.status || 'queued',
            proposal_count: 0,
            started_at: response.requested_at || Date.now(),
            index_scope: response.request_payload?.index_scope || indexScope,
            request_payload: response.request_payload || {}
        };
        scheduleEvaluatorPoll(STATE.evaluatorJob.job_id);
        renderAll();
        alert(`Evaluator queued.\n\nJob: ${STATE.evaluatorJob.job_id}\nWindow: ${STATE.evaluatorJob.request_payload.date_from} → ${STATE.evaluatorJob.request_payload.date_to}\n\nStatus will refresh automatically.`);
    } catch (e) {
        STATE.evaluatorBusy = false;
        STATE.evaluatorError = e.message || String(e);
        renderAll();
        alert(`Evaluator trigger failed: ${STATE.evaluatorError}`);
    }
}

async function reviewBranchProposal(rowId, nextStatus) {
    if (!rowId) {
        alert('Proposal row id missing. Refresh proposals first.');
        return;
    }
    const actionLabel = nextStatus === 'approved'
        ? 'Approve this proposal for live brain use? It will start affecting strategy filtering after sync.'
        : (nextStatus === 'rejected'
            ? 'Reject this proposal? It will stay out of the live brain.'
            : 'Deactivate this approved proposal? It will stop affecting the live brain after sync.');
    if (!confirm(actionLabel)) return;
    if (typeof NativeBridge === 'undefined') {
        alert('Native bridge not available. Use APK version.');
        return;
    }
    const methodName = nextStatus === 'approved' ? 'approveBranchProposal' : 'rejectBranchProposal';
    const response = callNativeJson(methodName, String(rowId));
    await loadApprovedBranchProposals(true);
    if (STATE.evaluatorJob?.job_id) {
        await loadEvaluationProposals(STATE.evaluatorJob.job_id);
    }
    renderAll();
    alert(response.message || (nextStatus === 'approved' ? 'Proposal approved and synced.' : (nextStatus === 'rejected' ? 'Proposal rejected.' : 'Proposal deactivated from live brain.')));
}

function syncUpstoxTokenToNative({ promptIfMissing = false } = {}) {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.setApiToken !== 'function') return false;
    let token = localStorage.getItem('mr2_upstox_token') || '';
    token = token.trim();
    if (!token && promptIfMissing) {
        token = (window.prompt('Paste Upstox access token for live market data') || '').trim();
        if (token) localStorage.setItem('mr2_upstox_token', token);
    }
    if (!token) return false;
    NativeBridge.setApiToken(token);
    return true;
}

function requireFilledInputs(fields) {
    const missing = fields.filter(({ id }) => {
        const el = document.getElementById(id);
        return !el || !String(el.value || '').trim();
    }).map(({ label }) => label);
    if (missing.length) throw new Error(`Missing required input: ${missing.join(', ')}`);
}

const MORNING_NUMERIC_FIELDS = [
    { id: 'in-fii-cash', key: 'fiiCash', label: 'FII Cash', warnMin: -15000, warnMax: 15000, signHint: 'negative = FII selling, positive = FII buying' },
    { id: 'in-fii-short', key: 'fiiShortPct', label: 'FII Short %', hardMin: 0, hardMax: 100, signHint: 'valid percentage range is 0 to 100' },
    { id: 'in-dii-cash', key: 'diiCash', label: 'DII Cash', warnMin: -15000, warnMax: 15000 },
    { id: 'in-fii-idx-fut', key: 'fiiIdxFut', label: 'FII Idx Fut', warnMin: -20000, warnMax: 20000 },
    { id: 'in-fii-stk-fut', key: 'fiiStkFut', label: 'FII Stk Fut', warnMin: -20000, warnMax: 20000 },
    { id: 'in-dow-close', key: 'dowClose', label: 'Dow Close', hardMin: 10000, hardMax: 100000 },
    { id: 'in-crude-settle', key: 'crudeSettle', label: 'Crude Settle', hardMin: 20, hardMax: 250 },
    { id: 'in-gift-spot', key: 'giftSpot', label: 'GIFT Spot', hardMin: 5000, hardMax: 60000 },
];

const EVENING_NUMERIC_FIELDS = [
    { id: 'in-eve-dow', key: 'dow', label: 'Dow Close', hardMin: 10000, hardMax: 100000 },
    { id: 'in-eve-crude', key: 'crude', label: 'Crude Settle', hardMin: 20, hardMax: 250 },
    { id: 'in-eve-gift', key: 'gift', label: 'GIFT Close', hardMin: 5000, hardMax: 60000 },
];

function normalizeNumericText(raw) {
    return String(raw ?? '')
        .trim()
        .replace(/[−–—]/g, '-');
}

function parseStrictNumber(raw, label) {
    const original = String(raw ?? '');
    const normalized = normalizeNumericText(original);
    if (!normalized) {
        return { ok: false, original, normalized, error: `${label} is blank` };
    }
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized)) {
        return {
            ok: false,
            original,
            normalized,
            error: `${label} must be a plain number. Use -1688.20, not 1688-, ₹1688, or 1,688.`
        };
    }
    const value = Number(normalized);
    if (!Number.isFinite(value)) {
        return { ok: false, original, normalized, error: `${label} is not a finite number` };
    }
    return { ok: true, original, normalized, value };
}

function collectStrictNumericInputs(fieldDefs, { allowBlank = false } = {}) {
    const values = {};
    const raw = {};
    const normalized = {};
    const errors = [];
    const warnings = [];

    fieldDefs.forEach(def => {
        const el = document.getElementById(def.id);
        const original = el ? String(el.value ?? '') : '';
        if (allowBlank && !original.trim()) {
            values[def.key] = null;
            raw[def.key] = original;
            normalized[def.key] = '';
            return;
        }
        const parsed = parseStrictNumber(original, def.label);
        raw[def.key] = parsed.original;
        normalized[def.key] = parsed.normalized;
        if (!parsed.ok) {
            errors.push(parsed.error);
            return;
        }
        values[def.key] = parsed.value;
        if (def.hardMin !== undefined && parsed.value < def.hardMin) {
            errors.push(`${def.label} ${parsed.value} is below allowed minimum ${def.hardMin}`);
        }
        if (def.hardMax !== undefined && parsed.value > def.hardMax) {
            errors.push(`${def.label} ${parsed.value} is above allowed maximum ${def.hardMax}`);
        }
        if (def.warnMin !== undefined && parsed.value < def.warnMin) {
            warnings.push(`${def.label} ${parsed.value} is outside usual range (${def.warnMin} to ${def.warnMax})`);
        } else if (def.warnMax !== undefined && parsed.value > def.warnMax) {
            warnings.push(`${def.label} ${parsed.value} is outside usual range (${def.warnMin} to ${def.warnMax})`);
        }
    });

    return { values, raw, normalized, errors, warnings };
}

function buildMorningInputValidation(parsedInputs) {
    const values = parsedInputs.values || {};
    const warnings = [...(parsedInputs.warnings || [])];
    if (values.fiiCash < 0) warnings.push(`FII Cash ${values.fiiCash} interpreted as FII selling.`);
    if (values.fiiCash > 0) warnings.push(`FII Cash ${values.fiiCash} interpreted as FII buying.`);
    if (values.fiiShortPct > 85) warnings.push(`FII Short % ${values.fiiShortPct} is high; brain treats this as bearish unless trend is covering.`);
    if (values.fiiShortPct < 70) warnings.push(`FII Short % ${values.fiiShortPct} is low; brain treats this as bullish.`);
    return {
        version: 'manual_input_integrity_v1',
        source: 'manual_lock_form',
        raw: parsedInputs.raw,
        normalized: parsedInputs.normalized,
        parsed: values,
        errors: parsedInputs.errors || [],
        warnings,
        status: parsedInputs.errors && parsedInputs.errors.length ? 'BLOCKED' : (warnings.length ? 'WARN' : 'PASS'),
        captured_at: new Date().toISOString(),
    };
}

function inputConfirmationText(validation) {
    const p = validation.parsed || {};
    const lines = [
        'Confirm interpreted morning inputs:',
        '',
        `FII Cash: ${p.fiiCash} (${p.fiiCash < 0 ? 'FII selling' : p.fiiCash > 0 ? 'FII buying' : 'neutral'})`,
        `FII Short %: ${p.fiiShortPct}`,
        `DII Cash: ${p.diiCash}`,
        `FII Idx Fut: ${p.fiiIdxFut}`,
        `FII Stk Fut: ${p.fiiStkFut}`,
        `Dow: ${p.dowClose}`,
        `Crude: ${p.crudeSettle}`,
        `GIFT: ${p.giftSpot}`,
    ];
    if (validation.warnings?.length) {
        lines.push('', 'Warnings:', ...validation.warnings.map(w => `- ${w}`));
    }
    lines.push('', 'Press OK only if these interpreted values are correct.');
    return lines.join('\n');
}

function getBrainData(snapshot = null) {
    try {
        const snap = renderSnapshot(snapshot);
        if (snap && snap.brainResult && typeof snap.brainResult === 'object') return snap.brainResult;
        return readNativeJson('getBrainResult', {});
    } catch (e) {
        console.error('getBrainData failed:', e);
        return {};
    }
}

function hasBrainPayload(brain) {
    return !!(brain && typeof brain === 'object' && Object.keys(brain).length > 0);
}

function noteBrainRefreshRequested(reason = 'refresh') {
    STATE.brainRefreshPending = true;
    STATE.brainRefreshReason = reason;
}

function adoptBrainResult(nextBrain, { preserveLastGood = true } = {}) {
    const incoming = nextBrain && typeof nextBrain === 'object' ? nextBrain : {};
    const incomingHasPayload = hasBrainPayload(incoming);
    const currentHasPayload = hasBrainPayload(bd);

    if (!incomingHasPayload && preserveLastGood && currentHasPayload) {
        // b507 R1 (F1): the kept result stays viewable but loses current authority immediately when the
        // acknowledged inputs moved past it (brainReady/freshness/entry all read b507ResultAuthority).
        const authority = b507ResultAuthority(bd, b507NativeState());
        if (!authority.current) {
            STATE.brainReady = false;
            STATE.brainRefreshPending = true;
            STATE.brainRefreshReason = 'inputs_changed_recalculating';
            STATE.brainResultHistoricalReason = authority.reason;
        }
        return false;
    }

    bd = bnfAnalysisView(incoming);
    applyBrainRangeSigma(bd);

    if (incomingHasPayload) {
        const completedAtMs = brainResultTimestampMs(incoming);
        STATE.brainReady = brainFreshnessStatus(incoming).fresh;
        STATE.brainResultHistoricalReason = b507ResultAuthority(incoming, b507NativeState()).reason;
        STATE.brainInsights = incoming;
        STATE.brainLastRun = completedAtMs;
        STATE.brainError = incoming.candidate_error || null;
        STATE.candidates = Array.isArray(incoming.generated_candidates) ? incoming.generated_candidates.slice() : [];
        STATE.watchlist = Array.isArray(incoming.watchlist) ? incoming.watchlist.slice() : [];
        // Ignore retired positioning_candidates / positioning_bias if present in stale payloads
        STATE.brainRefreshPending = false;
        STATE.brainRefreshReason = '';
        STATE.lastScanTime = completedAtMs;
        return true;
    }
    return false;
}

function parseMLStatus(raw) {
    const fallback = { ok: false, version: 'unknown', nTrain: 0, thrTake: 0, thrWatch: 0, baseWr: 0, sampleP: 0, error: '' };
    const status = safeParseNB(raw, fallback);
    return {
        ok: !!status.ok,
        version: status.version || 'unknown',
        nTrain: Number.isFinite(status.nTrain) ? status.nTrain : (Number.isFinite(status.n_train) ? status.n_train : 0),
        thrTake: Number.isFinite(status.thrTake) ? status.thrTake : (Number.isFinite(status.thr_take) ? status.thr_take : 0),
        thrWatch: Number.isFinite(status.thrWatch) ? status.thrWatch : (Number.isFinite(status.thr_watch) ? status.thr_watch : 0),
        baseWr: Number.isFinite(status.baseWr) ? status.baseWr : (Number.isFinite(status.base_wr) ? status.base_wr : 0),
        sampleP: Number.isFinite(status.sampleP) ? status.sampleP : (Number.isFinite(status.sample_p) ? status.sample_p : 0),
        error: status.error || ''
    };
}

// Native display reads return published snapshots and queue bounded background work.
function readMLDisplaySnapshot(key, limit, fallback) {
    STATE.mlDisplayStates = STATE.mlDisplayStates || {};
    STATE.mlDisplayData = STATE.mlDisplayData || {};
    const previous = STATE.mlDisplayStates[key];
    let snapshot = null;
    if (typeof NativeBridge.getMLDisplayState === 'function') {
        snapshot = safeParseNB(NativeBridge.getMLDisplayState(key, limit), null);
    }
    if (!snapshot || snapshot.scope !== previous?.scope || snapshot.revision !== previous?.revision) {
        snapshot = safeParseNB(NativeBridge.getMLDisplaySnapshot(key, limit), null);
        STATE.mlDisplayData[key] = snapshot?.data ?? fallback;
    }
    STATE.mlDisplayStates[key] = snapshot || { state: 'FAILED', error: 'INVALID_SNAPSHOT' };
    if (STATE.activeTab === 'ml' && !readMLDisplaySnapshot.timer) {
        readMLDisplaySnapshot.timer = setTimeout(function pollDisplayChanges() {
            readMLDisplaySnapshot.timer = null;
            if (STATE.activeTab !== 'ml' || document.visibilityState === 'hidden') return;
            const limits = {model:1, decisions:120, outcomes:1000, lanes:1000, teacher:1, snapshots:5, proposals:50};
            const changed = typeof NativeBridge.getMLDisplayState !== 'function' ||
                Object.entries(STATE.mlDisplayStates).some(([resource, previous]) => {
                    const current = safeParseNB(NativeBridge.getMLDisplayState(resource, limits[resource]), null);
                    return current?.scope !== previous?.scope || current?.revision !== previous?.revision;
                });
            if (changed) renderML();
            if (!readMLDisplaySnapshot.timer) {
                readMLDisplaySnapshot.timer = setTimeout(pollDisplayChanges, 3000);
            }
        }, 3000);
    }
    const fields = {
        model:'mlModelStatus', decisions:'mlDecisions', outcomes:'mlEvaluationOutcomes',
        lanes:'mlEvaluationLaneSummary', teacher:'mlTeacherResearchReport',
        snapshots:'mlBrainSnapshots', proposals:'approvedBranchProposals'
    };
    const data = STATE.mlDisplayData[key] ?? fallback;
    STATE[fields[key]] = data;
    return data;
}

function getMLModelStatusCached(force = false) {
    if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLDisplaySnapshot === 'function') {
        return readMLDisplaySnapshot('model', 1, {});
    }
    const ttlMs = 5 * 60 * 1000;
    const now = Date.now();
    if (!force && STATE.mlModelStatus && (now - STATE.mlModelStatusAt) < ttlMs) {
        return STATE.mlModelStatus;
    }
    const raw = typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLModelStatus === 'function'
        ? NativeBridge.getMLModelStatus()
        : '{}';
    const parsed = parseMLStatus(raw);
    STATE.mlModelStatus = parsed;
    STATE.mlModelStatusAt = now;
    return parsed;
}

function getMLDecisionsCached(force = false) {
    if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLDisplaySnapshot === 'function') {
        return readMLDisplaySnapshot('decisions', 120, []);
    }
    const ttlMs = 90 * 1000;
    const now = Date.now();
    if (!force && Array.isArray(STATE.mlDecisions) && (now - STATE.mlDecisionsAt) < ttlMs) {
        return STATE.mlDecisions;
    }
    const raw = typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLDecisions === 'function'
        ? NativeBridge.getMLDecisions(120)
        : '[]';
    const parsed = safeParseNB(raw, []);
    STATE.mlDecisions = Array.isArray(parsed) ? parsed : [];
    STATE.mlDecisionsAt = now;
    return STATE.mlDecisions;
}

function getMLEvaluationOutcomesCached(force = false) {
    if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLDisplaySnapshot === 'function') {
        return readMLDisplaySnapshot('outcomes', 1000, []);
    }
    const ttlMs = 90 * 1000;
    const now = Date.now();
    if (!force && Array.isArray(STATE.mlEvaluationOutcomes) && (now - STATE.mlEvaluationOutcomesAt) < ttlMs) {
        return STATE.mlEvaluationOutcomes;
    }
    const raw = typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLEvaluationOutcomes === 'function'
        ? NativeBridge.getMLEvaluationOutcomes(1000)
        : '[]';
    const parsed = safeParseNB(raw, []);
    STATE.mlEvaluationOutcomes = Array.isArray(parsed) ? parsed : [];
    STATE.mlEvaluationOutcomesAt = now;
    return STATE.mlEvaluationOutcomes;
}

function getMLEvaluationLaneSummaryCached(force = false) {
    if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLDisplaySnapshot === 'function') {
        return readMLDisplaySnapshot('lanes', 1000, {});
    }
    const ttlMs = 90 * 1000;
    const now = Date.now();
    if (!force && STATE.mlEvaluationLaneSummary && (now - (STATE.mlEvaluationLaneSummaryAt || 0)) < ttlMs) {
        return STATE.mlEvaluationLaneSummary;
    }
    const raw = typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLEvaluationLaneSummary === 'function'
        ? NativeBridge.getMLEvaluationLaneSummary(1000)
        : '{}';
    const parsed = safeParseNB(raw, {});
    STATE.mlEvaluationLaneSummary = parsed && typeof parsed === 'object' ? parsed : {};
    STATE.mlEvaluationLaneSummaryAt = now;
    return STATE.mlEvaluationLaneSummary;
}

function getMLTeacherResearchReportCached(force = false) {
    if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLDisplaySnapshot === 'function') {
        return readMLDisplaySnapshot('teacher', 1, {});
    }
    const ttlMs = 90 * 1000;
    const now = Date.now();
    if (!force && STATE.mlTeacherResearchReport && (now - (STATE.mlTeacherResearchReportAt || 0)) < ttlMs) {
        return STATE.mlTeacherResearchReport;
    }
    const raw = typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLTeacherResearchReport === 'function'
        ? NativeBridge.getMLTeacherResearchReport()
        : '{}';
    const parsed = safeParseNB(raw, {});
    STATE.mlTeacherResearchReport = parsed && typeof parsed === 'object' ? parsed : {};
    STATE.mlTeacherResearchReportAt = now;
    return STATE.mlTeacherResearchReport;
}

function getMLBrainSnapshotsCached(force = false) {
    if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLDisplaySnapshot === 'function') {
        return readMLDisplaySnapshot('snapshots', 5, []);
    }
    const ttlMs = 90 * 1000;
    const now = Date.now();
    if (!force && Array.isArray(STATE.mlBrainSnapshots) && (now - STATE.mlBrainSnapshotsAt) < ttlMs) {
        return STATE.mlBrainSnapshots;
    }
    const raw = typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLBrainSnapshots === 'function'
        ? NativeBridge.getMLBrainSnapshots(5)
        : '[]';
    const parsed = safeParseNB(raw, []);
    STATE.mlBrainSnapshots = Array.isArray(parsed) ? parsed : [];
    STATE.mlBrainSnapshotsAt = now;
    return STATE.mlBrainSnapshots;
}

function defaultTeacherTruthConfig() {
    return {
        label_version: 'teacher_v1',
        config_version: '2026-06-15',
        tp_capture_pct: 0.50,
        sl_loss_multiple: 1.00,
        brokerage_per_order: 20,
        gst_rate: 0.18,
        stamp_duty_buy_rate: 0.00003,
        sebi_rate: 0.000001,
        ipft_rate: 0.000000001,
        exchange_options_rate_pre_2026_03_01: 0.0003503,
        exchange_options_rate_from_2026_03_01: 0.0003553,
        stt_options_rate_pre_2026_04_01: 0.0010,
        stt_options_rate_from_2026_04_01: 0.0015,
        bid_ask_slippage_fallback_points: 0.25
    };
}

function getTeacherTruthConfigCached(force = false) {
    const ttlMs = 5 * 60 * 1000;
    const now = Date.now();
    if (!force && STATE.teacherTruthConfig && (now - (STATE.teacherTruthConfigAt || 0)) < ttlMs) {
        return STATE.teacherTruthConfig;
    }
    const fallback = defaultTeacherTruthConfig();
    const raw = typeof NativeBridge !== 'undefined' && typeof NativeBridge.getTeacherTruthConfig === 'function'
        ? NativeBridge.getTeacherTruthConfig()
        : '{}';
    const parsed = safeParseNB(raw, fallback);
    STATE.teacherTruthConfig = parsed && typeof parsed === 'object'
        ? { ...fallback, ...parsed }
        : fallback;
    STATE.teacherTruthConfigAt = now;
    return STATE.teacherTruthConfig;
}

function asFiniteNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}


// ═══ G3 GROSS EXTREMA CONTRACT (trades_v2 top-level peak_pnl / trough_pnl) ═══
// Unit: INR (₹) total for recorded lots×lot_size — same currency as current_pnl/actual_pnl
//       (not per-unit premium).
// Lot quantity: trade.lot_size × trade.lots (or resolved lot used by position valuation).
// Price basis: GROSS mark-to-market from option-chain quotes (brain position_live /
//              position_ticks.current_pnl). NOT net-of-friction. Do not overwrite
//              top-level gross fields with net extrema.
// Source (live): brain → native open_trades → PWA trade.peak_pnl/trough_pnl.
// Observation interval: entry_date → exit_date (marks while OPEN).
// Validity: null/"unknown" = unobserved (never fabricate 0);
//           0 = observed zero (valid); finite = observed extremum.
// Contract version: g3_gross_extrema_v1_20260912
const GROSS_EXTREMA_BASIS = 'GROSS_MTM';
const GROSS_EXTREMA_UNIT = 'INR_TOTAL';
const GROSS_EXTREMA_CONTRACT_VERSION = 'g3_gross_extrema_v1_20260912';

function mergeGrossPeak(a, b) {
    const av = asFiniteNumber(a);
    const bv = asFiniteNumber(b);
    if (av === null) return bv;
    if (bv === null) return av;
    return Math.max(av, bv);
}

function mergeGrossTrough(a, b) {
    const av = asFiniteNumber(a);
    const bv = asFiniteNumber(b);
    if (av === null) return bv;
    if (bv === null) return av;
    return Math.min(av, bv);
}

/**
 * Normalize gross peak/trough for every close destination (server, native ledger, retry).
 * Unknown stays null — never fabricated 0. Present finite 0 is valid.
 */
// Read validated tick extrema once per snapshot. Raw historical maxima are never promoted.
function readValidatedExtrema(trades = []) {
    const bridge = nativeBridge();
    if (!bridge || typeof bridge.getValidatedPositionExtrema !== 'function') return {};
    try {
        return parsedObject(bridge.getValidatedPositionExtrema(trades.map(t => String(t.id))));
    } catch (_) { return {}; }
}
function withValidatedExtrema(trade, row) {
    const valid = row?.trade_id === String(trade.id) && row.status === 'VALIDATED'
        && row.basis === 'GROSS_BEFORE_CHARGES'
        && row.contract === 'a1_trusted_extrema_v1_trusted_marks_only_raw_extrema_unchanged'
        && row.includes_accepted_close === false;
    return { ...trade,
        peak_pnl: valid ? asFiniteNumber(row.trusted_mfe) : null,
        trough_pnl: valid ? asFiniteNumber(row.trusted_mae) : null,
        peak_pnl_validity: valid && asFiniteNumber(row.trusted_mfe) !== null ? 'valid' : 'unknown',
        trough_pnl_validity: valid && asFiniteNumber(row.trusted_mae) !== null ? 'valid' : 'unknown',
        extrema_basis: 'GROSS_BEFORE_CHARGES', extrema_source: 'validated_position_ticks',
        extrema_status: valid ? 'VALIDATED' : 'UNKNOWN_NO_VALIDATED_EVIDENCE',
        extrema_contract_version: row?.contract || 'a1_trusted_extrema_v1_trusted_marks_only_raw_extrema_unchanged',
        extrema_observed_at: valid ? row.updated_at || null : null,
        extrema_includes_accepted_close: false };
}

function buildGrossExtremaCloseFields(tradeLike = {}) {
    const hasPeakKey = Object.prototype.hasOwnProperty.call(tradeLike, 'peak_pnl');
    const hasTroughKey = Object.prototype.hasOwnProperty.call(tradeLike, 'trough_pnl');
    let peak = hasPeakKey ? asFiniteNumber(tradeLike.peak_pnl) : null;
    let trough = hasTroughKey ? asFiniteNumber(tradeLike.trough_pnl) : null;
    if (tradeLike.peak_pnl_validity === 'unknown') peak = null;
    if (tradeLike.trough_pnl_validity === 'unknown') trough = null;
    const peakObserved = peak !== null;
    const troughObserved = trough !== null;
    return {
        peak_pnl: peak,
        trough_pnl: trough,
        peak_pnl_validity: peakObserved ? 'valid' : 'unknown',
        trough_pnl_validity: troughObserved ? 'valid' : 'unknown',
        extrema_basis: tradeLike.extrema_basis || GROSS_EXTREMA_BASIS,
        extrema_unit: GROSS_EXTREMA_UNIT,
        extrema_source: tradeLike.extrema_source || 'live_position',
        extrema_contract_version: tradeLike.extrema_contract_version || GROSS_EXTREMA_CONTRACT_VERSION,
    };
}

/**
 * One normalized close payload fragment for extrema + validity metadata.
 * Callers merge into the full close patch used by DB.updateTrade, native ledger, and retries.
 */
function buildNormalizedCloseExtremaPayload(tradeLike = {}, extras = {}) {
    const extrema = buildGrossExtremaCloseFields(tradeLike);
    return {
        ...extrema,
        close_extrema_meta: {
            basis: extrema.extrema_basis,
            unit: extrema.extrema_unit,
            source: extrema.extrema_source,
            contract_version: extrema.extrema_contract_version,
            peak_pnl_validity: extrema.peak_pnl_validity,
            trough_pnl_validity: extrema.trough_pnl_validity,
            includes_accepted_close: tradeLike.extrema_includes_accepted_close ?? null,
            status: tradeLike.extrema_status || null,
            observation_interval: {
                from: tradeLike.entry_date || null,
                to: tradeLike.extrema_source === 'validated_position_ticks' ? tradeLike.extrema_observed_at || null : extras.exit_date || null,
            },
        },
    };
}


function moneyOrUnavailable(value) {
    const num = asFiniteNumber(value);
    return num === null ? 'unavailable' : `₹${num.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

function localeNumberOrFallback(value, fallback = '--', { round = false } = {}) {
    const num = asFiniteNumber(value);
    if (num === null) return fallback;
    return (round ? Math.round(num) : num).toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

function currentPnlValue(tradeLike = {}) {
    return asFiniteNumber(tradeLike.current_pnl);
}

function pnlSummary(trades = []) {
    return trades.reduce((acc, trade) => {
        const pnl = currentPnlValue(trade);
        if (pnl === null) {
            acc.unvalued += 1;
        } else {
            acc.valued += 1;
            acc.total += pnl;
        }
        return acc;
    }, { total: 0, valued: 0, unvalued: 0 });
}

function pnlSummarySuffix(summary) {
    return summary.unvalued > 0 ? ` · ${summary.unvalued} unvalued excluded` : '';
}

function defaultExitReasonForTrade(tradeLike = {}) {
    const pnl = currentPnlValue(tradeLike);
    if (pnl === null) return 'Manual';
    return pnl > 0 ? 'Manual exit' : 'Stop loss';
}

function parsedObject(value) {
    if (value && typeof value === 'object') return value;
    if (typeof value === 'string' && value.trim()) {
        try {
            const parsed = JSON.parse(value);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (_) {
            return {};
        }
    }
    return {};
}

function optionLegQuote(chain = {}, strike, optionType) {
    if (strike === null || strike === undefined || !optionType) return null;
    const strikeKey = String(Math.round(Number(strike)));
    const optKey = String(optionType).toUpperCase();
    const leg = chain?.strikes?.[strikeKey]?.[optKey] || chain?.strikes?.[strike]?.[optKey] || null;
    if (!leg || typeof leg !== 'object') return null;
    const ltp = asFiniteNumber(leg.ltp ?? leg.lastPrice ?? leg.last_price ?? leg.lastTradedPrice);
    const bid = asFiniteNumber(leg.bid ?? leg.bidPrice ?? leg.bestBid ?? leg.best_bid);
    const ask = asFiniteNumber(leg.ask ?? leg.askPrice ?? leg.bestAsk ?? leg.best_ask);
    if (ltp === null && bid === null && ask === null) return null;
    return { ltp, bid, ask };
}

function buildCloseLegQuotes(tradeLike = {}) {
    // Only an explicit request-scoped context selects the accepted close bundle.
    // Missing evidence is unknown; the periodic cache cannot fill its gaps.
    if (Object.prototype.hasOwnProperty.call(tradeLike, 'accepted_paper_close_quote')) {
        const q = tradeLike.accepted_paper_close_quote;
        return q?.close_bundle_complete === true ? parsedObject(q.close_leg_quotes) : {};
    }
    const indexKey = String(tradeLike.index_key || tradeLike.indexKey || 'BNF').toUpperCase() === 'NF' ? 'NF' : 'BNF';
    const chain = indexKey === 'NF'
        ? readNativeJson('getNfChain', {})
        : readNativeJson('getBnfChain', {});
    const legs = {
        sell: optionLegQuote(chain, tradeLike.sell_strike ?? tradeLike.sellStrike, tradeLike.sell_type ?? tradeLike.sellType),
        buy: optionLegQuote(chain, tradeLike.buy_strike ?? tradeLike.buyStrike, tradeLike.buy_type ?? tradeLike.buyType),
        sell2: optionLegQuote(chain, tradeLike.sell_strike2 ?? tradeLike.sellStrike2, tradeLike.sell_type2 ?? tradeLike.sellType2),
        buy2: optionLegQuote(chain, tradeLike.buy_strike2 ?? tradeLike.buyStrike2, tradeLike.buy_type2 ?? tradeLike.buyType2)
    };
    return Object.fromEntries(Object.entries(legs).filter(([, quote]) => quote));
}

function estimateTeacherRoundTripCostBreakdown(tradeLike = {}) {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.computeLiveFriction !== 'function') {
        return {
            friction_cost: null,
            friction_version: 'G2_v1',
            friction_reason: 'NATIVE_FRICTION_BRIDGE_UNAVAILABLE',
            slippage_basis: 'UNAVAILABLE'
        };
    }
    if (Object.prototype.hasOwnProperty.call(tradeLike, 'accepted_paper_close_quote')) {
        const q = tradeLike.accepted_paper_close_quote;
        if (String(q?.trade_id) !== String(tradeLike.id)
            || q?.close_bundle_contract !== 'paper_close_bundle_v1_one_accepted_quote_for_pnl_fees_and_evidence'
            || q?.close_bundle_complete !== true || !Object.keys(parsedObject(q.close_leg_quotes)).length) {
            return { friction_cost: null, net_pnl: null, friction_version: 'G2_v1',
                friction_reason: 'ACCEPTED_CLOSE_BUNDLE_UNAVAILABLE', slippage_basis: 'UNAVAILABLE' };
        }
    }
    const entrySnapshot = parsedObject(tradeLike.entry_snapshot);
    const payload = {
        ...tradeLike,
        entry_snapshot: entrySnapshot,
        lot_size: tradeLike.lot_size ?? tradeLike.lotSize ?? entrySnapshot.lot_size ?? entrySnapshot.lotSize ?? null,
        close_leg_quotes: buildCloseLegQuotes(tradeLike)
    };
    try {
        const raw = NativeBridge.computeLiveFriction(JSON.stringify(payload));
        const parsed = safeParseNB(raw, {});
        if (!parsed || typeof parsed !== 'object') {
            return {
                friction_cost: null,
                friction_version: 'G2_v1',
                friction_reason: 'BAD_NATIVE_FRICTION_RESPONSE',
                slippage_basis: 'UNAVAILABLE'
            };
        }
        return parsed;
    } catch (err) {
        return {
            friction_cost: null,
            friction_version: 'G2_v1',
            friction_reason: `NATIVE_FRICTION_BRIDGE_ERROR:${err?.message || err}`,
            slippage_basis: 'UNAVAILABLE'
        };
    }
}

function estimateTeacherRoundTripCost(tradeLike = {}) {
    const breakdown = estimateTeacherRoundTripCostBreakdown(tradeLike);
    return asFiniteNumber(breakdown.friction_cost);
}

function buildPaperPnlBreakdown(tradeLike = {}) {
    const grossMtm = currentPnlValue(tradeLike);
    const frictionBreakdown = estimateTeacherRoundTripCostBreakdown(tradeLike);
    const estimatedRoundTripCost = asFiniteNumber(frictionBreakdown.friction_cost);
    const nativeNetPnl = asFiniteNumber(frictionBreakdown.net_pnl);
    const netIfClosedNow = grossMtm === null || estimatedRoundTripCost === null
        ? null
        : (nativeNetPnl === null ? Math.round((grossMtm - estimatedRoundTripCost) * 100) / 100 : nativeNetPnl);
    return { grossMtm, estimatedRoundTripCost, netIfClosedNow, frictionBreakdown };
}


/** Batch E: analytical holding horizon in Asia/Kolkata. Does not rewrite trade_mode. */
function deriveHoldingHorizon(tradeLike = {}) {
    const IST = 'Asia/Kolkata';
    const mode = String(tradeLike.trade_mode || tradeLike.tradeMode || '').toLowerCase();
    const status = String(tradeLike.status || '').toUpperCase();
    const entryRaw = tradeLike.entry_date || tradeLike.entry_ts || tradeLike.entryDate || null;
    const exitRaw = tradeLike.exit_date || tradeLike.exit_ts || tradeLike.exitDate || null;
    const sessionDateIst = (raw) => {
        if (!raw) return null;
        try {
            const d = new Date(raw);
            if (Number.isNaN(d.getTime())) {
                const s = String(raw).slice(0, 10);
                return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
            }
            return new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
        } catch (_) { return null; }
    };
    const entryDay = sessionDateIst(entryRaw);
    const exitDay = sessionDateIst(exitRaw);
    let holdingHorizon = 'UNKNOWN';
    if (!exitRaw && (status === 'OPEN' || status === 'ACTIVE' || !status) && entryDay) holdingHorizon = 'OPEN';
    else if (!entryDay || !exitDay) holdingHorizon = 'UNKNOWN';
    else {
        const a = new Date(`${entryDay}T00:00:00+05:30`);
        const b = new Date(`${exitDay}T00:00:00+05:30`);
        const delta = Math.round((b - a) / 86400000);
        if (delta <= 0) holdingHorizon = 'SAME_SESSION';
        else if (delta === 1) holdingHorizon = 'OVERNIGHT';
        else holdingHorizon = 'MULTIDAY';
    }
    const intradayCarried = (mode === 'intraday') && (holdingHorizon === 'OVERNIGHT' || holdingHorizon === 'MULTIDAY');
    return {
        holding_horizon: holdingHorizon,
        trade_mode: tradeLike.trade_mode || tradeLike.tradeMode || null,
        entry_session_date_ist: entryDay,
        exit_session_date_ist: exitDay,
        intraday_carried_beyond_session: intradayCarried,
        data_quality_note: intradayCarried
            ? 'trade_mode=intraday but held beyond entry IST session; do not pool with same-session teacher outcomes'
            : null,
        comparable_for_teacher_pool: holdingHorizon === 'SAME_SESSION'
    };
}



function filterPaperRowsForSameSessionTeacherComparison(rows = []) {
    const kept = [];
    const excluded = { OVERNIGHT: 0, MULTIDAY: 0, OPEN: 0, UNKNOWN: 0, OTHER: 0 };
    for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || typeof row !== 'object') { excluded.OTHER += 1; continue; }
        const meta = deriveHoldingHorizon(row);
        const horizon = meta.holding_horizon || 'UNKNOWN';
        if (meta.comparable_for_teacher_pool === true) {
            kept.push(Object.assign({}, row, { holding_horizon: horizon, comparable_for_teacher_pool: true }));
        } else if (Object.prototype.hasOwnProperty.call(excluded, horizon)) {
            excluded[horizon] += 1;
        } else {
            excluded.OTHER += 1;
        }
    }
    return {
        kept,
        kept_count: kept.length,
        excluded_counts: excluded,
        excluded_total: Object.values(excluded).reduce((a, b) => a + b, 0),
        filter_applied: true,
        rule: 'SAME_SESSION_ONLY',
        note: 'No active Paper-vs-teacher pooling path currently consumes this filter in UI ranking; use when comparison is built.'
    };
}

function buildTeacherLaneStatsFromOutcomes(outcomes = []) {
    const lanes = {
        NF_intraday: { rows: 0, successes: 0, sumR: 0, winRs: [], lossRs: [], capturedSum: 0, capturedCount: 0 },
        NF_swing: { rows: 0, successes: 0, sumR: 0, winRs: [], lossRs: [], capturedSum: 0, capturedCount: 0 },
        BNF_intraday: { rows: 0, successes: 0, sumR: 0, winRs: [], lossRs: [], capturedSum: 0, capturedCount: 0 },
        BNF_swing: { rows: 0, successes: 0, sumR: 0, winRs: [], lossRs: [], capturedSum: 0, capturedCount: 0 }
    };
    const normalizeBool = (value) => {
        if (value === true || value === 1 || value === '1') return true;
        if (value === false || value === 0 || value === '0') return false;
        if (typeof value === 'string') {
            const text = value.trim().toLowerCase();
            if (text === 'true' || text === 'yes') return true;
            if (text === 'false' || text === 'no') return false;
        }
        return null;
    };
    for (const row of Array.isArray(outcomes) ? outcomes : []) {
        if (String(row?.role || 'secondary').toLowerCase() !== 'primary') continue;
        if (String(row?.label_version || '').trim() !== 'teacher_v1') continue;
        const laneKey = String(row?.lane || '').trim();
        const lane = lanes[laneKey];
        if (!lane) continue;
        const r = Number(row?.r_multiple);
        if (!Number.isFinite(r)) continue;
        lane.rows += 1;
        lane.sumR += r;
        if (r > 0) lane.winRs.push(r);
        if (r < 0) lane.lossRs.push(Math.abs(r));
        const success = normalizeBool(row?.is_success);
        if (success === true) lane.successes += 1;
        const captured = Number(row?.captured_pct);
        if (Number.isFinite(captured)) {
            lane.capturedSum += captured;
            lane.capturedCount += 1;
        }
    }
    Object.values(lanes).forEach((lane) => {
        lane.successRatePct = lane.rows > 0 ? (lane.successes / lane.rows) * 100 : 0;
        lane.expectancyR = lane.rows > 0 ? lane.sumR / lane.rows : 0;
        const avgWinR = lane.winRs.length ? lane.winRs.reduce((s, v) => s + v, 0) / lane.winRs.length : 0;
        const avgLossR = lane.lossRs.length ? lane.lossRs.reduce((s, v) => s + v, 0) / lane.lossRs.length : 0;
        lane.breakEvenWinRatePct = (avgWinR > 0 && avgLossR > 0) ? (avgLossR / (avgLossR + avgWinR)) * 100 : 0;
        lane.avgCapturedPct = lane.capturedCount > 0 ? (lane.capturedSum / lane.capturedCount) * 100 : 0;
        lane.worthTrading = lane.rows >= 30 && lane.expectancyR > 0 && lane.successRatePct > lane.breakEvenWinRatePct;
    });
    return lanes;
}

function normalizeDecisionIndex(row = {}) {
    const primary = safeParseNB(row.primary_candidate_json, {});
    const candidate = safeParseNB(row.candidate_json, {});
    const context = safeParseNB(row.context_json, {});
    const raw = String(
        row.index_key ||
        row.index ||
        row.indexKey ||
        row.symbol ||
        row.underlying ||
        row.instrument ||
        primary.index ||
        candidate.index ||
        context.index_key ||
        context.index ||
        ''
    ).toUpperCase();
    if (raw.includes('BNF') || raw.includes('BANKNIFTY')) return 'BNF';
    if (raw.includes('NF') || raw.includes('NIFTY')) return 'NF';
    return 'UNK';
}

function normalizeDecisionMode(row = {}) {
    const primary = safeParseNB(row.primary_candidate_json, {});
    const candidate = safeParseNB(row.candidate_json, {});
    const context = safeParseNB(row.context_json, {});
    const raw = String(
        row.trade_mode ||
        row.tradeMode ||
        row.mode ||
        row.execution_mode ||
        primary.trade_mode ||
        primary.tradeMode ||
        candidate.trade_mode ||
        candidate.tradeMode ||
        context.trade_mode ||
        context.tradeMode ||
        ''
    ).toLowerCase();
    if (raw === 'intraday') return 'intraday';
    if (raw === 'swing') return 'swing';
    const strategy = String(
        row.strategy ||
        row.recommendation_strategy ||
        row.strategy_type ||
        primary.type ||
        candidate.type ||
        ''
    ).toUpperCase();
    if (strategy === 'IRON_CONDOR' || strategy === 'IRON_BUTTERFLY') return 'intraday';
    return 'unknown';
}

function resolveDecisionWon(row = {}) {
    for (const key of ['canonical_won', 'outcome_h2', 'won']) {
        const value = row?.[key];
        if (value === true || value === 1) return 1;
        if (value === false || value === 0) return 0;
        if (typeof value === 'string') {
            const text = value.trim().toLowerCase();
            if (text === 'true' || text === '1' || text === 'yes') return 1;
            if (text === 'false' || text === '0' || text === 'no') return 0;
        }
    }
    return null;
}

function buildMlLaneStats(decisions = []) {
    const lanes = {
        NF_intraday: { index: 'NF', mode: 'intraday', rows: 0, labeled: 0, wins: 0 },
        NF_swing: { index: 'NF', mode: 'swing', rows: 0, labeled: 0, wins: 0 },
        BNF_intraday: { index: 'BNF', mode: 'intraday', rows: 0, labeled: 0, wins: 0 },
        BNF_swing: { index: 'BNF', mode: 'swing', rows: 0, labeled: 0, wins: 0 }
    };
    for (const row of Array.isArray(decisions) ? decisions : []) {
        const primary = safeParseNB(row?.primary_candidate_json, {});
        const candidate = safeParseNB(row?.candidate_json, {});
        const explicitLane = String(row?.lane || primary?.lane || candidate?.lane || '').trim();
        const index = normalizeDecisionIndex(row);
        const mode = normalizeDecisionMode(row);
        const key = lanes[explicitLane] ? explicitLane : `${index}_${mode}`;
        if (!lanes[key]) continue;
        lanes[key].rows += 1;
        const won = resolveDecisionWon(row);
        if (!(won === 0 || won === 1)) continue;
        lanes[key].labeled += 1;
        if (won === 1) lanes[key].wins += 1;
    }
    for (const lane of Object.values(lanes)) {
        lane.winRate = lane.labeled > 0 ? ((lane.wins / lane.labeled) * 100) : null;
    }
    return lanes;
}

function buildMlLaneStatsFromOutcomes(outcomes = [], snapshots = []) {
    const lanes = {
        NF_intraday: { index: 'NF', mode: 'intraday', rows: 0, labeled: 0, wins: 0 },
        NF_swing: { index: 'NF', mode: 'swing', rows: 0, labeled: 0, wins: 0 },
        BNF_intraday: { index: 'BNF', mode: 'intraday', rows: 0, labeled: 0, wins: 0 },
        BNF_swing: { index: 'BNF', mode: 'swing', rows: 0, labeled: 0, wins: 0 }
    };
    const snapshotMap = new Map();
    for (const snap of Array.isArray(snapshots) ? snapshots : []) {
        const id = String(snap?.id || '').trim();
        if (id && !snapshotMap.has(id)) snapshotMap.set(id, snap);
    }

    function resolveOutcomeCandidate(row, snap) {
        const wantedId = String(row?.candidate_id || '').trim();
        if (!snap || !wantedId) return {};
        const primary = safeParseNB(snap.primary_candidate_json, {});
        if (String(primary?.id || '').trim() === wantedId) return primary;

        const ctx = safeParseNB(snap.context_json, {});
        const generated = Array.isArray(ctx?.snapshot_generated_candidates) ? ctx.snapshot_generated_candidates : [];
        const generatedMatch = generated.find(c => String(c?.id || '').trim() === wantedId);
        if (generatedMatch) return generatedMatch;

        const topCandidates = safeParseNB(snap.top_candidates_json, []);
        if (Array.isArray(topCandidates)) {
            const topMatch = topCandidates.find(c => String(c?.id || '').trim() === wantedId);
            if (topMatch) return topMatch;
        }
        return {};
    }

    function resolveOutcomeLaneKey(row, snap) {
        const explicitLane = String(row?.lane || '').trim();
        if (lanes[explicitLane]) return explicitLane;

        const candidate = resolveOutcomeCandidate(row, snap);
        const candidateLane = String(candidate?.lane || '').trim();
        if (lanes[candidateLane]) return candidateLane;

        const directBase = {
            index_key: row?.index_key || candidate?.index || candidate?.index_key,
            trade_mode: row?.trade_mode || candidate?.trade_mode || candidate?.tradeMode,
            strategy_type: row?.strategy_type || candidate?.type || candidate?.strategy_type
        };
        const directKey = `${normalizeDecisionIndex(directBase)}_${normalizeDecisionMode(directBase)}`;
        if (lanes[directKey]) return directKey;

        const primary = safeParseNB(snap?.primary_candidate_json, {});
        const primaryLane = String(primary?.lane || '').trim();
        if (lanes[primaryLane]) return primaryLane;

        const ctx = safeParseNB(snap?.context_json, {});
        const fallbackBase = {
            index_key: primary?.index || primary?.index_key || row?.index_key,
            trade_mode: row?.trade_mode || ctx?.trade_mode || ctx?.tradeMode,
            strategy_type: row?.strategy_type || primary?.type || primary?.strategy_type
        };
        const fallbackKey = `${normalizeDecisionIndex(fallbackBase)}_${normalizeDecisionMode(fallbackBase)}`;
        return lanes[fallbackKey] ? fallbackKey : '';
    }

    for (const row of Array.isArray(outcomes) ? outcomes : []) {
        const outcome = resolveDecisionWon(row);
        if (!(outcome === 0 || outcome === 1)) continue;
        const snapshotId = String(row?.snapshot_id || '').trim();
        const snap = snapshotId ? snapshotMap.get(snapshotId) : null;
        const key = resolveOutcomeLaneKey(row, snap);
        if (!key || !lanes[key]) continue;
        lanes[key].rows += 1;
        lanes[key].labeled += 1;
        if (outcome === 1 || outcome === true) lanes[key].wins += 1;
    }
    for (const lane of Object.values(lanes)) {
        lane.winRate = lane.labeled > 0 ? ((lane.wins / lane.labeled) * 100) : null;
    }
    return lanes;
}

function topCounterEntries(counter, limit = 3) {
    if (!counter || typeof counter !== 'object') return [];
    return Object.entries(counter)
        .filter(([, value]) => Number(value) > 0)
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, limit);
}

function buildCandidatePipelineDiagnostics(brain = {}, snapshots = []) {
    const latestSnapshot = Array.isArray(snapshots) && snapshots.length > 0 ? snapshots[0] : null;
    const ctx = safeParseNB(latestSnapshot?.context_json, {});
    const liveStats = safeParseNB(brain?.candidate_stats, brain?.candidate_stats || {});
    const trace = safeParseNB(ctx?.candidate_generation_trace, ctx?.candidate_generation_trace || {});
    const rejectedStats = safeParseNB(ctx?.snapshot_rejected_candidate_stats, ctx?.snapshot_rejected_candidate_stats || {});
    const skipReason = safeParseNB(ctx?.snapshot_generation_skip_reason, ctx?.snapshot_generation_skip_reason || {});
    const skipReasons = Array.isArray(ctx?.snapshot_generation_skip_reasons) ? ctx.snapshot_generation_skip_reasons : [];
    const snapshotGenerated = Array.isArray(ctx?.snapshot_generated_candidates) ? ctx.snapshot_generated_candidates : [];
    const snapshotWatchlist = Array.isArray(ctx?.snapshot_watchlist) ? ctx.snapshot_watchlist : [];
    const latestPoll = safeParseNB(ctx?.snapshot_latest_poll, ctx?.snapshot_latest_poll || {});
    const byIndex = safeParseNB(trace?.by_index, trace?.by_index || {});

    // G3/R2: one source per display. When a saved snapshot is loaded, every counter below comes from that
    // snapshot's own evidence; live brain values are reported separately (liveDiagnostics), never blended in.
    const fromSnapshot = Boolean(latestSnapshot);
    const liveGenerated = Array.isArray(brain?.generated_candidates) ? brain.generated_candidates.length : 0;
    const liveWatchlist = Array.isArray(brain?.watchlist) ? brain.watchlist.length : 0;
    const generatedCount = fromSnapshot ? snapshotGenerated.length : liveGenerated;
    const watchlistCount = fromSnapshot ? snapshotWatchlist.length : liveWatchlist;
    const rejectedCount = fromSnapshot
        ? Number(rejectedStats?.total || 0)
        : (Number.isFinite(liveStats?.rejected) ? Number(liveStats.rejected) : 0);
    const acceptedTrace = Number.isFinite(trace?.accepted_count) ? Number(trace.accepted_count) : (fromSnapshot ? 0 : Number(liveStats?.total || 0));
    const rejectedTrace = Number.isFinite(trace?.rejected_count) ? Number(trace.rejected_count) : rejectedCount;

    const stageEntries = topCounterEntries(rejectedStats?.by_stage, 4);
    const reasonEntries = topCounterEntries(rejectedStats?.by_reason, 4);
    const indexSummaries = ['BNF', 'NF'].map(indexKey => {
        const row = byIndex?.[indexKey];
        const stats = row?.attempt_stats || {};
        if (!row || (!Number(stats.total) && !Number(stats.accepted) && !Number(stats.rejected))) return null;
        return {
            index: indexKey,
            total: Number(stats.total || 0),
            accepted: Number(stats.accepted || 0),
            rejected: Number(stats.rejected || 0)
        };
    }).filter(Boolean);

    // G3: per-index authority menu (index_direction_v1) is separate from the retired legacy generator, whose
    // rejection waterfall is still recorded as evidence only. Counted by construction identity, which survives
    // even older compacted snapshots (id suffix) as well as the G1 lineage field.
    const isAuthorityCandidate = (c) => !!c && (c.constructionVersion === 'index_construction_v1'
        || /_index_construction_v1$/.test(String(c.id || c.candidate_id || '')));
    const countByIndex = (rows) => {
        const out = { NF: 0, BNF: 0 };
        (Array.isArray(rows) ? rows : []).forEach(c => {
            if (!isAuthorityCandidate(c)) return;
            const ix = String(c.index || c.index_key || '').toUpperCase();
            if (ix === 'NF' || ix === 'BNF') out[ix] += 1;
        });
        return out;
    };
    const authorityRecord = safeParseNB(ctx?.snapshot_index_authority_primary, ctx?.snapshot_index_authority_primary || {});
    const liveAuthority = String(brain?.direction_authority?.active || '') === 'index_direction_v1';
    const liveMenu = { NF: 0, BNF: 0 };
    if (brain?.candidates_by_index && typeof brain.candidates_by_index === 'object') {
        ['NF', 'BNF'].forEach(ix => { liveMenu[ix] = (brain.candidates_by_index[ix] || []).length; });
    }
    const authorityLatest = fromSnapshot ? countByIndex(snapshotGenerated) : liveMenu;
    const authorityDay = { NF: 0, BNF: 0 };
    let authoritySnapshotCount = 0;
    (Array.isArray(snapshots) ? snapshots : []).forEach(row => {
        const c = safeParseNB(row?.context_json, {});
        const n = countByIndex(Array.isArray(c?.snapshot_generated_candidates) ? c.snapshot_generated_candidates : []);
        const rec = safeParseNB(c?.snapshot_index_authority_primary, c?.snapshot_index_authority_primary || {});
        if (n.NF + n.BNF > 0 || rec?.record_schema) authoritySnapshotCount += 1;
        authorityDay.NF += n.NF; authorityDay.BNF += n.BNF;
    });
    const liveAuthorityActive = liveAuthority || liveMenu.NF + liveMenu.BNF > 0;
    // Authority status comes from the SAME source as the counters it labels.
    const authorityActive = fromSnapshot
        ? (Boolean(authorityRecord?.record_schema) || authoritySnapshotCount > 0 || authorityLatest.NF + authorityLatest.BNF > 0)
        : liveAuthorityActive;
    const liveHasData = liveAuthorityActive || liveGenerated > 0 || liveWatchlist > 0;
    const liveDiagnostics = fromSnapshot && liveHasData
        ? { authorityActive: liveAuthorityActive, menu: liveMenu, watchlistCount: liveWatchlist, generatedCount: liveGenerated }
        : null;
    // In authority mode the watchlist IS the authority construction list (result.watchlist is replaced by the
    // constructed candidates), so it is never presented as a legacy counter. Legacy evidence = the retained
    // legacy rejection stats / generation trace only.
    const legacyEvidence = {
        rejected: rejectedCount,
        traceAccepted: acceptedTrace,
        traceRejected: rejectedTrace,
        present: rejectedCount > 0 || acceptedTrace > 0 || rejectedTrace > 0 || stageEntries.length > 0
    };

    return {
        source: latestSnapshot ? 'latest_saved_snapshot' : 'live_brain_result',
        authorityActive,
        authorityLatest,
        authorityDay,
        authoritySnapshotCount,
        liveDiagnostics,
        legacyEvidence,
        loadedSnapshotCount: Array.isArray(snapshots) ? snapshots.length : 0,
        generatedCount,
        watchlistCount,
        rejectedCount,
        acceptedTrace,
        rejectedTrace,
        latestPollTime: latestPoll?.t || latestPoll?.time || latestSnapshot?.poll_ts || '',
        stageEntries,
        reasonEntries,
        indexSummaries,
        skipReason: skipReason?.detail || '',
        skipReasonCode: skipReason?.reason_code || '',
        skipReasons
    };
}

function refreshBrainData(snapshot = null) {
    const snap = renderSnapshot(snapshot);
    if (nativeBridge() || snap) {
        const serviceStatus = snap?.serviceStatus || readNativeJson('getServiceStatus', {});
        const latestPoll = snap?.latestPoll || latestPollData(snap);
        const pollHistory = snap?.pollHistory || readNativeJson('getPollHistory', []);
        const baseline = snap?.baseline || readNativeJson('getBaseline', {});
        if (!todayNativeSessionActive(serviceStatus, latestPoll, pollHistory, baseline) && !serviceStatus.running) {
            clearSessionDerivedState();
            return bd;
        }
    }
    adoptBrainResult(getBrainData(snap));
    return bd;
}

function applyBrainRangeSigma(brainResult) {
    const sigma = brainResult?.regime?.sigma ?? brainResult?.marketPhase?.sigma ?? null;
    const n = Number(sigma);
    if (Number.isFinite(n)) STATE.rangeSigma = Number(n.toFixed(2));
}

function pullNativeState() {
    if (!nativeBridge()) return {};
    const status = readNativeJson('getServiceStatus', {});
    const pollHistory = readNativeJson('getPollHistory', []);
    const latestPoll = latestPollData({ latestPoll: readNativeJson('getLatestPoll', {}) });
    const baseline = readNativeJson('getBaseline', {});
    if (!todayNativeSessionActive(status, latestPoll, pollHistory, baseline) && !status.running) {
        clearSessionDerivedState();
        return { status, pollHistory: [], latestPoll: {}, brainResult: {} };
    }
    const brainResult = readNativeJson('getBrainResult', {});

    if (Array.isArray(pollHistory)) {
        STATE.pollHistory = pollHistory;
        const nativePolls = Number.isFinite(status.polls) ? status.polls : 0;
        STATE.pollCount = Math.max(nativePolls, pollHistory.length, STATE.pollCount || 0);
    } else if (status.polls) {
        STATE.pollCount = Math.max(status.polls, STATE.pollCount || 0);
    }
    if (latestPoll && Object.keys(latestPoll).length) {
        STATE.live = latestPoll;
    }
    adoptBrainResult(brainResult);
    return { status, pollHistory, latestPoll, brainResult };
}

function startNativePollWatchdog() {
    if (STATE._nativePollWatchdog) clearInterval(STATE._nativePollWatchdog);
    STATE._nativePollStartedAt = Date.now();
    STATE._nativePollWatchdog = setInterval(() => {
        try {
            const snapshot = pullNativeState();
            const mlAutoRefreshed = maybeAutoRefreshMlStatus(snapshot.status);
            renderFooter();
            const hasPoll = snapshot.latestPoll && Object.keys(snapshot.latestPoll).length;
            if (mlAutoRefreshed || hasPoll || STATE.pollCount > 0) {
                renderAll();
                return;
            }
            const elapsedSec = Math.floor((Date.now() - (STATE._nativePollStartedAt || Date.now())) / 1000);
            if (elapsedSec >= 90) {
                const statusEl = document.getElementById('status');
                const nativeStatus = snapshot.status || {};
                if (statusEl) {
                    statusEl.textContent = `Service running, waiting for first poll (${elapsedSec}s). Check Logs if this continues. Polls: ${nativeStatus.polls || 0}`;
                }
            }
        } catch (e) {
            console.warn('[watchdog] native poll pull failed:', e.message);
        }
    }, 10000);
}

// collectBaselineFromForm — lifted from former initialFetch.
// Reads morning input fields and assembles the baseline JSON for Kotlin.
function collectBaselineFromForm(parsedMorningInputs = null) {
    const get = (id) => {
        const el = document.getElementById(id);
        return el ? el.value : '';
    };
    const parsedInputs = parsedMorningInputs || collectStrictNumericInputs(MORNING_NUMERIC_FIELDS);
    if (parsedInputs.errors.length) throw new Error(parsedInputs.errors.join('; '));
    const inputValidation = buildMorningInputValidation(parsedInputs);
    const num = (key) => parsedInputs.values[key];
    let latestPoll = {};
    try {
        latestPoll = safeParseNB(
            (typeof NativeBridge !== 'undefined' && NativeBridge.getLatestPoll) ? NativeBridge.getLatestPoll() : null,
            {}
        );
    } catch (e) {
        latestPoll = {};
    }
    let eveningClose = null;
    try {
        eveningClose = JSON.parse(localStorage.getItem('mr2_evening_close') || 'null');
    } catch (e) {
        eveningClose = null;
    }
    const ecBnf = eveningClose && eveningClose.bnfSpot ? eveningClose.bnfSpot : 0;
    const ecNf = eveningClose && eveningClose.nfSpot ? eveningClose.nfSpot : 0;
    const ecVix = eveningClose && eveningClose.vix ? eveningClose.vix : 0;
    return {
        date: API.todayIST(),
        bnfSpot: parseFloat(latestPoll.bnfSpot ?? latestPoll.bnf ?? ecBnf ?? 0) || 0,
        nfSpot: parseFloat(latestPoll.nfSpot ?? latestPoll.nf ?? ecNf ?? 0) || 0,
        vix: parseFloat(latestPoll.vix ?? ecVix ?? 0) || 0,
        bnfCallWall: parseFloat(latestPoll.bnfCallWall ?? latestPoll.cw ?? 0) || 0,
        bnfPutWall: parseFloat(latestPoll.bnfPutWall ?? latestPoll.pw ?? 0) || 0,
        fiiCash: num('fiiCash'),
        fiiShortPct: num('fiiShortPct'),
        fiiIdxFut: num('fiiIdxFut'),
        fiiStkFut: num('fiiStkFut'),
        diiCash: num('diiCash'),
        dowClose: num('dowClose'),
        crudeSettle: num('crudeSettle'),
        giftSpot: num('giftSpot'),
        upstoxBias: get('in-upstox-bias'),
        inputValidation,
        rawManualInputs: inputValidation.raw,
        eveningClose: eveningClose || undefined,
    };
}


function initAudio() {
    if (!STATE.audioCtx) {
        STATE.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    // Resume if suspended (autoplay policy)
    if (STATE.audioCtx.state === 'suspended') STATE.audioCtx.resume();
}

function playTone(freq, startTime, duration, volume = 0.08) {
    const ctx = STATE.audioCtx;
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, startTime);
    gain.gain.setValueAtTime(volume, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.05);
}

function playSound(type) {
    initAudio();
    const ctx = STATE.audioCtx;
    if (!ctx) return;
    const now = ctx.currentTime;

    switch (type) {
        case 'routine':
            // Soft single ding — like a Slack notification
            playTone(880, now, 0.12, 0.05);
            break;
        case 'important':
            // Two-tone ascending chime — opportunity detected
            playTone(660, now, 0.15, 0.08);
            playTone(880, now + 0.18, 0.2, 0.08);
            break;
        case 'urgent':
            // Three-tone ascending — exit signal
            playTone(587, now, 0.12, 0.1);
            playTone(740, now + 0.15, 0.12, 0.1);
            playTone(988, now + 0.3, 0.25, 0.12);
            break;
        case 'entry':
            // Warm two-tone — 3/3 alignment detected
            playTone(523, now, 0.2, 0.1);
            playTone(784, now + 0.25, 0.3, 0.1);
            break;
    }
}


// ═══════════════════════════════════════════════════════════════
// BIAS ENGINE — Direction from morning inputs + live chain data
// ═══════════════════════════════════════════════════════════════



// ═══════════════════════════════════════════════════════════════
// INSTITUTIONAL REGIME CLASSIFIER — Phase 7
// Uses FII Cash, DII Cash, FII Idx Fut, FII Stk Fut to classify
// market regime. This does NOT add bias votes — it adds CONFIDENCE
// to existing forces. Premium is king; this tells us how safely.
// ═══════════════════════════════════════════════════════════════



// ═══════════════════════════════════════════════════════════════
// FORCE ALIGNMENT ENGINE — The heart of v2
// ═══════════════════════════════════════════════════════════════






// ═══════════════════════════════════════════════════════════════
// DIRECTION INTELLIGENCE — v1 knowledge carried forward
// ═══════════════════════════════════════════════════════════════

// 3. Contrarian PCR Flag — extreme readings = reversal warning

// 3b. Dynamic Institutional PCR — context-aware, 3 phases
// Phase A (9:15→2PM): PCR level + VIX + gap → context
// Phase B (2PM→3:15PM): + live OI delta vs 2PM baseline → transitional
// Phase C (3:15PM+): merged into positioning signal

// 4. FII Short% 3-Session Trend Tracker

// 7. Adversarial Control Index — who controls your open position?

// ═══ WALL DRIFT MONITOR — detects when OI wall moves away from your sell strike ═══
// Walls are institutional defense lines. If the wall retreats, your sell strike is exposed.
// Entry wall saved in trade.entry_snapshot. Current wall from live chain.


// ═══════════════════════════════════════════════════════════════
// AFTERNOON POSITIONING SYSTEM — Detect institutional last-hour moves
// ═══════════════════════════════════════════════════════════════

// Build snapshot data from current state (used for morning, 2pm, 3:15pm)

// Heavy afternoon fetch — full chains + breadth (same as morning)

// Compare 2PM vs 3:15PM snapshots → detect positioning

// ═══ GLOBAL DIRECTION BOOST — Dow, Crude, GIFT direction agreement ═══

// Validate yesterday's signal against today's gap

// renderPositioning retired with afternoon positioning (2.6.66)



// ═══════════════════════════════════════════════════════════════
// CANDIDATE GENERATION
// ═══════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════
// VARSITY STRATEGY FILTER — Market condition → Strategy type
// This is the FIRST decision. Premium is king, Varsity picks
// which premium side to be on. Then we find the best strike.
// Iron Butterfly ALWAYS blocked for ₹1.1L account.
// ═══════════════════════════════════════════════════════════════


// ═══ RANGE DETECTION — "Is the gap move done?" (b68) ═══
// If last 3 polls (15 min) show spot within ±0.3σ, market is range-bound.
// This is the signal to switch from directional to non-directional strategies.

// ═══ MARKET PHASE DETECTION — "What is the market doing RIGHT NOW?" (b89) ═══
// Combines gap info, range detection, time of day, and spot momentum
// Returns phase label + strategy hint for Trade tab GO banner

// ═══════════════════════════════════════════════════════════════
// WALL PROXIMITY + GAMMA RISK — Premium safety scores
// Wall = institutional bodyguards on your sell strike
// Gamma = how fast your premium can turn against you
// ═══════════════════════════════════════════════════════════════



// ═══ CONTEXT SCORE — Varsity rules as invisible ranking penalties ═══
// Negative = penalty (candidate drops). Positive = bonus (candidate rises). Zero = neutral.
// All dynamic from live data. tradeMode switches behavior.

// ═══ CHAIN DELTA — use Upstox per-strike delta (includes IV smile) instead of flat ATM IV ═══
// Falls back to BS.delta if chain delta unavailable (Upstox didn't provide greeks)

// Read ANY greek at an exact chain strike. Falls back to BS computation if chain value is null.





// ═══════════════════════════════════════════════════════════════
// CANDIDATE RANKING — Force-first, then EV/risk quality
// ═══════════════════════════════════════════════════════════════

// Dynamic peak cash — what actually leaves your account to enter (buy leg first)
function candidateLegCount(c) {
    if (Array.isArray(c?.legs)) return c.legs.length;
    if (Number.isFinite(Number(c?.legCount))) return Number(c.legCount);
    if (Number.isFinite(Number(c?.legs))) return Number(c.legs);
    return 0;
}

function peakCash(c) {
    const buyLeg = (c.buyLTP || 0) + (candidateLegCount(c) === 4 ? (c.buyLTP2 || 0) : 0);
    return Math.round(buyLeg * (c.lotSize || 30));
}

function numericField(obj, ...keys) {
    if (!obj || typeof obj !== 'object') return null;
    for (const key of keys) {
        const value = key.split('.').reduce((acc, part) => (acc && acc[part] !== undefined ? acc[part] : undefined), obj);
        const num = Number(value);
        if (Number.isFinite(num) && num > 0) return num;
    }
    return null;
}

function realMarginValue(c) {
    return numericField(
        c,
        'realMargin',
        'real_margin',
        'upstoxFinalMargin',
        'upstox_final_margin',
        'upstoxRequiredMargin',
        'upstox_required_margin',
        'marginQuote.final_margin',
        'marginQuote.required_margin',
        'entry_snapshot.margin_quote.real_margin',
        'entry_snapshot.margin_quote.upstox_final_margin',
        'entry_snapshot.margin_quote.upstox_required_margin'
    );
}

function marginDisplay(c) {
    const real = realMarginValue(c);
    if (real) {
        const required = numericField(c, 'upstoxRequiredMargin', 'upstox_required_margin', 'marginQuote.required_margin');
        const detail = required && Math.abs(required - real) >= 1
            ? ` <span style="font-size:9px;color:var(--text-muted)">(Upstox final; req ₹${Math.round(required).toLocaleString()})</span>`
            : ' <span style="font-size:9px;color:var(--green)">(Upstox final)</span>';
        return { value: Math.round(real), label: detail, source: 'UPSTOX' };
    }
    return {
        value: Math.round(estimateBrokerMargin(c) || 0),
        label: candidateLegCount(c) === 4 ? ' <span style="font-size:9px;color:var(--warn)">(est. SPAN)</span>' : '',
        source: 'ESTIMATE'
    };
}

// b91: Broker margin estimate — real SPAN margin, not just maxLoss
// 2-leg spreads: margin ≈ maxLoss (spread benefit applies)
// 4-leg IC/IB: SPAN on 2 short legs, ~90% after spread benefit from long legs
function estimateBrokerMargin(c) {
    if (candidateLegCount(c) === 4) {
        // IC/IB = defined risk spread. Broker charges ~maxLoss, not naked short.
        // Buffer 1.3x for slippage + exchange margin rounding
        return Math.round((c.maxLoss || 0) * 1.3);
    }
    // 2-leg defined-risk spread: margin ≈ maxLoss
    return c.maxLoss;
}

// b92: Same estimate for OPEN TRADES (different field names: strategy_type, index_key, max_loss)
function estimateTradeMargin(t) {
    const is4Leg = t.strategy_type === 'IRON_CONDOR' || t.strategy_type === 'IRON_BUTTERFLY';
    if (is4Leg) {
        return Math.round((t.max_loss || 0) * 1.3);
    }
    return t.max_loss || 0;
}

// ═══ TRANSACTION COST ESTIMATOR — real-world cost per trade (STT + brokerage + slippage) ═══
// Candidate scoring and safety decisions are owned by native brain.
// ═══════════════════════════════════════════════════════════════
// WATCH LOOP — Single continuous loop, σ-filtered
// ═══════════════════════════════════════════════════════════════

async function initialFetch() {
    // F.2 reduced: read form fields, push baseline to Kotlin, trigger render.
    // All chain fetching now done by Kotlin service.
    try {
        const baseline = collectBaselineFromForm();  // reads input fields
        if (typeof NativeBridge !== 'undefined' && NativeBridge.setBaseline) {
            NativeBridge.setBaseline(JSON.stringify(baseline));
        }
        renderAll();
    } catch (e) {
        console.error('initialFetch failed:', e);
        STATE.brainError = e.message;
    }
}






// ═══════════════════════════════════════════════════════════════
// NOTIFICATION MANAGER
// ═══════════════════════════════════════════════════════════════

async function sendNotification(title, body, type) {
    if (!String(type || '').startsWith('ops_')) {
        console.warn('sendNotification blocked for non-operational type', type);
        return;
    }
    const opsType = String(type || '').replace(/^ops_/, '') || 'routine';

    // Play sound
    playSound(opsType);

    // Native APK notification (if running in APK)
    if (window.NativeBridge && window.NativeBridge.isNative()) {
        try { window.NativeBridge.sendNotification(title, body, type); } catch(e) {}
    }
    // PWA notification fallback
    else if ('Notification' in window && Notification.permission === 'granted') {
        try {
            new Notification(title, {
                body,
                icon: '/favicon.ico',
                tag: opsType + '_' + Date.now(),
                vibrate: opsType === 'urgent' ? [200, 100, 200] : [200],
                silent: false
            });
        } catch (e) { /* mobile may block this */ }
    }

    // Log to UI
    addNotificationLog(title, body, opsType);
}

function addNotificationLog(title, body, type) {
    const log = document.getElementById('notif-log');
    if (!log) return;
    const time = API.istNow();
    const colors = { routine: '#64748b', important: '#f59e0b', urgent: '#ef4444', entry: '#00d4aa' };
    const div = document.createElement('div');
    div.className = 'notif-entry';
    div.style.borderLeft = `3px solid ${colors[type] || '#64748b'}`;
    div.innerHTML = `<span class="notif-time">${time}</span> <strong>${title}</strong><br><span class="notif-body">${body}</span>`;
    log.prepend(div);
    // Keep last 20
    while (log.children.length > 20) log.removeChild(log.lastChild);
}


// ═══════════════════════════════════════════════════════════════
// LOOP CONTROL
// ═══════════════════════════════════════════════════════════════

function startWatchLoop() {
    // F.2 reduced: delegate to Kotlin service.
    if (typeof NativeBridge !== 'undefined' && NativeBridge.startMarketService) {
        NativeBridge.startMarketService();
    }
    STATE.isWatching = true;
    pullNativeState();
    startNativePollWatchdog();
    renderAll();
}


function stopWatchLoop() {
    // F.2 reduced: delegate to Kotlin service.
    if (typeof NativeBridge !== 'undefined' && NativeBridge.stopMarketService) {
        NativeBridge.stopMarketService();
    }
    renderAll();
}


// ═══ b99: NATIVE BRIDGE SYNC — push app state to Kotlin for background polling ═══
// Without these calls, Kotlin service has no token, no baseline, no trades.

// Also sync from Kotlin when app resumes from background
// Kotlin pushes latest polls via evaluateJavascript → window.syncFromNative(data)
window.syncFromNative = function(dataJson) {
    try {
        const data = typeof dataJson === 'string' ? JSON.parse(dataJson) : dataJson;

        // The Android service now sends POLL_TICK as a lightweight wake-up signal.
        // When no payload is attached, pull the current native snapshot directly.
        if (!data || typeof data !== 'object') {
            const snapshot = pullNativeState();
            try {
                updateWatchStatusHint(snapshot.status || {});
                adoptPositionTickTracking(snapshot.status || {});
            } catch (e) {
                console.warn('[syncFromNative] watch-status refresh failed:', e.message);
            }
            reconcileNativeSessionUi(snapshot);
            renderAll();
            return;
        }

        // R8: POSITION_MARK_TICK Intent extra "data" carries tracking_complete.
        if (data.position_mark_tick === true) {
            adoptPositionTickTracking(data);
            const snapshot = pullNativeState();
            try {
                updateWatchStatusHint(snapshot.status || {});
                adoptPositionTickTracking(snapshot.status || {});
            } catch (e) {
                console.warn('[syncFromNative] mark-tick refresh failed:', e.message);
            }
            reconcileNativeSessionUi(snapshot);
            renderAll();
            return;
        }

        // Poll history — Kotlin is the source of truth for today's session.
        if (data.pollHistory && Array.isArray(data.pollHistory)) {
            STATE.pollHistory = data.pollHistory;
            STATE.pollCount = data.pollHistory.length;
        }
        // Kotlin may send a separate pollCount; never add a restored base across days.
        if (Object.prototype.hasOwnProperty.call(data, 'pollCount') && !data.pollHistory) {
            STATE.pollCount = data.pollCount;
        }

        // Phase 4: Full brain result from Kotlin
        if (data.brainResult) {
            adoptBrainResult(data.brainResult);
            STATE._nativeBrainAlerts = data.brainResult.alerts || [];

            // Effective bias from Kotlin brain
            const eb = data.brainResult.effective_bias;
            if (eb && eb.bias) {
                STATE.effectiveBias = {
                    bias: eb.bias, strength: eb.strength || '',
                    net: eb.net, morning_weight: eb.morning_weight,
                    drift_reasons: eb.drift_reasons || [],
                    label: `${eb.strength ? eb.strength + ' ' : ''}${eb.bias}`
                };
            }
        }
        try {
            updateWatchStatusHint(safeParseNB(NativeBridge.getServiceStatus?.(), {}));
        } catch (e) {
            console.warn('[syncFromNative] watch-status refresh failed:', e.message);
        }

        // Phase 3: Use brain-generated candidates if available (b114)
        if (data.brainResult?.generated_candidates?.length > 0) {
            const brainCands = data.brainResult.generated_candidates;
            const curatedWatchlist = Array.isArray(data.brainResult.watchlist) ? data.brainResult.watchlist : [];
            STATE.candidates = brainCands.slice();
            bd.generated_candidates = brainCands.slice();
            bd.watchlist = curatedWatchlist.slice();
            STATE.watchlist = curatedWatchlist.slice();
            STATE._lastCandidateBias = bd.effective_bias?.bias || bd.morningBias?.bias;
        }

        // Legacy fallback only. In normal native mode, brainResult.watchlist is authoritative.
        if (!data.brainResult && data.candidates && Array.isArray(data.candidates) && data.candidates.length > 0) {
            STATE.candidates = data.candidates;
            STATE.watchlist = data.candidates.slice(0, 6);
            STATE._lastCandidateBias = bd.effective_bias?.bias || bd.morningBias?.bias;
        }

        // Phase 4: Live spots from Kotlin
        if (data.spots) {
            // Removed dead no-op mutation of parsed latest poll object.
            // Native state is rendered via pullNativeState()/latestPollData().
            // Update header display
            const bnfEl = document.querySelector('.spot-bnf, [data-spot="bnf"]');
            const nfEl = document.querySelector('.spot-nf, [data-spot="nf"]');
            const vixEl = document.querySelector('.spot-vix, [data-spot="vix"]');
        }

        // Commands native has not acknowledged (a failed commit, a busy ledger) are re-sent on every poll tick, bounded per id
        try { retryPendingNativeOpenCommands(); } catch (_) { /* never breaks the render */ }

        // Phase 4: Updated trade P&L from Kotlin
        if (data.openTrades && Array.isArray(data.openTrades)) {
            const openTrades = currentOpenTrades();
            const validated = readValidatedExtrema(data.openTrades);
            let changed = false;
            for (const nt of data.openTrades) {
                const idx = openTrades.findIndex(t => String(t.id) === String(nt.id));
                if (idx >= 0) {
                    openTrades[idx] = {
                        ...openTrades[idx],
                        ...nt,
                        // Preserve best local gross peak/trough (null = unknown, not fabricated 0).
                        peak_pnl: mergeGrossPeak(openTrades[idx].peak_pnl, nt.peak_pnl),
                        trough_pnl: mergeGrossTrough(openTrades[idx].trough_pnl, nt.trough_pnl)
                    };
                    if (openTrades[idx].paper) openTrades[idx] = withValidatedExtrema(openTrades[idx], validated[String(nt.id)]);
                    changed = true;
                } else {
                    openTrades.push(nt.paper ? withValidatedExtrema(nt, validated[String(nt.id)]) : nt);
                    changed = true;
                }
            }
            if (changed) {
                STATE.openTrades = openTrades;
            }
        }

        reconcileNativeSessionUi();
        renderAll();
    } catch(e) {
        console.warn('[b108] syncFromNative error:', e.message);
    }
};

// ═══ TRADE MODE TOGGLE — Intraday vs Swing ═══
function toggleTradeMode() {
    STATE.tradeMode = STATE.tradeMode === 'swing' ? 'intraday' : 'swing';
    noteBrainRefreshRequested(`mode:${STATE.tradeMode}`);
    if (typeof NativeBridge !== 'undefined' && NativeBridge.setTradeMode) {
        NativeBridge.setTradeMode(STATE.tradeMode);
    }
    if (typeof NativeBridge !== 'undefined' && NativeBridge.requestImmediatePoll) {
        NativeBridge.requestImmediatePoll();
    }
    // Persist mode
    const currentTheme = document.body.classList.contains('dark') ? 'dark' : 'light';
    setLocalTradeMode(STATE.tradeMode, true);
    persistSettingsPatch({ theme: currentTheme, tradeMode: STATE.tradeMode, tradeModeExplicit: true });
    addNotificationLog('Mode Switch', `Switched to ${STATE.tradeMode.toUpperCase()} mode. Waiting for native brain refresh.`, 'info');
    renderWatchlist();
    renderFooter();
}

// ═══ RESCAN STRATEGIES — request native brain refresh ═══
async function rescanStrategies() {
    // F.2 reduced: brain.py generates candidates inside analyze().
    // Ask Kotlin for a fresh poll/brain cycle, then re-render current state.
    try {
        noteBrainRefreshRequested(`rescan:${STATE.tradeMode}`);
        if (typeof NativeBridge !== 'undefined' && NativeBridge.requestImmediatePoll) {
            NativeBridge.requestImmediatePoll();
        }
        renderAll();
    } catch (e) {
        console.error('rescanStrategies render failed:', e);
    }
}



// ═══════════════════════════════════════════════════════════════
// TRADE MANAGEMENT
// ═══════════════════════════════════════════════════════════════

// ═══ PAPER TEST CAPACITY — operational capacity, not a brain-policy gate ═══
const PAPER_TRADE_LIMIT_PER_INDEX = 5;

function paperTradeCapacity(indexKey) {
    const paperCount = currentOpenTrades().filter(t => (
        (t.paper === true || String(t.execution_mode || '').toLowerCase() === 'paper')
        && String(t.index_key || '').toUpperCase() === String(indexKey || '').toUpperCase()
    )).length;
    return {
        count: paperCount,
        limit: PAPER_TRADE_LIMIT_PER_INDEX,
        available: paperCount < PAPER_TRADE_LIMIT_PER_INDEX,
    };
}

function canPaperTrade(indexKey) {
    return paperTradeCapacity(indexKey).available;
}

// A candidate can be structurally entry-ready yet still be excluded by the
// final brain verdict (daily STOP, PC2 abstention, or a different final
// primary). Keep the UI and every entry path bound to that final authority.
function finalEntryAuthorization(candidate) {
    const freshness = brainFreshnessStatus();
    if (!freshness.fresh) {
        return { allowed: false, reason: freshness.reason };
    }
    const verdict = bd?.verdict || {};
    const gate = verdict.decision_gate || {};
    const action = String(verdict.action || '').toUpperCase();
    const gateState = String(gate.state || '').toUpperCase();
    if (gateState === 'PER_INDEX_AUTHORITY') {
        return indexAuthorityEntryAuthorization(candidate, bd);
    }
    const actionable = gateState === 'ACTIONABLE'
        && (action === 'BUY PREMIUM' || action === 'SELL PREMIUM');
    if (!actionable) {
        return {
            allowed: false,
            reason: gate.reason || verdict.reasoning || 'Final brain verdict is not actionable',
        };
    }
    const primaryId = verdict.execution_candidate_id
        ?? bd?.pc2_paper_primary?.pc2_primary_candidate_id;
    if (primaryId == null || String(primaryId) === '') {
        return { allowed: false, reason: 'Final verdict has no executable candidate' };
    }
    if (String(candidate?.id) !== String(primaryId)) {
        return { allowed: false, reason: 'A different candidate is the final brain selection' };
    }
    if (candidate?.entryEligible !== true) {
        return { allowed: false, reason: 'Candidate is monitor-only under backend entry rules' };
    }
    const readiness = candidate?.executionReadiness || {};
    if (readiness.ready !== true && candidate?.executionReady !== true) {
        return { allowed: false, reason: 'Execution readiness is not confirmed' };
    }
    return { allowed: true, reason: '' };
}

// Paper TEST deliberately does not require the final real-entry authority.
// It must still refuse a record that cannot have a meaningful entry/exit label.
function normalizePaperIndexKey(raw) {
    const text = String(raw || '').trim().toUpperCase();
    if (text === 'NF' || text === 'NIFTY' || text === 'NIFTY 50') return 'NF';
    if (text === 'BNF' || text === 'BANKNIFTY' || text === 'NIFTY BANK') return 'BNF';
    return null; // never invent NF/BNF
}

function parsePositiveIntegralLotJs(raw) {
    if (raw === null || raw === undefined || raw === '') {
        return { status: 'field_absent', value: null, error: null, raw: null };
    }
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n)) {
        return { status: 'field_present_but_invalid', value: null, error: 'malformed_lot', raw };
    }
    if (n <= 0) {
        return { status: 'field_present_but_invalid', value: null, error: 'non_positive_lot', raw };
    }
    if (Math.abs(n - Math.round(n)) > 1e-9) {
        return { status: 'field_present_but_invalid', value: null, error: 'fractional_lot', raw };
    }
    const iv = Math.round(n);
    if (iv <= 0) {
        return { status: 'field_present_but_invalid', value: null, error: 'non_positive_lot', raw };
    }
    return { status: 'field_present', value: iv, error: null, raw };
}

function paperContractIdentityGate(candidate) {
    const reasons = [];
    const indexKey = normalizePaperIndexKey(candidate?.index || candidate?.index_key);
    if (!indexKey) reasons.push('index must be exactly NF or BNF');

    const ci = (candidate?.contract_identity && typeof candidate.contract_identity === 'object')
        ? candidate.contract_identity
        : null;
    const lotConflict = candidate?.lot_conflict === true
        || ci?.lot_conflict === true
        || candidate?.contract_identity_quarantine === true
        || ci?.contract_identity_quarantine === true;
    if (lotConflict) reasons.push('contract identity conflict or quarantine');

    const identityComplete = candidate?.identity_complete === true
        || ci?.identity_complete === true;

    // R2.5: require positive INTEGRAL contract lot; reject fractional (e.g. 65.5).
    const lotObs = parsePositiveIntegralLotJs(
        candidate?.contract_lot_size
        ?? ci?.contract_lot_size
        ?? candidate?.lotSize
        ?? candidate?.lot_size
        ?? ci?.lot_size
    );
    if (lotObs.status === 'field_absent') reasons.push('positive integral contract lot is required');
    if (lotObs.status === 'field_present_but_invalid') {
        reasons.push(`contract lot ${lotObs.error || 'invalid'}`);
    }
    const lotSize = lotObs.status === 'field_present' ? lotObs.value : null;

    const nLotsObs = parsePositiveIntegralLotJs(
        candidate?.number_of_lots ?? ci?.number_of_lots ?? candidate?.lots ?? 1
    );
    // missing number_of_lots defaults to 1 (one-lot path)
    let numberOfLots = 1;
    if (candidate?.number_of_lots != null || ci?.number_of_lots != null || candidate?.lots != null) {
        if (nLotsObs.status !== 'field_present') {
            reasons.push(`number_of_lots ${nLotsObs.error || 'invalid'}`);
            numberOfLots = null;
        } else {
            numberOfLots = nLotsObs.value;
        }
    }
    let quantityUnits = null;
    const qtyObs = parsePositiveIntegralLotJs(candidate?.quantity_units ?? ci?.quantity_units);
    if (qtyObs.status === 'field_present_but_invalid') {
        reasons.push(`quantity_units ${qtyObs.error || 'invalid'}`);
    } else if (qtyObs.status === 'field_present') {
        quantityUnits = qtyObs.value;
    } else if (lotSize != null && numberOfLots != null) {
        quantityUnits = lotSize * numberOfLots;
    }
    if (lotSize != null && numberOfLots != null && quantityUnits != null) {
        if (quantityUnits !== lotSize * numberOfLots) {
            reasons.push('quantity_units must equal contract_lot_size × number_of_lots');
        }
    }
    // Paper is the diagnostic lane.  An incomplete identity is preserved on the
    // record and makes contract-specific metrics ineligible, but it must not
    // lock a structurally valid paper observation that has a declared integral
    // lot.  Conflicts, unknown index, missing/invalid lot and quantity mismatch
    // remain fail-closed above.

    return {
        indexKey,
        lotSize,
        numberOfLots,
        quantityUnits,
        lotConflict,
        identityComplete: identityComplete === true,
        lotFieldStatus: lotObs.status,
        reasons,
        ok: reasons.length === 0 && indexKey != null && lotSize != null && numberOfLots != null && !lotConflict,
    };
}

function paperTradeAuthorization(candidate) {
    const reasons = [];
    const legCount = candidateLegCount(candidate);
    if (legCount !== 2 && legCount !== 4) {
        reasons.push('strategy must contain exactly 2 or 4 legs');
    }
    if (!String(candidate?.expiry || '').trim()) {
        reasons.push('expiry is missing');
    }

    const identity = paperContractIdentityGate(candidate);
    reasons.push(...identity.reasons);

    const legFields = [
        ['sell', '', 'sell'],
        ['buy', '', 'buy'],
        ...(legCount === 4 ? [['sell', '2', 'sell 2'], ['buy', '2', 'buy 2']] : []),
    ];
    legFields.forEach(([side, suffix, label]) => {
        const strike = Number(candidate?.[`${side}Strike${suffix}`]);
        const optionType = String(candidate?.[`${side}Type${suffix}`] || '').toUpperCase();
        const ltp = Number(candidate?.[`${side}LTP${suffix}`]);
        if (!Number.isFinite(strike) || strike <= 0) reasons.push(`${label} strike is invalid`);
        if (optionType !== 'CE' && optionType !== 'PE') reasons.push(`${label} option type is invalid`);
        if (!Number.isFinite(ltp) || ltp <= 0) reasons.push(`${label} entry quote is unavailable`);
    });

    const uniq = [...new Set(reasons.filter(Boolean))];
    return {
        allowed: uniq.length === 0,
        reason: uniq.join(' · '),
        reasons: uniq,
        legCount,
        lotSize: identity.lotSize,
        number_of_lots: identity.numberOfLots,
        quantity_units: identity.quantityUnits,
        indexKey: identity.indexKey,
        identity_complete: identity.identityComplete,
    };
}

// Paper must remain an available research tool.  This authorization permits a
// structurally valid candidate to be captured as an analysis-only paper record
// when lot provenance is absent.  It never authorizes a real order and never
// invents quantity or rupee P&L.
function paperObservationCandidate(candidate) {
    if (candidate?.authorityPolicyVersion !== 'index_direction_v1') return { candidate, reasons: [] };
    // Legacy *_LTP storage columns contain ENTRY PRICES. For this manual Paper
    // lane they are simulated BUY-at-ask / SELL-at-bid prices, never actual LTP
    // or proof of exchange freshness. Do not mutate the published brain result.
    const out = { ...candidate }, reasons = [], records = [], counts = { BUY: 0, SELL: 0 };
    const legs = candidate.legs;
    if (!Array.isArray(legs) || ![2, 4].includes(legs.length)) return { candidate, reasons: ['Paper structure must have 2 or 4 exact legs'] };
    if (typeof candidate.isCredit !== 'boolean') reasons.push('Paper credit/debit identity is missing');
    if ((candidate.lotEvidence?.index && candidate.lotEvidence.index !== candidate.index)
        || (candidate.lotEvidence?.expiry && candidate.lotEvidence.expiry !== candidate.expiry)) reasons.push('Paper lot provenance conflicts with index or expiry');
    for (const side of ['sell', 'buy']) {
        if (legs.length === 2 && ['Strike2', 'Type2', 'InstrumentKey2'].some(k => candidate[side + k] != null)) {
            reasons.push('Paper flattened leg count conflicts with exact legs');
        }
        if (legs.length === 2) for (const key of ['Strike2', 'Type2', 'LTP2', 'InstrumentKey2']) out[side + key] = null;
    }
    const keys = new Set();
    let net = 0;
    for (const leg of legs) {
        const action = leg?.action, ot = leg?.option_type;
        const k = leg?.strike, bid = leg?.bid, ask = leg?.ask;
        const positive = x => typeof x === 'number' && Number.isFinite(x) && x > 0;
        if (!['BUY', 'SELL'].includes(action) || !['CE', 'PE'].includes(ot) || !positive(k)) {
            reasons.push('Paper leg identity is invalid'); continue;
        }
        if (!leg.instrument_key || keys.has(leg.instrument_key) || (leg.expiry && leg.expiry !== candidate.expiry)) {
            reasons.push('Paper exact contract identity is missing or conflicting');
        }
        keys.add(leg.instrument_key);
        if (!positive(bid) || !positive(ask) || bid > ask) reasons.push('Paper two-sided bid/ask is unavailable or crossed');
        const n = counts[action]++, suffix = n === 0 ? '' : '2', side = action === 'SELL' ? 'sell' : 'buy';
        if (n > 1 || (candidate[`${side}Strike${suffix}`] != null && candidate[`${side}Strike${suffix}`] !== k)
            || (candidate[`${side}Type${suffix}`] != null && candidate[`${side}Type${suffix}`] !== ot)
            || (candidate[`${side}InstrumentKey${suffix}`] != null && candidate[`${side}InstrumentKey${suffix}`] !== leg.instrument_key)) {
            reasons.push('Paper flattened leg identity conflicts with exact legs');
        }
        const fill = action === 'SELL' ? bid : ask;
        out[`${side}Strike${suffix}`] = k; out[`${side}Type${suffix}`] = ot;
        out[`${side}LTP${suffix}`] = fill; out[`${side}InstrumentKey${suffix}`] = leg.instrument_key;
        net += action === 'SELL' ? fill : -fill;
        records.push({ index: candidate.index, expiry: candidate.expiry, instrument_key: leg.instrument_key,
            action, strike: k, option_type: ot, bid, ask, simulated_entry_price: fill,
            price_side: action === 'SELL' ? 'BID' : 'ASK' });
    }
    if (counts.BUY !== legs.length / 2 || counts.SELL !== legs.length / 2) reasons.push('Paper buy/sell leg counts disagree');
    if (!Number.isFinite(net) || (candidate.isCredit === true ? net <= 0 : net >= 0)) reasons.push('Paper premium disagrees with credit/debit structure');
    out.netPremium = Math.round(Math.abs(net) * 10000) / 10000;
    out.paperEntryQuote = { schema: 'manual_paper_bid_ask_v1', basis: 'SIMULATED_BUY_ASK_SELL_BID',
        exchange_freshness_verified: false, source_poll_ts: candidate.poll_ts ?? null,
        legacy_ltp_columns_are_simulated_entry_prices: true, legs: records, lot_evidence: candidate.lotEvidence ?? null };
    return { candidate: out, reasons: [...new Set(reasons)] };
}

function paperObservationAuthorization(candidate) {
    const projection = paperObservationCandidate(candidate);
    candidate = projection.candidate;
    const strict = paperTradeAuthorization(candidate);
    const reasons = [...projection.reasons];
    const freshness = brainFreshnessStatus();
    if (!freshness.fresh) reasons.push(freshness.reason);
    const indexKey = normalizePaperIndexKey(candidate?.index || candidate?.index_key);
    const legCount = candidateLegCount(candidate);
    if (!indexKey) reasons.push('index must be NF or BNF');
    if (legCount !== 2 && legCount !== 4) reasons.push('strategy must contain exactly 2 or 4 legs');
    if (!String(candidate?.expiry || '').trim()) reasons.push('expiry is missing');
    const legFields = [
        ['sell', '', 'sell'], ['buy', '', 'buy'],
        ...(legCount === 4 ? [['sell', '2', 'sell 2'], ['buy', '2', 'buy 2']] : []),
    ];
    legFields.forEach(([side, suffix, label]) => {
        if (!(Number(candidate?.[`${side}Strike${suffix}`]) > 0)) reasons.push(`${label} strike is invalid`);
        if (!['CE', 'PE'].includes(String(candidate?.[`${side}Type${suffix}`] || '').toUpperCase())) reasons.push(`${label} option type is invalid`);
        if (!(Number(candidate?.[`${side}LTP${suffix}`]) > 0)) reasons.push(`${label} entry quote is unavailable`);
    });
    const blocking = [...new Set(reasons)];
    return {
        ...strict,
        allowed: blocking.length === 0,
        reasons: blocking,
        reason: blocking.join(' · '),
        analysis_only: !strict.allowed,
    };
}

// Paper-analysis lane: structurally valid non-primary / ML-rejected candidates.
// Real/Sandbox stay bound to finalEntryAuthorization. No second shadow mode.
const PAPER_ANALYSIS_ALTERNATIVES_CAP = 5;

function paperAnalysisAuthorization(candidate) {
    const nested = candidate?.paperAnalysisEligibility;
    const identity = paperContractIdentityGate(candidate);
    const structural = paperTradeAuthorization(candidate);
    const legacyBoolean = typeof candidate?.paperAnalysisEligible === 'boolean'
        ? candidate.paperAnalysisEligible
        : null;
    const schemaVersion = 'paper_analysis_authorization_v1_20260913';
    const identitySchemaVersion = 'contract_identity_v1_20260913';
    const gateReasons = [];
    const freshness = brainFreshnessStatus();
    if (!freshness.fresh) gateReasons.push(freshness.reason);
    let source = 'brain_paper_analysis_missing';
    let authId = null;

    if (!nested || typeof nested !== 'object') {
        gateReasons.push('brain_paper_analysis_missing');
        if (legacyBoolean === true) source = 'legacy_boolean_ignored_not_authorization';
    } else {
        authId = typeof nested.authorization_id === 'string' ? nested.authorization_id.trim() : null;
        const required = [
            ['schema_version', nested.schema_version],
            ['authorization_id', authId],
            ['brain_version', nested.brain_version],
            ['candidate_id', nested.candidate_id],
            ['session_date', nested.session_date],
            ['scan_identity', nested.scan_identity],
            ['expiry', nested.expiry],
            ['contract_identity_schema_version', nested.contract_identity_schema_version],
            ['contract_identity_digest', nested.contract_identity_digest],
        ];
        for (const [name, value] of required) {
            if (value == null || String(value).trim() === '') gateReasons.push(`authorization_${name}_missing`);
        }
        if (nested.schema_version !== schemaVersion) gateReasons.push('authorization_schema_unsupported');
        if (!/^pa1_[0-9a-f]{64}$/.test(authId || '')) gateReasons.push('authorization_id_malformed');
        if (nested.allowed !== true) gateReasons.push(...(
            Array.isArray(nested.reasons) && nested.reasons.length
                ? nested.reasons
                : ['brain_paper_analysis_blocked']
        ));
        if (nested.gate !== 'PAPER_ANALYSIS') gateReasons.push('authorization_gate_mismatch');
        if (nested.real_gate_unchanged !== true) gateReasons.push('authorization_real_gate_not_unchanged');

        const candidateId = candidate?.id ?? candidate?.candidate_id;
        const candidateSession = candidate?.session_date;
        const candidateScan = candidate?.poll_ts;
        const candidateExpiry = candidate?.expiry;
        const candidateBrainVersion = candidate?.brain_version;
        const candidateIdentitySchema = candidate?.contract_identity?.schema_version;
        const candidateIdentityDigest = candidate?.contract_identity_digest;
        if (String(nested.candidate_id || '') !== String(candidateId || '')) gateReasons.push('authorization_candidate_mismatch');
        if (String(nested.session_date || '').slice(0, 10) !== String(candidateSession || '').slice(0, 10)) gateReasons.push('authorization_session_mismatch');
        if (String(nested.scan_identity || '') !== String(candidateScan || '')) gateReasons.push('authorization_scan_mismatch');
        if (String(nested.expiry || '').slice(0, 10) !== String(candidateExpiry || '').slice(0, 10)) gateReasons.push('authorization_expiry_mismatch');
        if (String(nested.brain_version || '') !== String(candidateBrainVersion || '')) gateReasons.push('authorization_brain_version_mismatch');
        if (String(nested.contract_identity_schema_version || '') !== identitySchemaVersion ||
            String(candidateIdentitySchema || '') !== identitySchemaVersion) {
            gateReasons.push('authorization_identity_schema_mismatch');
        }
        if (String(nested.contract_identity_digest || '') !== String(candidateIdentityDigest || '')) {
            gateReasons.push('authorization_identity_digest_mismatch');
        }
        if (typeof API?.todayIST === 'function' &&
            String(nested.session_date || '').slice(0, 10) !== String(API.todayIST() || '').slice(0, 10)) {
            gateReasons.push('authorization_session_stale');
        }
        if (typeof bd === 'object' && bd?.brain_version &&
            String(nested.brain_version || '') !== String(bd.brain_version)) {
            gateReasons.push('authorization_brain_version_stale');
        }
        source = gateReasons.length ? 'brain_paper_analysis_bind_rejected' : 'brain_paper_analysis_authorization';
    }

    if (!identity.ok) gateReasons.push(...identity.reasons);
    if (!structural.allowed) gateReasons.push(...(structural.reasons || []));
    const uniq = [...new Set(gateReasons.filter(Boolean))];
    return {
        allowed: uniq.length === 0 && identity.ok && structural.allowed,
        reason: uniq.join(' · '),
        reasons: uniq,
        source,
        authorization_id: authId,
        real_gate_unchanged: nested?.real_gate_unchanged === true,
        paper_lane: 'paper_analysis',
        indexKey: identity.indexKey,
        lotSize: identity.lotSize,
        number_of_lots: identity.numberOfLots,
        quantity_units: identity.quantityUnits,
        legacy_boolean_diagnostic: legacyBoolean,
    };
}

function paperAnalysisAlternatives(indexKey, watchlistIds, atm) {
    const generated = Array.isArray(bd?.generated_candidates) ? bd.generated_candidates : [];
    const seen = new Set((watchlistIds || []).map(id => String(id)));
    const rows = [];
    for (const cand of generated) {
        if (!cand || String(cand.index || '').toUpperCase() !== String(indexKey || '').toUpperCase()) continue;
        if (seen.has(String(cand.id))) continue;
        const auth = paperAnalysisAuthorization(cand);
        if (!auth.allowed) continue;
        rows.push(cand);
        seen.add(String(cand.id));
        if (rows.length >= PAPER_ANALYSIS_ALTERNATIVES_CAP) break;
    }
    return rows;
}

function paperTestVetoes(candidate, finalAuthorization) {
    const entryEligibility = candidate?.entryEligibility || {};
    const executionReadiness = candidate?.executionReadiness || {};
    const reasons = [
        ...(!finalAuthorization.allowed && finalAuthorization.reason ? [finalAuthorization.reason] : []),
        ...(Array.isArray(entryEligibility.reasons) ? entryEligibility.reasons : []),
        ...(Array.isArray(executionReadiness.reasons) ? executionReadiness.reasons : []),
    ];
    return {
        final_entry_authorized: finalAuthorization.allowed === true,
        final_entry_reason: finalAuthorization.reason || null,
        entry_eligible: candidate?.entryEligible === true,
        entry_eligibility_reasons: Array.isArray(entryEligibility.reasons) ? entryEligibility.reasons : [],
        execution_ready: executionReadiness.ready === true || candidate?.executionReady === true,
        execution_readiness_reasons: Array.isArray(executionReadiness.reasons) ? executionReadiness.reasons : [],
        current_veto_reasons: [...new Set(reasons.filter(Boolean))],
    };
}

function confirmPaperTest(candidate, finalAuthorization, capacity, opts = {}) {
    const vetoes = paperTestVetoes(candidate, finalAuthorization);
    const reasons = vetoes.current_veto_reasons;
    const blockText = reasons.length
        ? reasons.map(reason => `• ${reason}`).join('\n')
        : '• No current final-entry veto.';
    const lane = opts.paper_lane === 'paper_analysis' ? 'paper_analysis' : 'paper_primary';
    const quoteNote = candidate.paperEntryQuote
        ? 'Simulated entry from the displayed snapshot: BUY at ask, SELL at bid. Exchange quote age is unverified; these are not confirmed fills.\n\n' : '';
    if (lane === 'paper_analysis') {
        return confirm(
            `📋 PAPER ANALYSIS — EXPERIMENTAL LANE — ${candidate.index} ${friendlyType(candidate.type)}\n\n`
            + 'This is NOT the primary Paper recommendation.\n'
            + 'No broker or sandbox order will be sent. Records an experimental paper_analysis observation only.\n'
            + 'Real/Sandbox remain blocked for this alternative.\n\n'
            + quoteNote
            + `Current brain status:\n${blockText}\n\n`
            + `Paper capacity: ${capacity.count}/${capacity.limit} active for ${candidate.index}.\n\n`
            + 'Continue with PAPER ANALYSIS (experimental)?'
        );
    }
    return confirm(
        `📋 PAPER TEST — ${candidate.index} ${friendlyType(candidate.type)}\n\n`
        + 'No broker or sandbox order will be sent. This records a managed paper_primary observation.\n\n'
        + quoteNote
        + `Current brain status:\n${blockText}\n\n`
        + `Paper capacity: ${capacity.count}/${capacity.limit} active for ${candidate.index}.\n\n`
        + 'Continue with PAPER TEST?'
    );
}

/** Compact identity projection for the native closed-trade ledger (null for non-experiment trades). */
function ev12NativeSnapshot(trade) {
    let es = trade?.entry_snapshot;
    if (typeof es === 'string') { try { es = JSON.parse(es); } catch (_) { es = null; } }
    if (!es || typeof es !== 'object' || !es.position_policy_id) return null;
    return { position_policy_id: es.position_policy_id, ev_decision_id: es.ev_decision_id ?? null,
        ev_trade_uid: es.ev_trade_uid ?? null, planned_exit_session: es.planned_exit_session ?? null };
}

function recordClosedTradeToNative(trade, closePatch, pendingRemotePatch = null) {
    const bridge = window.NativeBridge || window.AndroidBridge;
    if (!bridge?.recordClosedTrade || !trade?.id) return false;
    const extrema = buildGrossExtremaCloseFields({
        peak_pnl: closePatch.peak_pnl,
        trough_pnl: closePatch.trough_pnl,
        peak_pnl_validity: closePatch.peak_pnl_validity,
        trough_pnl_validity: closePatch.trough_pnl_validity,
        extrema_source: closePatch.extrema_source || 'close_payload',
    });
    const record = {
        id: trade.id,
        status: 'CLOSED',
        exit_date: closePatch.exit_date,
        actual_pnl: closePatch.actual_pnl,
        net_pnl: closePatch.net_pnl,
        paper: !!trade.paper,
        execution_mode: trade.execution_mode || trade.trade_mode || null,
        // G3: preserve gross extrema across reload / pending-close retry journal
        peak_pnl: extrema.peak_pnl,
        trough_pnl: extrema.trough_pnl,
        peak_pnl_validity: extrema.peak_pnl_validity,
        trough_pnl_validity: extrema.trough_pnl_validity,
        extrema_basis: extrema.extrema_basis,
        extrema_unit: extrema.extrema_unit,
        extrema_source: extrema.extrema_source,
        extrema_contract_version: extrema.extrema_contract_version,
        // Codex R4: keep the joins the experiment outcome needs (decision / trade uid / policy / exit reason / net)
        exit_reason: closePatch.exit_reason ?? null,
        strategy_type: trade.strategy_type ?? null,
        entry_snapshot: ev12NativeSnapshot(trade),
        close_trace: closePatch.close_trace_json ? {
            source: closePatch.close_trace_json.source ?? null,
            policy_version: closePatch.close_trace_json.policy_version ?? null,
            net_status: closePatch.close_trace_json.net_status ?? null,
        } : null,
    };
    if (pendingRemotePatch) record.pending_supabase_patch = pendingRemotePatch;
    try {
        return bridge.recordClosedTrade(JSON.stringify(record)) === true;
    } catch (error) {
        console.warn('Native closed-trade risk ledger update failed:', error);
        return false;
    }
}


// ═══ RETIRED afternoon positioning — truthful entry attribution helpers (2.6.66) ═══
function finiteNumberOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
}

/** Morning FII/DII from native baseline/morning lock with validated session date. */
function readValidatedMorningFiiDii() {
    const today = (typeof API !== 'undefined' && API.todayIST) ? API.todayIST() : null;
    let src = null;
    try {
        // Prefer live baseline (morning lock writes morning_baseline = morning_input).
        src = readNativeJson('getBaseline', {});
    } catch (e) {
        src = null;
    }
    if (!src || typeof src !== 'object' || Array.isArray(src) || !Object.keys(src).length) {
        // Older APK / missing source → unknown
        return { dateOk: false, diiCash: null, fiiIdxFut: null, fiiStkFut: null };
    }
    const date = src.date || src._date || src.session_date || null;
    if (!today || !date || String(date) !== String(today)) {
        return { dateOk: false, diiCash: null, fiiIdxFut: null, fiiStkFut: null };
    }
    return {
        dateOk: true,
        diiCash: finiteNumberOrNull(src.diiCash ?? src.dii_cash),
        fiiIdxFut: finiteNumberOrNull(src.fiiIdxFut ?? src.fii_idx_fut),
        fiiStkFut: finiteNumberOrNull(src.fiiStkFut ?? src.fii_stk_fut),
    };
}

function computeFiiDerivNet(morning) {
    if (!morning || !morning.dateOk) return null;
    const a = morning.fiiIdxFut;
    const b = morning.fiiStkFut;
    if (a === null || b === null) return null;
    return a + b;
}

/** Previous-session VIX close from brain factual fields; null when uncertain.
 *  Gates on previous_close_verified (NOT regime history_sessions_behind), so
 *  Real-mode summaries with LEGACY_UNVERIFIED regime history still attribute. */
function readVixPreviousCloseAttribution(latestVix) {
    const vr = (typeof bd === 'object' && bd) ? (bd.vixRegime || {}) : {};
    const verified = vr.previous_close_verified === true;
    const factualBehind = vr.previous_close_sessions_behind;
    const factualBehindOk = factualBehind === 0 || factualBehind === '0';
    const prev = finiteNumberOrNull(vr.previous_close);
    const prevDate = vr.previous_close_date || null;
    if (!verified || !factualBehindOk || prev === null || !(prev > 0) || !prevDate) {
        return { previous_close: null, previous_close_date: null };
    }
    const today = (typeof API !== 'undefined' && API.todayIST) ? API.todayIST() : null;
    if (today && String(prevDate) >= String(today)) {
        return { previous_close: null, previous_close_date: null };
    }
    void latestVix;
    return { previous_close: prev, previous_close_date: String(prevDate) };
}

function findCandidateById(candidateId) {
    return (bd.watchlist || []).find(c => String(c.id) === String(candidateId))
        || (bd.generated_candidates || []).find(c => String(c.id) === String(candidateId));
}

function sandboxPreviewLeg(cand, correlationId, action, instrumentKey, strike, optionType, ltp, lotSize, lots) {
    return {
        correlation_id: String(correlationId),
        action,
        instrument_key: instrumentKey || '',
        strike,
        option_type: optionType || '',
        lot_size: lotSize,
        lots,
        ltp: Number(ltp || 0)
    };
}

function buildSandboxPreviewPayload(cand) {
    const isBNF = cand.index === 'BNF';
    const lotSize = Number(cand.lotSize || (isBNF ? C.BNF_LOT : C.NF_LOT));
    const lots = Math.max(1, Number.parseInt(cand.lots || cand.lotCount || 1, 10) || 1);
    const legs = [
        sandboxPreviewLeg(cand, 1, 'BUY', cand.buyInstrumentKey || cand.buy_instrument_key, cand.buyStrike, cand.buyType, cand.buyLTP, lotSize, lots),
        sandboxPreviewLeg(cand, 2, 'SELL', cand.sellInstrumentKey || cand.sell_instrument_key, cand.sellStrike, cand.sellType, cand.sellLTP, lotSize, lots)
    ];
    if (candidateLegCount(cand) === 4) {
        legs.push(
            sandboxPreviewLeg(cand, 3, 'BUY', cand.buyInstrumentKey2 || cand.buy_instrument_key2, cand.buyStrike2, cand.buyType2, cand.buyLTP2, lotSize, lots),
            sandboxPreviewLeg(cand, 4, 'SELL', cand.sellInstrumentKey2 || cand.sell_instrument_key2, cand.sellStrike2, cand.sellType2, cand.sellLTP2, lotSize, lots)
        );
    }

    const instrumentLotSizes = {};
    legs.forEach(leg => {
        if (leg.instrument_key) instrumentLotSizes[leg.instrument_key] = lotSize;
    });

    return {
        action: 'build',
        trade_ref: String(cand.id || `sandbox-preview-${Date.now()}`),
        candidate_id: String(cand.id || ''),
        strategy_type: cand.type || '',
        index_key: cand.index || '',
        expiry: cand.expiry || null,
        lot_size: lotSize,
        lots,
        tag: `MR-SBOX-${Date.now()}`.slice(0, 20),
        instrument_lot_sizes: instrumentLotSizes,
        notes: {
            preview_only: true,
            no_broker_call: true,
            price_source: 'candidate_ltp_fallback'
        },
        legs
    };
}

function sandboxPreviewSummary(result) {
    const orders = Array.isArray(result?.orders) ? result.orders : [];
    if (!result?.ok) {
        return `Sandbox build failed.\n\nCode: ${result?.error_code || 'UNKNOWN'}\nMessage: ${result?.error_message || 'Native order builder rejected the payload.'}`;
    }
    const lines = orders.map((order, i) => {
        const side = order.transaction_type || '--';
        const qty = order.quantity || '--';
        const token = order.instrument_token || '--';
        const price = Number(order.price || 0);
        return `${i + 1}. ${side} qty ${qty} @ ${price > 0 ? price.toFixed(2) : '--'}\n   ${token}`;
    });
    return `Sandbox BUILD preview only. No broker order was sent.\n\nTrade ref: ${result.trade_ref || '--'}\nOrders: ${orders.length}\n\n${lines.join('\n')}`;
}

async function previewSandboxOrder(candidateId) {
    const cand = findCandidateById(candidateId);
    if (!cand) {
        alert('Sandbox preview failed: candidate not found.');
        return;
    }
    const bridge = window.NativeBridge || window.AndroidBridge;
    if (!bridge?.runSandboxOrderDebugAction) {
        alert('Sandbox native bridge not available in this build.');
        return;
    }
    const payload = buildSandboxPreviewPayload(cand);
    const missing = payload.legs
        .filter(leg => !leg.instrument_key)
        .map(leg => `${leg.action} ${leg.strike || '--'} ${leg.option_type || ''}`.trim());
    if (missing.length) {
        alert(`Sandbox preview blocked: missing instrument keys.\n\n${missing.join('\n')}`);
        return;
    }
    try {
        const raw = bridge.runSandboxOrderDebugAction(JSON.stringify(payload));
        const result = typeof raw === 'string' ? safeParseNB(raw, { ok: false, error_code: 'BAD_NATIVE_JSON', error_message: raw }) : raw;
        alert(sandboxPreviewSummary(result));
        if (typeof addNotificationLog === 'function') {
            addNotificationLog(
                'Sandbox Build Preview',
                result?.ok ? `Built ${result.orders?.length || 0} sandbox order payloads; no dispatch.` : `${result?.error_code || 'BUILD_FAILED'}: ${result?.error_message || ''}`,
                result?.ok ? 'success' : 'warn'
            );
        }
    } catch (e) {
        alert(`Sandbox preview exception: ${e?.message || e}`);
    }
}

async function takeTradeImpl(candidateId, isPaper = false) {
    const sourceCandidate = findCandidateById(candidateId);
    if (!sourceCandidate) { console.warn('takeTrade: candidate not found:', candidateId); return; }
    if (!bnfNewEntryAllowed(sourceCandidate)) { alert('Nifty is retired. New entries are Bank Nifty only.'); return; }
    const projection = isPaper ? paperObservationCandidate(sourceCandidate) : { candidate: sourceCandidate, reasons: [] };
    if (projection.reasons.length) { alert(`Paper analysis unavailable: ${projection.reasons.join(' · ')}`); return; }
    const cand = projection.candidate;
    const freshness = brainFreshnessStatus();
    if (!freshness.fresh) {
        alert(`Trade blocked: ${freshness.reason}. Wait for a successful market poll before using a Brain candidate.`);
        return;
    }
    const finalAuthorization = finalEntryAuthorization(cand);
    const paperAnalysisAuth = isPaper ? paperAnalysisAuthorization(cand) : null;
    const paperLane = isPaper
        ? (!finalAuthorization.allowed ? 'paper_analysis' : 'paper_primary')
        : null;
    const paperAuthorization = isPaper
        ? paperObservationAuthorization(cand)
        : null;
    if (isPaper && !paperAuthorization.allowed) {
        alert(`Paper analysis unavailable: ${paperAuthorization.reason}. A valid option structure and entry quotes are required.`);
        return;
    }
    if (!isPaper && !finalAuthorization.allowed) {
        alert(`Entry blocked: ${finalAuthorization.reason}. Refresh the brain result before taking a trade.`);
        return;
    }
    const forces = cand.forces || { aligned: 0, f1: 0, f2: 0, f3: 0 };
    const latestPoll = safeParseNB(NativeBridge.getLatestPoll?.(), {});
    let pollHistory = safeParseNB(NativeBridge.getPollHistory?.(), []);

    // b105: Pull fresh poll history from Kotlin before snapshotting.
    // Covers the case where user returns from background and takes a trade
    // before the next poll fires — (JSON.parse(NativeBridge.getPollHistory() || '[]')) could otherwise be stale.
    if (window.NativeBridge?.getPollHistory) {
        try {
            const fresh = safeParseNB(window.NativeBridge.getPollHistory(), []);
            if (Array.isArray(fresh) && fresh.length > pollHistory.length) {
                STATE.pollHistory = fresh;
                pollHistory = fresh;
            }
        } catch(e) {}
    }

    // Stale scan warning — candidates may be outdated
    if (STATE.lastScanTime) {
        const scanAgeMin = Math.floor((Date.now() - STATE.lastScanTime) / 60000);
        if (scanAgeMin >= 30) {
            if (!confirm(`⚠️ Candidates are ${scanAgeMin}m old (scanned at ${new Date(STATE.lastScanTime).toLocaleTimeString('en-IN', {hour:'2-digit', minute:'2-digit'})}).\n\nPremiums and walls may have changed.\nRescan first for fresh data?\n\n[OK] = Trade anyway · [Cancel] = Go back`)) {
                return;
            }
        }
    }

    // Determine candidate rank and immutable Paper TEST provenance before entry.
    const rankList = (isPaper ? (bd.generated_candidates || []) : (bd.watchlist || []))
        .filter(c => c.index === cand.index);
    const renderedRank = rankList.findIndex(c => String(c.id) === String(cand.id)) + 1;
    const rankedValue = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
    // Delivery A R5: authority candidates are in a FIXED presentation order, not a rank
    const authorityOrdered = cand.authorityOrder === 'FIXED_PRESENTATION_ORDER_NOT_A_RANK';
    const candRank = authorityOrdered ? null
        : (rankedValue(cand.pc2PaperRank) || rankedValue(cand.rank) || renderedRank || null);
    const pendingChoice = typeof PENDING_STRUCTURE_CHOICE !== 'undefined' ? PENDING_STRUCTURE_CHOICE : null;
    const structureChoice = (isPaper && pendingChoice && pendingChoice.candidate_id === cand.id) ? pendingChoice : null;
    if (pendingChoice) PENDING_STRUCTURE_CHOICE = null;
    const researchRank = rankedValue(cand.pc2PaperResearchRank);
    const paperCapacity = isPaper ? paperTradeCapacity(cand.index) : null;

    // Paper capacity is an operational limit, never a final-brain selection gate.
    if (isPaper && !paperCapacity.available) {
        alert(`❌ Paper TEST capacity reached for ${cand.index} (${paperCapacity.count}/${paperCapacity.limit}). Close one active paper position first.`);
        return;
    }
    if (isPaper && !confirmPaperTest(cand, finalAuthorization, paperCapacity, { paper_lane: paperLane })) {
        return;
    }
    // Real trade: confirm
    if (!isPaper && !confirm(`📌 REAL TRADE: ${cand.index} ${friendlyType(cand.type)} ${cand.sellStrike}/${cand.buyStrike}\nThis will count as a real trade. Proceed?`)) {
        return;
    }

    const isBNF = cand.index === 'BNF';
    const chain = isBNF ? safeParseNB(NativeBridge.getBnfChain(), {}) : safeParseNB(NativeBridge.getNfChain(), {});
    const strikeLeg = (strike, type) => chain?.strikes?.[strike]?.[type] || {};
    const spot = isBNF ? latestPoll.bnfSpot : latestPoll.nfSpot;
    const daily1Sigma = spot * ((latestPoll.vix || 0) / 100) / 15.8745  /* √252 */;
    const paperIdx = normalizePaperIndexKey(cand.index);
    // R2.5: after authorization, use EXACTLY authorized lotSize / number_of_lots / quantity_units.
    // Never fall back to C.NF_LOT / C.BNF_LOT after contract authorization.
    let entryLotSize = null;
    let entryNumberOfLots = 1;
    let entryQuantityUnits = null;
    const paperObservationOnly = isPaper && paperAuthorization?.analysis_only === true;
    if (isPaper && paperAuthorization && !paperObservationOnly) {
        entryLotSize = Number(paperAuthorization.lotSize);
        entryNumberOfLots = Number(paperAuthorization.number_of_lots ?? 1);
        entryQuantityUnits = Number(paperAuthorization.quantity_units);
        if (!(Number.isFinite(entryLotSize) && entryLotSize > 0 && Number.isInteger(entryLotSize))) {
            alert('Paper trade blocked: authorized integral lotSize required (no constant fallback after auth).');
            return;
        }
        if (!(Number.isFinite(entryNumberOfLots) && entryNumberOfLots > 0 && Number.isInteger(entryNumberOfLots))) {
            alert('Paper trade blocked: authorized integral number_of_lots required.');
            return;
        }
        if (!(Number.isFinite(entryQuantityUnits) && entryQuantityUnits > 0)) {
            entryQuantityUnits = entryLotSize * entryNumberOfLots;
        }
        if (entryQuantityUnits !== entryLotSize * entryNumberOfLots) {
            alert('Paper trade blocked: authorized quantity_units disagree with lotSize × number_of_lots.');
            return;
        }
        // Block if authorized values disagree with nested identity when both present.
        const nestedLot = cand?.contract_identity?.contract_lot_size ?? cand?.contract_lot_size;
        if (nestedLot != null && Number(nestedLot) !== entryLotSize) {
            alert('Paper trade blocked: authorized lot disagrees with nested contract identity.');
            return;
        }
    } else if (isPaper) {
        // Observation-only / unauthorized paper. The brain routes a trade here
        // precisely BECAUSE it could not verify a contract lot, so there is no
        // authorized lotSize to read. Previously this case had no branch at all:
        // it fell through with entryLotSize=null, persisting a row the brain then
        // fails closed on (no lot -> DATA_UNAVAILABLE, mark unavailable, Book/Exit
        // inert). Resolve the standard contract lot so a structurally valid
        // observation stays VALUABLE for tracking (its lane contract: "must not
        // lock a structurally valid paper observation"). This PROPOSES a lot; the
        // brain re-validates it against its authoritative dated lot table and
        // fails closed on conflict, so a wrong constant can never yield a wrong
        // P&L. The record stays analysis_only and excluded from contract-specific
        // metrics.
        entryNumberOfLots = Number(paperAuthorization?.number_of_lots ?? cand?.number_of_lots ?? cand?.lots ?? 1) || 1;
        entryLotSize = Number(paperAuthorization?.lotSize ?? cand?.lotSize ?? cand?.lot_size ?? cand?.contract_lot_size) || null;
        if (!(Number.isFinite(entryLotSize) && entryLotSize > 0)) {
            entryLotSize = paperIdx === 'BNF' ? C.BNF_LOT : paperIdx === 'NF' ? C.NF_LOT : null;
        }
        entryQuantityUnits = (Number.isFinite(entryLotSize) && entryLotSize > 0)
            ? entryLotSize * entryNumberOfLots
            : null;
    } else if (!isPaper) {
        entryLotSize = Number(cand.lotSize || cand.lot_size || cand.contract_lot_size) || null;
        // Real path unchanged — may still use constants only when not paper.
        if (!(Number.isFinite(entryLotSize) && entryLotSize > 0)) {
            entryLotSize = paperIdx === 'BNF' ? C.BNF_LOT : paperIdx === 'NF' ? C.NF_LOT : null;
        }
        entryQuantityUnits = entryLotSize;
    }
    const executionMode = isPaper
        ? 'paper'
        : (String(cand.executionReadiness?.mode || 'paper').toLowerCase());
    const entryTimestamp = new Date().toISOString();
    const paperPolicyVersion = bd.brain_version || bd.brainVersion || bd.paper_policy_version || 'paper_policy_v1_20260913';
    const brainAuthId = paperLane === 'paper_analysis'
        ? (paperAnalysisAuth?.authorization_id
            || cand?.paperAnalysisEligibility?.authorization_id
            || cand?.paperAnalysisEligibility?.result_id
            || cand?.paperAnalysisEligibility?.id
            || null)
        : (finalAuthorization?.authorization_id || finalAuthorization?.result_id || null);
    const paperTestProvenance = isPaper ? {
        schema_version: 'paper_lane_provenance_v2_20260913',
        paper_lane: paperLane, // paper_primary | paper_analysis
        selection_source: paperLane === 'paper_analysis' ? 'operator_paper_analysis' : 'operator_paper_primary',
        paper_selection_source: paperLane === 'paper_analysis' ? 'operator_paper_analysis' : 'operator_paper_primary',
        evidence_source: paperLane === 'paper_analysis' ? 'operator_paper_analysis' : 'operator_paper_primary',
        paper_policy_version: paperPolicyVersion,
        brain_authorization_id: brainAuthId,
        brain_auth_source: paperLane === 'paper_analysis'
            ? (paperAnalysisAuth?.source || 'brain_paper_analysis_eligibility')
            : 'final_entry_authorization',
        operator_confirmed_at: entryTimestamp,
        candidate_id: cand.id || null,
        final_rank: candRank,
        research_rank: researchRank,
        rendered_rank: renderedRank || null,
        final_authority: {
            allowed: finalAuthorization.allowed === true,
            reason: finalAuthorization.reason || null,
        },
        paper_analysis_authorization: paperLane === 'paper_analysis' ? {
            allowed: paperAnalysisAuth?.allowed === true,
            reason: paperAnalysisAuth?.reason || null,
            source: paperAnalysisAuth?.source || null,
            authorization_id: brainAuthId,
        } : null,
        current_vetoes: paperTestVetoes(cand, finalAuthorization),
        structural_contract: {
            allowed: paperAuthorization.allowed === true,
            reasons: paperAuthorization.reasons,
            leg_count: paperAuthorization.legCount ?? paperAuthorization.leg_count,
            lot_size: paperAuthorization.lotSize,
            number_of_lots: paperAuthorization.number_of_lots ?? entryNumberOfLots,
            quantity_units: paperAuthorization.quantity_units ?? entryQuantityUnits,
            index_key: paperAuthorization.indexKey || normalizePaperIndexKey(cand.index),
            identity_version: cand?.contract_identity?.schema_version
                || cand?.identity_version
                || 'contract_identity_v1_20260913',
            authorization_lot_size: entryLotSize,
        },
        entry_quotes: [
            { side: 'sell', strike: cand.sellStrike ?? null, option_type: cand.sellType ?? null, ltp: cand.sellLTP ?? null, instrument_key: cand.sellInstrumentKey ?? null },
            { side: 'buy', strike: cand.buyStrike ?? null, option_type: cand.buyType ?? null, ltp: cand.buyLTP ?? null, instrument_key: cand.buyInstrumentKey ?? null },
            ...(candidateLegCount(cand) === 4 ? [
                { side: 'sell_2', strike: cand.sellStrike2 ?? null, option_type: cand.sellType2 ?? null, ltp: cand.sellLTP2 ?? null, instrument_key: cand.sellInstrumentKey2 ?? null },
                { side: 'buy_2', strike: cand.buyStrike2 ?? null, option_type: cand.buyType2 ?? null, ltp: cand.buyLTP2 ?? null, instrument_key: cand.buyInstrumentKey2 ?? null },
            ] : []),
        ],
        estimated_friction: cand.estCost ?? null,
        capacity_at_entry: { count_before_open: paperCapacity.count, limit: paperCapacity.limit },
    } : null;

    const trade = {
        strategy_type: cand.type,
        index_key: cand.index,
        expiry: cand.expiry,
        entry_date: entryTimestamp,
        entry_spot: spot,
        entry_vix: latestPoll.vix,
        entry_atm_iv: isBNF ? latestPoll.bnfAtmIv : latestPoll.nfAtmIv,
        entry_premium: cand.netPremium,
        width: cand.width,
        sell_strike: cand.sellStrike,
        sell_type: cand.sellType,
        sell_ltp: cand.sellLTP,
        buy_strike: cand.buyStrike,
        buy_type: cand.buyType,
        buy_ltp: cand.buyLTP,
        sell_instrument_key: cand.sellInstrumentKey ?? null,
        buy_instrument_key: cand.buyInstrumentKey ?? null,
        // 4-leg second side (IC/IB put side)
        sell_strike2: cand.sellStrike2 ?? null,
        sell_type2: cand.sellType2 ?? null,
        sell_ltp2: cand.sellLTP2 ?? null,
        buy_strike2: cand.buyStrike2 ?? null,
        buy_type2: cand.buyType2 ?? null,
        buy_ltp2: cand.buyLTP2 ?? null,
        sell_instrument_key2: cand.sellInstrumentKey2 ?? null,
        buy_instrument_key2: cand.buyInstrumentKey2 ?? null,
        max_profit: cand.maxProfit,
        max_loss: cand.maxLoss,
        real_margin: realMarginValue(cand),
        upstox_required_margin: numericField(cand, 'upstoxRequiredMargin', 'marginQuote.required_margin'),
        upstox_final_margin: numericField(cand, 'upstoxFinalMargin', 'realMargin', 'marginQuote.final_margin'),
        margin_quote_status: cand.marginQuoteStatus ?? null,
        margin_quote_source: cand.marginQuoteSource ?? null,
        is_credit: cand.isCredit,
        force_alignment: forces.aligned,
        force_f1: forces.f1,
        force_f2: forces.f2,
        force_f3: forces.f3,
        entry_pcr: isBNF ? latestPoll.pcr : (latestPoll.nfPcr || (JSON.parse(NativeBridge.getNfChain() || '{}'))?.pcr),
        entry_futures_premium: isBNF ? latestPoll.futuresPremBnf : (latestPoll.futuresPremNf || (JSON.parse(NativeBridge.getNfChain() || '{}'))?.futuresPremium),
        entry_max_pain: isBNF ? (latestPoll.maxPainBnf ?? (JSON.parse(NativeBridge.getBnfChain() || '{}'))?.maxPain) : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.maxPain ?? (JSON.parse(NativeBridge.getBaseline() || '{}'))?.maxPainNf),
        entry_sell_oi: strikeLeg(cand.sellStrike, cand.sellType).oi ?? null,
        entry_sell_oi2: cand.sellStrike2 ? (strikeLeg(cand.sellStrike2, cand.sellType2).oi ?? null) : null,
        // R3.1: top-level lot_size is legacy total units (= quantity_units); stripped on insert.
        lot_size: isPaper ? entryQuantityUnits : entryLotSize,
        number_of_lots: isPaper ? entryNumberOfLots : 1,
        quantity_units: isPaper ? entryQuantityUnits : entryLotSize,
        contract_lot_size: entryLotSize,
        analysis_only: paperObservationOnly,
        valuation_status: paperObservationOnly ? 'UNAVAILABLE_IDENTITY_INCOMPLETE' : 'VALUABLE',
        entry_bias: latestPoll.bias?.label,
        entry_bias_net: latestPoll.bias?.net,
        entry_regime: bd.institutionalRegime?.regime || null,
        entry_credit_confidence: bd.institutionalRegime?.creditConfidence || null,
        entry_wall_score: cand.wallScore ?? null,
        entry_gamma_risk: cand.gammaRisk ?? null,
        entry_dii_cash: (function(){ const m = readValidatedMorningFiiDii(); return m.diiCash; })(),
        entry_absorption_ratio: bd.institutionalRegime?.absorptionRatio ?? null,
        // b115: Real breakeven lines — used by brain for position monitoring
        be_upper: cand.beUpper ?? null,
        be_lower: cand.beLower ?? null,
        entry_gap_sigma: bd.gapInfo?.sigma ?? null,
        entry_gap_type: bd.gapInfo?.type || null,
        prob_profit: cand.probProfit,
        // b105: ML fields on trades_v2 (lightweight — 5 columns for quick querying)
        p_ml:      cand.p_ml ?? null,
        ml_action: cand.mlAction ?? null,
        ml_regime: cand.mlRegime ?? null,
        ml_edge:   cand.mlEdge ?? null,
        ml_ood:    cand.mlOod ?? false,
        execution_mode: executionMode,
        execution_status: 'not_sent',
        execution_error: null,
        order_tag: null,
        status: 'OPEN',
        current_pnl: 0,
        peak_pnl: 0,
        // R3.1: top-level lots must agree with authorized number_of_lots (never hardcode 1).
        lots: isPaper ? entryNumberOfLots : 1,
        paper: isPaper,
        // b91: IC/IB always intraday — 0% overnight survival (backtest confirmed)
        trade_mode: (cand.type === 'IRON_CONDOR' || cand.type === 'IRON_BUTTERFLY') ? 'intraday' : (STATE.tradeMode || DEFAULT_TRADE_MODE),

        // ═══ RICH SNAPSHOT — everything for calibration (JSONB) ═══
        entry_snapshot: {
            ...(isPaper && cand.paperEntryQuote ? { paper_entry_quote: cand.paperEntryQuote } : {}),
            // Candidate quality
            candidate_rank: candRank,
            varsity_tier: cand.varsityTier || null,
            // App vs trader tracking — was this the app's #1 pick?
            app_top_strategy: authorityOrdered ? null : (rankList[0]?.type || null),
            app_top_strike: authorityOrdered ? null : (rankList[0]?.sellStrike || null),
            followed_app: authorityOrdered ? null : candRank === 1,
            // Delivery A R5: explicit user choice between the index's allowed alternatives (validated natively)
            structure_choice: structureChoice,
            index_decision_id: authorityOrdered ? (bd?.by_index?.[cand.index]?.decision_id || null) : undefined,
            // R3.1: contract_lot_size = units/lot; legacy lot_size = total quantity_units.
            contract_lot_size: entryLotSize,
            number_of_lots: isPaper ? entryNumberOfLots : 1,
            quantity_units: isPaper ? entryQuantityUnits : entryLotSize,
            lot_size: isPaper ? entryQuantityUnits : entryLotSize,
            context_score: cand.contextScore ?? 0,
            ev: cand.ev ?? null,
            net_theta: cand.netTheta ?? null,
            net_delta: cand.netDelta ?? null,
            risk_reward: cand.riskReward || null,
            target_profit: cand.targetProfit ?? null,
            stop_loss: cand.stopLoss ?? null,
            real_margin: realMarginValue(cand),
            upstox_required_margin: numericField(cand, 'upstoxRequiredMargin', 'marginQuote.required_margin'),
            upstox_final_margin: numericField(cand, 'upstoxFinalMargin', 'realMargin', 'marginQuote.final_margin'),
            upstox_span_margin: numericField(cand, 'upstoxSpanMargin', 'marginQuote.span_margin'),
            upstox_exposure_margin: numericField(cand, 'upstoxExposureMargin', 'marginQuote.exposure_margin'),
            upstox_net_buy_premium: numericField(cand, 'upstoxNetBuyPremium', 'marginQuote.net_buy_premium'),
            margin_quote_status: cand.marginQuoteStatus ?? null,
            margin_quote_source: cand.marginQuoteSource ?? null,
            sell_oi: strikeLeg(cand.sellStrike, cand.sellType).oi ?? null,
            sell_oi2: cand.sellStrike2 ? (strikeLeg(cand.sellStrike2, cand.sellType2).oi ?? null) : null,
            buy_oi: strikeLeg(cand.buyStrike, cand.buyType).oi ?? null,
            sigma_from_atm: daily1Sigma > 0 ? +((Math.abs(cand.sellStrike - spot)) / daily1Sigma).toFixed(2) : null,
            // Market environment
            near_atm_pcr: isBNF ? latestPoll.nearAtmPCR : (latestPoll.nfNearAtmPCR || (JSON.parse(NativeBridge.getNfChain() || '{}'))?.nearAtmPCR),
            iv_percentile: latestPoll.ivPercentile ?? null,
            spot_sigma: latestPoll.spotSigma ?? null,
            vix_sigma: latestPoll.vixSigma ?? null,
            ...(function(){ const a = readVixPreviousCloseAttribution(latestPoll.vix); return { previous_close: a.previous_close, previous_close_date: a.previous_close_date }; })(),
            // OI structure
            call_wall: isBNF ? latestPoll.bnfCallWall : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.callWallStrike ?? null),
            call_wall_oi: isBNF ? latestPoll.bnfCallWallOI : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.callWallOI ?? null),
            put_wall: isBNF ? latestPoll.bnfPutWall : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.putWallStrike ?? null),
            put_wall_oi: isBNF ? latestPoll.bnfPutWallOI : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.putWallOI ?? null),
            max_pain_dist: (() => {
                const mp = isBNF ? (latestPoll.maxPainBnf || (JSON.parse(NativeBridge.getBnfChain() || '{}'))?.maxPain) : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.maxPain || null);
                return mp ? Math.round(spot - mp) : null;
            })(),
            total_call_oi: isBNF ? latestPoll.bnfTotalCallOI : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.totalCallOI ?? null),
            total_put_oi: isBNF ? latestPoll.bnfTotalPutOI : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.totalPutOI ?? null),
            // Institutional
            regime: bd.institutionalRegime?.regime || null,
            regime_detail: bd.institutionalRegime?.regimeDetail || null,
            fii_deriv_net: computeFiiDerivNet(readValidatedMorningFiiDii()),
            absorption_ratio: bd.institutionalRegime?.absorptionRatio ?? null,
            contrarian_pcr: STATE.contrarianPCR?.signal || null,
            // Bias detail — all 7 signal votes
            bias_signals: latestPoll.bias?.signals?.map(s => ({ n: s.name, d: s.dir, v: s.value })) || [],
            morning_bias: bd.morningBias?.label || null,
            bias_drift: STATE.biasDrift ?? 0,
            upstox_agrees: latestPoll.bias?.upstoxAgrees ?? null,
            // Breadth
            bnf_breadth_pct: safeParseNB(NativeBridge.getBnfBreadth(), {})?.pct ?? null,
            nf50_advancing: safeParseNB(NativeBridge.getNf50Breadth(), {})?.advancing ?? null,
            // Global
            dow_close: (JSON.parse(NativeBridge.getGlobalDirection() || '{}'))?.dowClose ?? null,
            crude_settle: (JSON.parse(NativeBridge.getGlobalDirection() || '{}'))?.crudeSettle ?? null,
            gap_type: bd.gapInfo?.type || null,
            gap_pts: bd.gapInfo?.points ?? null,
            gap_sigma: bd.gapInfo?.sigma ?? null,
            // Timing
            minutes_since_open: API.minutesSinceOpen() ?? null,
            trading_dte: API.tradingDTE(cand.expiry) ?? null,
            // Cost & calibration
            est_cost: cand.estCost ?? null,
            est_cost_pct: cand.estCostPct ?? null,
            net_max_profit: cand.netMaxProfitAfterFriction ?? cand.spreadNetMaxProfit ?? null,
            upstox_pop: cand.upstoxPop ?? null,
            event_driven: false,  // default false — trader marks manually if event-driven
            ...(paperTestProvenance ? {
                paper_test: paperTestProvenance,
                paper_lane: paperTestProvenance.paper_lane,
                selection_source: paperTestProvenance.selection_source,
                paper_policy_version: paperTestProvenance.paper_policy_version,
                brain_authorization_id: paperTestProvenance.brain_authorization_id,
                // R3.1: keep triplet + legacy total-units lot_size (do not overwrite with per-contract).
                contract_lot_size: entryLotSize,
                number_of_lots: entryNumberOfLots,
                quantity_units: entryQuantityUnits,
                lot_size: entryQuantityUnits,
            } : {}),
        },
        // Top-level paper provenance stripped by sanitizeTradeForInsert until schema proven.
        // Compact mirrors remain inside entry_snapshot only.
    };

    const saved = await DB.insertTrade(trade);
    if (saved) {
        trade.id = saved.id;
        // Analysis-only paper trades are now valuable (contract lot is resolved on
        // entry), and native getOpenTrades loads them unconditionally from
        // trades_v2 (status=eq.OPEN, no analysis_only filter) — so they are already
        // tracked and managed. Skipping the optimistic state add only made a
        // just-taken analysis trade invisible on the position tab until the next
        // native sync. addOpenTradeToState dedupes by id, so this cannot
        // double-count paper capacity.
        presentCloudSavedEntry(trade);

        // b105: Write full ML decision record for execution-quality tracking.
        // ML scores are nullable until a trained model exists.
        if (DB.supabase) {
            const pollSeq = pollHistory.slice(-6).map(p => ({
                vix:           p.vix ?? null,
                pcr:           p.pcr ?? p.nearAtmPcr ?? null,
                bias_net:      p.biasNet ?? p.bias_net ?? null,
                breadth:       p.breadth ?? null,
                spot_move_pct: p.spotMovePct ?? null,
                futures_prem:  p.futuresPremBnf ?? p.futuresPrem ?? null,
            }));
            const last = pollHistory[pollHistory.length - 1] || {};
            const mlDoc = {
                trade_id:   saved.id,
                date:       API.todayIST(),
                entry_time: new Date().toLocaleTimeString('en-IN', {hour:'2-digit', minute:'2-digit', hour12: false}),
                strategy:   cand.type,
                index_name: cand.index,
                mode:       trade.trade_mode,
                paper:      isPaper,
                vix:        latestPoll.vix ?? null,
                sigma_away: cand.sigmaOTM ?? null,
                gap_sigma:  bd.gapInfo?.sigma ?? null,
                entry_credit: cand.netPremium ?? null,
                width:      cand.width ?? null,
                dte:        cand.tDTE ?? null,
                max_profit: cand.maxProfit ?? null,
                max_loss:   cand.maxLoss ?? null,
                vix_regime: (latestPoll.vix >= 20 ? 'HIGH (20-25)' : latestPoll.vix < 15 ? 'LOW (<15)' : 'NORMAL (15-20)'),
                day_direction: last.dayDirection ?? null,
                day_range:  last.dayRange ?? null,
                market_snapshot: {
                    vix:          latestPoll.vix,
                    pcr:          latestPoll.pcr,
                    near_atm_pcr: latestPoll.nearAtmPCR,
                    breadth:      latestPoll.breadth,
                    futures_prem: latestPoll.futuresPremBnf,
                    spot:         isBNF ? latestPoll.bnfSpot : latestPoll.nfSpot,
                    iv_percentile:latestPoll.ivPercentile,
                    bias_net:     latestPoll.bias?.net,
                    gap_sigma:    bd.gapInfo?.sigma,
                    weekday:      new Date().getDay(),
                },
                candidate_snap: {
                    sigma_away:    cand.sigmaOTM,
                    width:         cand.width,
                    entry_credit:  cand.netPremium,
                    ev:            cand.ev,
                    force_alignment: forces.aligned,
                    varsity_tier:  cand.varsityTier,
                    wall_score:    cand.wallScore,
                    gamma_risk:    cand.gammaRisk,
                    context_score: cand.contextScore,
                    prob_profit:   cand.probProfit,
                    rr:            cand.riskReward,
                    net_theta:     cand.netTheta,
                    est_cost:      cand.estCost,
                    est_cost_pct:  cand.estCostPct,
                    net_delta:     cand.netDelta,
                    upstox_pop:    cand.upstoxPop,
                },
                poll_sequence: pollSeq,
                seq_length:    pollSeq.length,
                p_final:       cand.p_ml,
                ml_action:     cand.mlAction,
                ml_regime:     cand.mlRegime,
                ml_edge:       cand.mlEdge,
                ood:           cand.mlOod ?? false,
                ood_conf:      cand.mlOodConf ?? 1.0,
                ood_warn:      (cand.mlOodWarn || []).join('; ') || null,
                ood_blocked:   cand.mlOodBlocked ?? false,
                canonical_won: null,
                model_version: '2.1.1',
            };
            if (DB.supabase) {
                DB.supabase.from('ml_decisions').insert(mlDoc)
                  .then(({error}) => {
                      if (!error) return;
                      const legacyDoc = { ...mlDoc };
                      delete legacyDoc.canonical_won;
                      DB.supabase.from('ml_decisions').insert(legacyDoc)
                        .then(({error: legacyError}) => {
                            if (legacyError) console.warn('[ML] ml_decisions insert failed:', legacyError.message);
                        });
                  });
            }
        }
    } else {
        // Retry with essential fields only (some columns may not exist in Supabase)
        console.warn('[TAKE_TRADE] Full insert failed. Retrying with essential fields...');
        const essentialTrade = {
            strategy_type: trade.strategy_type,
            index_key: trade.index_key,
            expiry: trade.expiry,
            entry_date: trade.entry_date,
            entry_spot: trade.entry_spot,
            entry_vix: trade.entry_vix,
            entry_premium: trade.entry_premium,
            width: trade.width,
            sell_strike: trade.sell_strike,
            sell_type: trade.sell_type,
            sell_ltp: trade.sell_ltp,
            buy_strike: trade.buy_strike,
            buy_type: trade.buy_type,
            buy_ltp: trade.buy_ltp,
            max_profit: trade.max_profit,
            max_loss: trade.max_loss,
            entry_snapshot: trade.entry_snapshot,
            is_credit: trade.is_credit,
            force_alignment: trade.force_alignment,
            entry_bias: trade.entry_bias,
            status: 'OPEN',
            current_pnl: 0,
            peak_pnl: 0,
            lots: 1,
            paper: isPaper,
            trade_mode: trade.trade_mode,
            be_upper: trade.be_upper ?? null,
            be_lower: trade.be_lower ?? null
        };
        const retry = await DB.insertTrade(essentialTrade);
        if (retry) {
            trade.id = retry.id;
            presentCloudSavedEntry(trade);
            // Now try to update with full context (non-blocking)
            DB.updateTrade(retry.id, {
                force_f1: trade.force_f1, force_f2: trade.force_f2, force_f3: trade.force_f3,
                entry_atm_iv: trade.entry_atm_iv, entry_pcr: trade.entry_pcr,
                entry_bias_net: trade.entry_bias_net, prob_profit: trade.prob_profit,
                entry_regime: trade.entry_regime, entry_wall_score: trade.entry_wall_score,
                entry_gamma_risk: trade.entry_gamma_risk, entry_dii_cash: trade.entry_dii_cash,
                entry_absorption_ratio: trade.entry_absorption_ratio,
                entry_snapshot: trade.entry_snapshot
            }).catch(() => {});
        } else {
            if (isPaper) {
                saveOfflinePaperEntry(trade);
            } else {
                alert('❌ Trade log failed! Use Manual Log on Position tab.\nCheck Debug panel for error details.');
            }
        }
    }
}

async function takeTrade(candidateId, isPaper = false) {
    try {
        await takeTradeImpl(candidateId, isPaper);
    } catch (e) {
        console.error('[TAKE_TRADE] failed:', e);
        addNotificationLog('Trade Button Failed', e.message || String(e), 'urgent');
        alert(`❌ ${isPaper ? 'Paper' : 'Real'} trade failed: ${e.message || e}`);
    }
}

async function logManualTrade() {
    const type = document.getElementById('mt-type').value;
    const indexKey = document.getElementById('mt-index').value;
    if (!bnfNewEntryAllowed(indexKey)) { alert('New entries are Bank Nifty only.'); return; }
    const sellStrike = parseFloat(document.getElementById('mt-sell').value);
    const buyStrike = parseFloat(document.getElementById('mt-buy').value);
    const sellLTP = parseFloat(document.getElementById('mt-sell-ltp').value);
    const buyLTP = parseFloat(document.getElementById('mt-buy-ltp').value);
    const isPaper = document.getElementById('mt-paper')?.checked || false;
    const tradeMode = document.getElementById('mt-mode')?.value || STATE.tradeMode || DEFAULT_TRADE_MODE;

    if (!sellStrike || !buyStrike || !sellLTP || !buyLTP) {
        alert('Please fill all fields');
        return;
    }

    // Paper trade limit
    if (isPaper && !canPaperTrade(indexKey)) {
        alert(`❌ Paper trade limit reached for ${indexKey} (max 2). Close one first.`);
        return;
    }

    const isCredit = C.CREDIT_TYPES.includes(type);
    const width = Math.abs(sellStrike - buyStrike);
    const netPremium = isCredit ? +(sellLTP - buyLTP).toFixed(2) : +(buyLTP - sellLTP).toFixed(2);
    const lotSize = indexKey === 'BNF' ? C.BNF_LOT : C.NF_LOT;
    const maxProfit = isCredit ? Math.round(netPremium * lotSize) : Math.round((width - netPremium) * lotSize);
    const maxLoss = isCredit ? Math.round((width - netPremium) * lotSize) : Math.round(netPremium * lotSize);

    // Determine sell/buy types from strategy
    const sellType = (type === 'BEAR_CALL' || type === 'BULL_CALL') ? 'CE' : 'PE';
    const buyType = sellType;

    const trade = {
        strategy_type: type,
        index_key: indexKey,
        expiry: indexKey === 'BNF' ? STATE.bnfExpiry : STATE.nfExpiry,
        entry_date: new Date().toISOString(),
        entry_spot: indexKey === 'BNF' ? ((safeParseNB(NativeBridge.getLatestPoll(), {}))?.bnfSpot || (JSON.parse(NativeBridge.getBaseline() || '{}'))?.bnfSpot) : ((safeParseNB(NativeBridge.getLatestPoll(), {}))?.nfSpot || (JSON.parse(NativeBridge.getBaseline() || '{}'))?.nfSpot),
        entry_vix: (safeParseNB(NativeBridge.getLatestPoll(), {}))?.vix || (JSON.parse(NativeBridge.getBaseline() || '{}'))?.vix,
        entry_atm_iv: indexKey === 'BNF' ? ((safeParseNB(NativeBridge.getLatestPoll(), {}))?.bnfAtmIv || (JSON.parse(NativeBridge.getBaseline() || '{}'))?.bnfAtmIv) : ((safeParseNB(NativeBridge.getLatestPoll(), {}))?.nfAtmIv || (JSON.parse(NativeBridge.getBaseline() || '{}'))?.nfAtmIv),
        entry_premium: netPremium,
        width,
        sell_strike: sellStrike,
        sell_type: sellType,
        sell_ltp: sellLTP,
        buy_strike: buyStrike,
        buy_type: buyType,
        buy_ltp: buyLTP,
        max_profit: maxProfit,
        max_loss: maxLoss,
        is_credit: isCredit,
        // Manual trade logging is display/storage only; native brain will assess forces on later polls.
        force_alignment: null,
        force_f1: null,
        force_f2: null,
        force_f3: null,
        entry_pcr: indexKey === 'BNF' ? ((safeParseNB(NativeBridge.getLatestPoll(), {}))?.pcr || (JSON.parse(NativeBridge.getBaseline() || '{}'))?.pcr) : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.pcr || null),
        entry_futures_premium: indexKey === 'BNF' ? ((safeParseNB(NativeBridge.getLatestPoll(), {}))?.futuresPremBnf || (JSON.parse(NativeBridge.getBaseline() || '{}'))?.futuresPremBnf) : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.futuresPremium || null),
        entry_max_pain: indexKey === 'BNF' ? ((safeParseNB(NativeBridge.getLatestPoll(), {}))?.maxPainBnf ?? (JSON.parse(NativeBridge.getBnfChain() || '{}'))?.maxPain) : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.maxPain ?? null),
        entry_sell_oi: (() => {
            const ch = indexKey === 'BNF' ? safeParseNB(NativeBridge.getBnfChain(), {}) : safeParseNB(NativeBridge.getNfChain(), {});
            return ch?.strikes?.[sellStrike]?.[sellType]?.oi ?? null;
        })(),
        entry_sell_oi2: null,
        lot_size: lotSize,
        entry_bias: (safeParseNB(NativeBridge.getLatestPoll(), {}))?.bias?.label || (JSON.parse(NativeBridge.getBaseline() || '{}'))?.bias?.label,
        entry_bias_net: (safeParseNB(NativeBridge.getLatestPoll(), {}))?.bias?.net || (JSON.parse(NativeBridge.getBaseline() || '{}'))?.bias?.net,
        entry_regime: bd.institutionalRegime?.regime || null,
        entry_credit_confidence: bd.institutionalRegime?.creditConfidence || null,
        entry_wall_score: null, // manual trade — no candidate wall score
        entry_gamma_risk: null, // manual trade — no candidate gamma
        entry_dii_cash: (function(){ const m = readValidatedMorningFiiDii(); return m.diiCash; })(),
        entry_absorption_ratio: bd.institutionalRegime?.absorptionRatio ?? null,
        entry_gap_sigma: bd.gapInfo?.sigma ?? null,
        entry_gap_type: bd.gapInfo?.type || null,
        status: 'OPEN',
        current_pnl: 0,
        peak_pnl: 0,
        lots: 1,
        paper: isPaper,
        // b91: IC/IB always intraday — 0% overnight survival
        trade_mode: (type === 'IRON_CONDOR' || type === 'IRON_BUTTERFLY') ? 'intraday' : tradeMode,

        // ═══ MANUAL TRADE SNAPSHOT — market environment (no candidate data) ═══
        entry_snapshot: {
            candidate_rank: null,
            varsity_tier: null,
            context_score: null,
            ev: null,
            manual_entry: true,
            near_atm_pcr: indexKey === 'BNF' ? (safeParseNB(NativeBridge.getLatestPoll(), {}))?.nearAtmPCR : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.nearAtmPCR ?? null),
            iv_percentile: (safeParseNB(NativeBridge.getLatestPoll(), {}))?.ivPercentile ?? null,
            spot_sigma: (safeParseNB(NativeBridge.getLatestPoll(), {}))?.spotSigma ?? null,
            ...(function(){ const poll = safeParseNB(NativeBridge.getLatestPoll(), {}); const a = readVixPreviousCloseAttribution(poll?.vix); return { previous_close: a.previous_close, previous_close_date: a.previous_close_date }; })(),
            call_wall: indexKey === 'BNF' ? (safeParseNB(NativeBridge.getLatestPoll(), {}))?.bnfCallWall : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.callWallStrike ?? null),
            put_wall: indexKey === 'BNF' ? (safeParseNB(NativeBridge.getLatestPoll(), {}))?.bnfPutWall : ((JSON.parse(NativeBridge.getNfChain() || '{}'))?.putWallStrike ?? null),
            bias_signals: (safeParseNB(NativeBridge.getLatestPoll(), {}))?.bias?.signals?.map(s => ({ n: s.name, d: s.dir, v: s.value })) || [],
            morning_bias: bd.morningBias?.label || null,
            bias_drift: STATE.biasDrift ?? 0,
            sell_oi: (() => {
                const ch = indexKey === 'BNF' ? safeParseNB(NativeBridge.getBnfChain(), {}) : safeParseNB(NativeBridge.getNfChain(), {});
                return ch?.strikes?.[sellStrike]?.[sellType]?.oi ?? null;
            })(),
            sell_oi2: null,
            regime: bd.institutionalRegime?.regime || null,
            bnf_breadth_pct: safeParseNB(NativeBridge.getBnfBreadth(), {})?.pct ?? null,
            dow_close: (JSON.parse(NativeBridge.getGlobalDirection() || '{}'))?.dowClose ?? null,
            crude_settle: (JSON.parse(NativeBridge.getGlobalDirection() || '{}'))?.crudeSettle ?? null,
            gap_sigma: bd.gapInfo?.sigma ?? null,
            minutes_since_open: API.minutesSinceOpen() ?? null,
            lot_size: lotSize,
            // Cost & calibration
            event_driven: document.getElementById('mt-event')?.checked || false
        }
    };

    const saved = await DB.insertTrade(trade);
    if (saved) {
        trade.id = saved.id;
        presentCloudSavedEntry(trade);
        if (!(JSON.parse(NativeBridge.getServiceStatus() || '{}').running)) startWatchLoop();
    } else {
        // Retry with essential fields only
        const essentialTrade = {
            strategy_type: trade.strategy_type,
            index_key: trade.index_key,
            expiry: trade.expiry,
            entry_date: trade.entry_date,
            entry_spot: trade.entry_spot,
            entry_vix: trade.entry_vix,
            entry_premium: trade.entry_premium,
            width: trade.width,
            sell_strike: trade.sell_strike,
            sell_type: trade.sell_type,
            sell_ltp: trade.sell_ltp,
            buy_strike: trade.buy_strike,
            buy_type: trade.buy_type,
            buy_ltp: trade.buy_ltp,
            max_profit: trade.max_profit,
            max_loss: trade.max_loss,
            is_credit: trade.is_credit,
            force_alignment: trade.force_alignment,
            entry_bias: trade.entry_bias,
            status: 'OPEN',
            current_pnl: 0,
            peak_pnl: 0,
            lots: 1,
            paper: isPaper,
            trade_mode: tradeMode
        };
        const retry = await DB.insertTrade(essentialTrade);
        if (retry) {
            trade.id = retry.id;
            presentCloudSavedEntry(trade);
            if (!(JSON.parse(NativeBridge.getServiceStatus() || '{}').running)) startWatchLoop();
            // Try to add full snapshot (non-blocking)
            DB.updateTrade(retry.id, {
                force_f1: trade.force_f1, force_f2: trade.force_f2, force_f3: trade.force_f3,
                entry_pcr: trade.entry_pcr, entry_bias_net: trade.entry_bias_net,
                entry_snapshot: trade.entry_snapshot
            }).catch(() => {});
        } else if (isPaper) {
            saveOfflinePaperEntry(trade);
        } else {
            alert('❌ Manual trade log failed! Check Debug panel for error.');
        }
    }
}

function paperCloseErrorMessage(error) {
    const code = String(error?.reason_code || error?.code || 'INTERNAL_ERROR');
    const labels = {
        TRADE_NOT_FOUND: 'the Paper trade was not found',
        PAPER_ONLY: 'this request is not a Paper trade',
        MARKET_SESSION_INACTIVE: 'the market session is inactive',
        LOT_AUTHORITY_UNRESOLVED: 'the dated contract lot could not be verified',
        STRUCTURE_INVALID: 'the complete strategy structure is unavailable',
        INSTRUMENT_KEY_MISSING: 'an option instrument key is missing',
        QUOTE_INCOMPLETE: 'one or more exit bid/ask quotes are incomplete',
        CROSSED_QUOTE: 'a crossed exit quote was returned',
        NON_POSITIVE_EXECUTABLE_QUOTE: 'an executable exit quote is non-positive',
        VALUATION_NOT_ACCEPTED: 'the fresh P1 valuation was not accepted',
        QUOTE_SOURCE_INVALID: 'one or more exit quotes failed source-time, exact-key, session or expiry validation',
        REQUEST_MISMATCH: 'the fresh quote belonged to another request',
        QUOTE_EXPIRED: 'the fresh quote expired before confirmation',
        TIMEOUT: 'the fresh quote did not arrive within 10 seconds',
        NATIVE_UNAVAILABLE: 'the native quote service is unavailable',
        INTERNAL_ERROR: 'the fresh quote service failed'
    };
    return `Paper position cannot be closed safely — ${labels[code] || 'the fresh exit quote is unavailable'} (${code}).`;
}

// B3 + owner decision 9 (2026-09-26). Newer APKs publish per-leg quote validity.
// VALID (or absent: older APKs, mixed-version compatibility) is accepted as before.
// INVALID is accepted only when the APK performed its one bounded refresh and
// explicitly labelled the close DEGRADED with a recorded reason; the close is then
// persisted with that label. Any other state is rejected (fail closed).
function paperCloseQuoteValidityAccepted(row) {
    const state = row?.quote_validity_state;
    if (state === undefined || state === null || state === 'VALID') return true;
    return state === 'INVALID'
        && row.close_quote_quality === 'DEGRADED'
        && typeof row.close_quote_degraded_reason === 'string'
        && row.close_quote_degraded_reason.trim().length > 0;
}

async function requestFreshPaperCloseQuote(tradeId) {
    const key = String(tradeId || '').trim();
    if (!key) throw Object.assign(new Error('TRADE_NOT_FOUND'), { reason_code: 'TRADE_NOT_FOUND' });
    const existing = PAPER_CLOSE_QUOTE_IN_FLIGHT.get(key);
    if (existing) return existing;

    const promise = (async () => {
        const bridge = nativeBridge();
        if (!bridge || typeof bridge.requestPaperCloseQuote !== 'function' || typeof bridge.getPaperCloseQuote !== 'function') {
            throw Object.assign(new Error('NATIVE_UNAVAILABLE'), { reason_code: 'NATIVE_UNAVAILABLE' });
        }
        const request = safeParseNB(bridge.requestPaperCloseQuote(key), null);
        if (!request?.ok || !request.request_id || String(request.trade_id) !== key) {
            const reason = request?.reason_code || 'REQUEST_MISMATCH';
            throw Object.assign(new Error(reason), { reason_code: reason });
        }
        const requestId = String(request.request_id);
        const started = Date.now();
        while (Date.now() - started <= 10000) {
            const row = safeParseNB(bridge.getPaperCloseQuote(requestId), null);
            if (!row || String(row.request_id || '') !== requestId || String(row.trade_id || '') !== key) {
                throw Object.assign(new Error('REQUEST_MISMATCH'), { reason_code: 'REQUEST_MISMATCH' });
            }
            const status = String(row.status || '').toUpperCase();
            if (status === 'FAILED' || status === 'EXPIRED') {
                throw Object.assign(new Error(row.reason_code || status), { reason_code: row.reason_code || status });
            }
            if (status === 'READY') {
                const numeric = ['executable_close_premium', 'gross_close_pnl', 'quoted_at_ms', 'expires_at_ms'];
                const validNumbers = numeric.every(name => Number.isFinite(Number(row[name])));
                const valid = row.contract_version === 'paper_close_quote_v1'
                    && row.valuation_quality === 'OK'
                    && row.mark_basis === 'EXECUTABLE'
                    && validNumbers
                    && Number(row.leg_count) === Number(row.expected_leg_count)
                    // B3 + decision 9: see paperCloseQuoteValidityAccepted.
                    && paperCloseQuoteValidityAccepted(row)
                    && Date.now() < Number(row.expires_at_ms);
                if (!valid) {
                    const reason = Date.now() >= Number(row.expires_at_ms) ? 'QUOTE_EXPIRED' : 'VALUATION_NOT_ACCEPTED';
                    throw Object.assign(new Error(reason), { reason_code: reason });
                }
                return row;
            }
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        throw Object.assign(new Error('TIMEOUT'), { reason_code: 'TIMEOUT' });
    })();
    PAPER_CLOSE_QUOTE_IN_FLIGHT.set(key, promise);
    try {
        return await promise;
    } finally {
        PAPER_CLOSE_QUOTE_IN_FLIGHT.delete(key);
    }
}

function setPaperCloseBusy(tradeId, busy) {
    STATE._paperCloseQuoteBusyTradeId = busy ? String(tradeId) : null;
    renderAll();
}


    // Batch A REJECT accuracy: persist button provenance distinctly from Brain BOOK.

/**
 * R3: build fallback patch for updateTrade. Never strips close_trace_json.
 * Optional friction/net fields may be dropped when schema lacks those columns.
 */
function buildTradeUpdateFallbackPatch(patch) {
    const optionalAdditiveCloseFields = [
        'friction_cost',
        'friction_breakdown_json',
        'net_pnl',
        'net_won',
        'friction_version'
    ];
    const fallbackPatch = { ...(patch || {}) };
    optionalAdditiveCloseFields.forEach(k => { delete fallbackPatch[k]; });
    return fallbackPatch;
}

/**
 * R3: a fallback that drops close_trace_json must not be treated as success.
 */
function shouldAcceptTradeUpdateFallback(originalPatch, fallbackPatch) {
    const had = !!(originalPatch && Object.prototype.hasOwnProperty.call(originalPatch, 'close_trace_json'));
    const kept = !!(fallbackPatch && Object.prototype.hasOwnProperty.call(fallbackPatch, 'close_trace_json'));
    if (had && !kept) return false;
    return true;
}

function assertPersistedCloseReasonProvenance(reason) {
        const r = String(reason || '');
        if (r === 'manual_book_profit_button') {
            // Button provenance — NOT proof Brain emitted BOOK.
            return { close_reason: r, brain_book_event: false, provenance: 'manual_book_profit_button' };
        }
        if (r === 'Brain said ' + 'BOOK' || /brain\s+said\s+book/i.test(r)) {
            throw new Error('close_reason_must_not_claim_brain_BOOK_without_event');
        }
        return { close_reason: r, brain_book_event: false, provenance: 'other_manual_or_rule' };
    }

async function closeTrade(tradeId, exitReason) {
    const trade = findOpenTradeById(tradeId);
    if (!trade) {
        console.warn('closeTrade: trade not found:', tradeId);
        alert('Trade not found. Try refreshing. If the card is still visible, wait for one poll and try again.');
        return;
    }

    // Confirmation
    const isPaper = trade.paper;
    const prefix = isPaper ? '📋 Paper' : '📌 Real';
    let grossClosePnl = currentPnlValue(trade);
    let currentPremium = asFiniteNumber(trade.current_premium);
    const valuationQuality = String(trade.valuation_quality || '').trim().toLowerCase();
    let paperCloseQuote = null;
    if (isPaper) {
        setPaperCloseBusy(tradeId, true);
        try {
            paperCloseQuote = await requestFreshPaperCloseQuote(tradeId);
            grossClosePnl = asFiniteNumber(paperCloseQuote.gross_close_pnl);
            currentPremium = asFiniteNumber(paperCloseQuote.executable_close_premium);
            if (grossClosePnl === null || currentPremium === null) {
                throw Object.assign(new Error('VALUATION_NOT_ACCEPTED'), { reason_code: 'VALUATION_NOT_ACCEPTED' });
            }
            // The fresh quote is authoritative for this close only. It does not
            // promote the periodic display cache into an execution source.
            trade.current_pnl = grossClosePnl;
            trade.current_premium = currentPremium;
            trade.valuation_quality = 'full';
        } catch (error) {
            alert(paperCloseErrorMessage(error));
            return;
        } finally {
            setPaperCloseBusy(tradeId, false);
        }
    } else {
        if (grossClosePnl === null) {
            alert('Position cannot be valued right now — no current P&L is available. Close is blocked so the app does not write a fake zero-P&L label. Wait for the next quote/poll or refresh before closing.');
            return;
        }
    }
    // A detached request-local value prevents concurrent closes and later polls from
    // changing which legs supplied fees and persisted evidence.
    const closeContext = isPaper ? { ...trade, accepted_paper_close_quote: JSON.parse(JSON.stringify(paperCloseQuote)) } : trade;
    const paperPnl = isPaper ? buildPaperPnlBreakdown(closeContext) : null;
    const netClosePnl = isPaper ? paperPnl.netIfClosedNow : null;
    const displayClosePnl = isPaper && netClosePnl !== null ? netClosePnl : grossClosePnl;
    const confirmMsg = isPaper
        ? `${prefix}: Close ${trade.index_key} ${friendlyType(trade.strategy_type)} ${trade.sell_strike}?\nGross MTM: ${moneyOrUnavailable(paperPnl.grossMtm)}\nEst. round-trip cost: ${moneyOrUnavailable(paperPnl.estimatedRoundTripCost)}\nNet if closed now: ${moneyOrUnavailable(paperPnl.netIfClosedNow)}${paperCloseQuote?.close_quote_quality === 'DEGRADED' ? `\n⚠️ DEGRADED close quote (still invalid after one refresh): ${paperCloseQuote.close_quote_degraded_reason}` : ''}`
        : `${prefix}: Close ${trade.index_key} ${friendlyType(trade.strategy_type)} ${trade.sell_strike}?\nP&L: ₹${trade.current_pnl ?? 'unknown'}`;
    if (!confirm(confirmMsg)) return;

    if (isPaper && Date.now() >= Number(paperCloseQuote?.expires_at_ms || 0)) {
        // Re-enter the Paper path so the confirmation displays the new quote;
        // the recursive call requests exactly one new quote; never silently
        // close using an expired value.
        return closeTrade(tradeId, exitReason);
    }

    const ev12Experiment = isEvRuleBTrade(trade);
    const ordinaryPaper = isPaper && !ev12Experiment;
    let nativeCloseSaved = false;
    try {
        const latestPoll = latestPollData();
        // Calculate hold duration
        let holdDuration = '';
        if (trade.entry_date) {
            const mins = Math.floor((Date.now() - new Date(trade.entry_date).getTime()) / 60000);
            if (mins < 60) holdDuration = `${mins}m`;
            else if (mins < 1440) holdDuration = `${Math.floor(mins / 60)}h ${mins % 60}m`;
            else holdDuration = `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`;
        }

        const isBNF = trade.index_key === 'BNF';
        const bnfChain = readNativeJson('getBnfChain', {});
        const nfChain = readNativeJson('getNfChain', {});
        const chain = isBNF ? bnfChain : nfChain;
        const minsOpen = typeof API?.minutesSinceOpen === 'function' ? API.minutesSinceOpen() : null;

        const validatedRow = isPaper ? readValidatedExtrema([trade])[String(trade.id)] : null;

        // Experiment trades retain their arbitration and rollback flow. Ordinary Paper must remain open
        // until the complete native close (history, pending ledger and removal) is acknowledged.
        if (!ordinaryPaper) {
            removeOpenTradeFromState(tradeId);
            renderAll();
        }

        const grossWon = grossClosePnl > 0;
        const netWon = isPaper && netClosePnl !== null ? netClosePnl > 0 : null;
        const exitDateIso = new Date().toISOString();

        // G3: one normalized close extrema payload for server / native / retry
        // (top-level peak_pnl was previously omitted — trough only).
        const closeExtrema = buildNormalizedCloseExtremaPayload(
            isPaper ? withValidatedExtrema(trade, validatedRow) : trade, { exit_date: exitDateIso });

        // Now update Supabase in background (non-blocking)
        const closePatch = {
            status: 'CLOSED',
            exit_date: exitDateIso,
            actual_pnl: grossClosePnl,
            canonical_won: grossWon,
            outcome_h2: grossWon ? 1 : 0,
            friction_cost: isPaper ? paperPnl.estimatedRoundTripCost : null,
            friction_breakdown_json: isPaper ? paperPnl.frictionBreakdown : null,
            net_pnl: isPaper ? netClosePnl : null,
            net_won: isPaper ? netWon : null,
            friction_version: isPaper ? (paperPnl.frictionBreakdown?.friction_version || 'G2_v1') : null,
            exit_premium: currentPremium,
            exit_reason: assertPersistedCloseReasonProvenance(exitReason).close_reason,
            // Provenance lives inside close_trace_json (established JSONB) — not a
            // top-level trades_v2 column (no schema change / update-fallback drop).
            paper_close_reason_quality: null,
            paper_thesis_break_type: null,
            paper_rule_followed: null,
            paper_close_note: null,
            exit_vix: latestPoll?.vix ?? trade.current_vix ?? null,
            exit_atm_iv: isBNF ? (latestPoll?.bnfAtmIv ?? null) : (latestPoll?.nfAtmIv ?? nfChain?.atmIv ?? null),
            exit_force_alignment: trade.forces?.aligned ?? trade.force_alignment ?? null,
            exit_hold_minutes: trade.entry_date ? Math.floor((Date.now() - new Date(trade.entry_date).getTime()) / 60000) : null,
            exit_spot: trade.current_spot ?? null,
            exit_pcr: isBNF ? (latestPoll?.nearAtmPCR ?? latestPoll?.pcr ?? null) : (latestPoll?.nfNearAtmPCR ?? nfChain?.nearAtmPCR ?? null),
            exit_bias: latestPoll?.bias?.label ?? null,
            // G3: persist BOTH gross extrema at top-level (basis remains GROSS_MTM).
            // Validity/meta live in close_trace_json + journey_stats (no new trades_v2 columns required).
            peak_pnl: closeExtrema.peak_pnl,
            trough_pnl: closeExtrema.trough_pnl,
            poll_count: trade.poll_count ?? null,
            close_trace_json: {
                source: 'manual_close',
                capture_phase: 'POSITION_P1',
                policy_version: 'POSITION_POLICY_V1',
                friction_version: isPaper ? (paperPnl.frictionBreakdown?.friction_version || 'G2_v1') : null,
                exit_reason: exitReason || 'Manual',
                close_reason_provenance: assertPersistedCloseReasonProvenance(exitReason),
                closed_at: exitDateIso,
                close_pnl: displayClosePnl,
                gross_mtm_close: grossClosePnl,
                friction_cost: isPaper ? paperPnl.estimatedRoundTripCost : null,
                net_pnl: isPaper ? netClosePnl : null,
                net_won: isPaper ? netWon : null,
                exit_premium: isPaper ? currentPremium : (trade.current_premium ?? null),
                paper_close_quote: isPaper ? closeContext.accepted_paper_close_quote : null,
                peak_pnl: closeExtrema.peak_pnl,
                trough_pnl: closeExtrema.trough_pnl,
                peak_pnl_validity: closeExtrema.peak_pnl_validity,
                trough_pnl_validity: closeExtrema.trough_pnl_validity,
                extrema_basis: closeExtrema.extrema_basis,
                extrema_unit: closeExtrema.extrema_unit,
                close_extrema_meta: closeExtrema.close_extrema_meta,
                poll_count: trade.poll_count ?? null,
                trade_mode: trade.trade_mode ?? null,
                paper: !!trade.paper,
                position_tick_capture: {
                    expected_table: 'position_ticks',
                    cadence_seconds: 60,
                    mark_basis: 'EXECUTABLE_SIDE'
                }
            },

            // ═══ EXIT SNAPSHOT — full market state at close (JSONB) ═══
            exit_snapshot: {
                spot: trade.current_spot ?? null,
                vix: latestPoll?.vix ?? trade.current_vix ?? null,
                atm_iv: isBNF ? (latestPoll?.bnfAtmIv ?? null) : (latestPoll?.nfAtmIv ?? null),
                near_atm_pcr: isBNF ? (latestPoll?.nearAtmPCR ?? null) : (latestPoll?.nfNearAtmPCR ?? nfChain?.nearAtmPCR ?? null),
                futures_premium: isBNF ? (latestPoll?.futuresPremBnf ?? null) : (latestPoll?.futuresPremNf ?? null),
                iv_percentile: latestPoll?.ivPercentile ?? null,
                call_wall: isBNF ? (latestPoll?.bnfCallWall ?? null) : (nfChain?.callWallStrike ?? null),
                put_wall: isBNF ? (latestPoll?.bnfPutWall ?? null) : (nfChain?.putWallStrike ?? null),
                max_pain: isBNF ? (latestPoll?.maxPainBnf ?? null) : (nfChain?.maxPain ?? null),
                sell_oi: chain?.strikes?.[trade.sell_strike]?.[trade.sell_type]?.oi ?? null,
                bias: latestPoll?.bias?.label ?? null,
                bias_net: latestPoll?.bias?.net ?? null,
                bias_signals: latestPoll?.bias?.signals?.map(s => ({ n: s.name, d: s.dir })) || [],
                force_f1: trade.forces?.f1 ?? trade.force_f1 ?? null,
                force_f2: trade.forces?.f2 ?? trade.force_f2 ?? null,
                force_f3: trade.forces?.f3 ?? trade.force_f3 ?? null,
                regime: bd.institutionalRegime?.regime ?? null,
                spot_sigma: latestPoll?.spotSigma ?? null,
                minutes_since_open: minsOpen,
                premium: isPaper ? currentPremium : (trade.current_premium ?? null),
                drift_from_morning: STATE.biasDrift ?? 0,
                gross_mtm_close: grossClosePnl,
                estimated_round_trip_cost: isPaper ? paperPnl.estimatedRoundTripCost : null,
                net_if_closed_now: isPaper ? netClosePnl : null,
                close_leg_quotes: isPaper ? buildCloseLegQuotes(closeContext) : null,
                accepted_paper_close_quote: isPaper ? closeContext.accepted_paper_close_quote : null,
                friction_breakdown: isPaper ? paperPnl.frictionBreakdown : null
            },
            paper_discipline: null,

            // ═══ JOURNEY STATS — aggregated metrics during holding (JSONB) ═══
            journey_stats: {
                spot_high: trade._journey?.spot_high ?? null,
                spot_low: trade._journey?.spot_low ?? null,
                spot_range: (trade._journey?.spot_high && trade._journey?.spot_low) ? Math.round(trade._journey.spot_high - trade._journey.spot_low) : null,
                max_ci: trade._journey?.max_ci ?? null,
                min_ci: trade._journey?.min_ci ?? null,
                forces_changed_count: trade._journey?.forces_changed_count ?? 0,
                peak_pnl: closeExtrema.peak_pnl,
                trough_pnl: closeExtrema.trough_pnl,
                peak_pnl_validity: closeExtrema.peak_pnl_validity,
                trough_pnl_validity: closeExtrema.trough_pnl_validity,
                extrema_basis: closeExtrema.extrema_basis,
                close_extrema_meta: closeExtrema.close_extrema_meta,
                drawdown_from_peak: (closeExtrema.peak_pnl !== null && closeExtrema.trough_pnl !== null && closeExtrema.peak_pnl > 0 && closeExtrema.trough_pnl < closeExtrema.peak_pnl)
                    ? closeExtrema.peak_pnl - closeExtrema.trough_pnl
                    : null,
                recovery: (closeExtrema.trough_pnl !== null && closeExtrema.trough_pnl < 0 && grossClosePnl > 0),
                poll_count: trade.poll_count ?? 0,
                pnl_per_poll: trade.poll_count > 0 ? Math.round(grossClosePnl / trade.poll_count) : 0,
                timeline: trade._journey?.timeline || []
            }
        };
        // Attach extrema validity for native/retry journal (not trades_v2 columns).
        closePatch.peak_pnl_validity = closeExtrema.peak_pnl_validity;
        closePatch.trough_pnl_validity = closeExtrema.trough_pnl_validity;
        closePatch.extrema_basis = closeExtrema.extrema_basis;
        closePatch.extrema_unit = closeExtrema.extrema_unit;
        closePatch.extrema_source = closeExtrema.extrema_source;
        closePatch.extrema_contract_version = closeExtrema.extrema_contract_version;
        closePatch.close_extrema_meta = closeExtrema.close_extrema_meta;

        // EV12 (Codex C2): a manual close of a Rule B experiment trade goes through the SAME conditional arbitration as
        // the Rule B writer (journal -> status='OPEN' update -> digest readback). It is recorded natively as closed
        // only once the manual writer is proven to have won; it never overwrites a confirmed Rule B close.
        const localOnly = ordinaryPaper && trade.local_only === true;
        // Keep the exact pending cloud update in the same durable native record when a cloud row exists.
        const remoteClosePatch = { ...closePatch };
        for (const key of ['peak_pnl_validity', 'trough_pnl_validity', 'extrema_basis', 'extrema_unit', 'extrema_source', 'extrema_contract_version', 'close_extrema_meta']) {
            delete remoteClosePatch[key];
        }
        if (ordinaryPaper) {
            nativeCloseSaved = recordClosedTradeToNative(trade, closePatch, localOnly ? null : remoteClosePatch);
            if (!nativeCloseSaved) {
                addNotificationLog('Paper close not saved', `${trade.id}: the device did not confirm the close. The position remains open; try again.`, 'urgent');
                alert('Paper close was not saved. The position remains open. You can try again.');
                return;
            }
            removeOpenTradeFromState(tradeId, { alreadyRemovedNatively: openTradeCommandsAvailable() });
            renderAll();
        } else if (!ev12Experiment) {
            recordClosedTradeToNative(trade, closePatch);
        }
        if (ev12Experiment) {
            const arb = await ev12ManualClose(trade, closePatch, remoteClosePatch);
            if (arb.state === 'RULE_B_WON') {
                addNotificationLog('Rule B close already recorded', `${trade.id}: the Rule B exit closed this experiment trade first; your manual close was not applied.`, 'entry');
                applyRuleBFills();
                renderAll();
                return;
            }
            if (arb.state === 'NOT_RECORDED') {
                // nothing durable was written: the position stays open under Rule B (restored immediately: an allowed rollback)
                ev12InstallOpen(trade, { restore: true });
                addNotificationLog('Experiment close not recorded', `${trade.id}: manual close could not be saved (${arb.reason}); Rule B keeps the position. Try again.`, 'urgent');
                applyRuleBFills();
                renderAll();
                return;
            }
            if (arb.state !== 'MANUAL_WON') {
                addNotificationLog('Experiment close pending', `${trade.id}: manual close journaled (${arb.reason || arb.state}); retried automatically.`, 'urgent');
                renderAll();
                return;
            }
            // won: the shared update below rewrites the IDENTICAL journaled manual patch (idempotent, same digest)
            if (arb.patch) Object.assign(remoteClosePatch, arb.patch);
        }
        const closeSynced = !localOnly && await DB.updateTrade(trade.id, remoteClosePatch);
        if (!closeSynced && !localOnly) {
            addNotificationLog('Trade Close Sync Failed', `${trade.id}: closed locally but Supabase update failed. Check Logs tab.`, 'urgent');
        }

        addNotificationLog(
            `${prefix} Trade Closed`,
            `${trade.index_key} ${friendlyType(trade.strategy_type)} ${trade.sell_strike} ${trade.trade_mode ? `[${trade.trade_mode}]` : ''} ${isPaper ? `Gross closed: ₹${grossClosePnl}; net: ${netClosePnl === null ? 'unavailable' : `₹${netClosePnl}`} (cost ${paperPnl.estimatedRoundTripCost === null ? 'unavailable' : `₹${paperPnl.estimatedRoundTripCost}`}).` : `P&L: ₹${trade.current_pnl}.`}${holdDuration ? ` Held: ${holdDuration}.` : ''} Reason: ${exitReason || 'Manual'}`,
            displayClosePnl >= 0 ? 'entry' : 'urgent'
        );

        // b105: Fill ML outcome for calibration tracking
        if (trade.id && DB.supabase) {
            const outcomeUpdate = {
                canonical_won:      grossWon,
                won:                grossWon,
                outcome_h2:         grossWon ? 1 : 0,
                outcome_pct_of_max: (trade.max_profit > 0)
                    ? Math.round((grossClosePnl / trade.max_profit) * 10000) / 10000
                    : null,
                actual_pnl:         grossClosePnl,
                peak_pnl:           closeExtrema.peak_pnl,
                trough_pnl:         closeExtrema.trough_pnl,
                hold_minutes:       trade.entry_date ? Math.floor((Date.now() - new Date(trade.entry_date).getTime()) / 60000) : null,
                exit_reason:        exitReason || 'Manual',
                paper_reason_quality: null,
                paper_thesis_break_type: null,
                paper_rule_followed: null,
                exit_vix:           latestPoll?.vix ?? null,
                exit_pcr:           latestPoll?.pcr ?? null,
                ci_min:             trade._journey?.min_ci ?? null,
                ci_max:             trade._journey?.max_ci ?? null,
                closed_at:          new Date().toISOString(),
            };
            DB.supabase.from('ml_decisions').update(outcomeUpdate).eq('trade_id', trade.id)
              .then(({error}) => {
                  if (!error) return;
                  const legacyUpdate = { ...outcomeUpdate };
                  delete legacyUpdate.canonical_won;
                  delete legacyUpdate.outcome_h2;
                  DB.supabase.from('ml_decisions').update(legacyUpdate).eq('trade_id', trade.id)
                    .then(({error: legacyError}) => {
                        if (legacyError) console.warn('[ML] ml_decisions outcome fill failed:', legacyError.message);
                    });
              });
        }
    } catch (err) {
        console.error('closeTrade error:', err);
        if (ordinaryPaper) {
            alert(nativeCloseSaved
                ? `Paper close saved on this device. Supabase sync was not confirmed: ${err.message}`
                : `Paper close was not saved. The position remains open: ${err.message}`);
            return;
        }
        removeOpenTradeFromState(tradeId);
        renderAll();
        alert(`Exit logged locally. Supabase sync may have failed: ${err.message}`);
    }
}


// ═══════════════════════════════════════════════════════════════
// IMPLIED-EV v1.2 PAPER EXPERIMENT (Grok handoff 2026-10-13)
// Paper only. Off by default (NativeBridge.evSetMode). The recommendation is labelled
// EXPERIMENTAL and never touches the v7 watchlist, ranking, gates, sizing or Real trading.
// Accept = user tap -> native fresh-quote revalidation -> Paper trade with frozen Rule B policy.
// Exit = native Rule B ledger (planned exit 15:15–15:28 IST) -> idempotent Paper close here.
// ═══════════════════════════════════════════════════════════════
const EV12_POLICY_ID = 'paper_rule_b_v1';
const EV12_SOURCE_LABEL = 'IMPLIED_EV_V12_EXPERIMENT';
const EV12_TYPE_BY_FAMILY = { IB: 'IRON_BUTTERFLY', IC: 'IRON_CONDOR', BP: 'BULL_PUT', BC: 'BEAR_CALL', BCD: 'BULL_CALL', BPD: 'BEAR_PUT' };
const EV12_CREDIT_FAMILIES = new Set(['IB', 'IC', 'BP', 'BC']);

function ev12Escape(v) {
    return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function isEvRuleBTrade(t) {
    let es = t?.entry_snapshot;
    if (typeof es === 'string') { try { es = JSON.parse(es); } catch (_) { es = null; } }
    return !!(t && t.paper && es && es.position_policy_id === EV12_POLICY_ID);
}

function ev12EntrySnapshot(t) {
    let es = t?.entry_snapshot;
    if (typeof es === 'string') { try { es = JSON.parse(es); } catch (_) { es = null; } }
    return es && typeof es === 'object' ? es : {};
}

function ev12PlannedExitLabel(t) {
    const es = ev12EntrySnapshot(t);
    return `Planned exit ${es.planned_exit_session || '?'} 15:15 IST (Rule B)`;
}

function ev12View() {
    const ev = bd && bd.implied_ev_v12;
    return ev && typeof ev === 'object' && ev.source_label === EV12_SOURCE_LABEL ? ev : null;
}

function ev12CapitalAvailable() {
    const used = currentOpenTrades().filter(isEvRuleBTrade)
        .reduce((a, t) => a + (Number(ev12EntrySnapshot(t).risk_allowance_at_acceptance) || Number(t.max_loss) || 0), 0);
    return Math.max(0, Number(C.CAPITAL) - used);
}

// ═══════════════════════════════════════════════════════════════
// BNF Paper card. Read-only view of the ONE decision the Android poll authority wrote (getBnfPaperCard).
// The PWA computes nothing here: no forecast, no price, no fill. Taps only write owner settings via the bridge.
// ═══════════════════════════════════════════════════════════════
function bnfPaperCardView() {
    const card = readNativeJson('getBnfPaperCard', null);
    return card && typeof card === 'object' && card.decision_id ? card : null;
}

function bnfPaperRupees(v) {
    const n = Number(v);
    return Number.isFinite(n) ? '₹' + Math.round(n).toLocaleString('en-IN') : '—';
}

function bnfPaperSetSetting(patch) {
    const bridge = nativeBridge();
    if (!bridge || typeof bridge.setBnfPaperSettings !== 'function') return false;
    let cur = {};
    try { cur = safeParseNB(bridge.getBnfPaperSettings ? bridge.getBnfPaperSettings() : '{}', {}) || {}; } catch (e) { cur = {}; }
    return !!bridge.setBnfPaperSettings(JSON.stringify(Object.assign({}, cur, patch)));
}

// The tap names the EXACT decision and legs shown (decision_id + legs_signature). The app consumes it once, durably, and
// re-validates fresh quotes, affordability, risk and margin at admission; a changed recommendation expires the request.
function bnfPaperAdmitTap(decisionId, legsSignature) {
    const bridge = nativeBridge();
    if (!bridge || typeof bridge.requestBnfPaperAdmission !== 'function') { alert('Paper admission is not available in this build.'); return; }
    let res = null;
    try { res = safeParseNB(bridge.requestBnfPaperAdmission(String(decisionId), String(legsSignature)), null); } catch (e) { res = null; }
    const r = res && res.request ? res.request : { status: 'ERROR', reason: 'NO_RESPONSE' };
    // The bridge returns at once with a durable PENDING request; fresh quotes, funds, risk and margin are checked on a
    // background worker. Follow the persisted state on the card instead of waiting here.
    STATE.bnfPaperLastTap = { decision_id: String(decisionId), status: r.status, reason: r.reason || null, since: Date.now() };
    renderBnfPaperCard();
    bnfPaperFollowRequest(String(decisionId));
}

const BNF_PAPER_TERMINAL = /^(ADMITTED|REFUSED|EXPIRED|REJECTED|ERROR)/;
function bnfPaperFollowRequest(decisionId, tries = 0) {
    const c = bnfPaperCardView();
    const lr = c && c.last_request && c.last_request.decision_id === decisionId ? c.last_request : null;
    if (lr) STATE.bnfPaperLastTap = Object.assign({}, STATE.bnfPaperLastTap, { status: lr.status, reason: lr.reason || null });
    renderBnfPaperCard();
    const done = lr && BNF_PAPER_TERMINAL.test(String(lr.status));
    // PENDING can persist (e.g. waiting for funds); stop following after ~90 s, the card still shows the state on every poll.
    if (!done && tries < 60) setTimeout(() => bnfPaperFollowRequest(decisionId, tries + 1), 1500);
}

function bnfPaperConfirmClose(planId) {
    if (!planId || !confirm('Close this Paper position now? Both legs close together on fresh quotes; if one leg cannot fill yet it stays pending and retries.')) return;
    const bridge = nativeBridge();
    if (!bridge || typeof bridge.requestBnfPaperClose !== 'function') { alert('Close is not available in this build.'); return; }
    let res = null;
    try { res = safeParseNB(bridge.requestBnfPaperClose(String(planId)), null); } catch (e) { res = null; }
    const r = res && res.request ? res.request : { status: 'ERROR' };
    STATE.bnfPaperLastTap = { decision_id: '', status: 'CLOSE_' + r.status, reason: r.reason || null, since: Date.now() };
    renderBnfPaperCard();
    bnfPaperFollowClose(String(planId));
}

function bnfPaperFollowClose(planId, tries = 0) {
    const c = bnfPaperCardView();
    const pos = c && (c.positions || []).find(p => p.plan_id === planId);
    renderBnfPaperCard();
    if ((!pos || /^(OPEN|EXIT_PENDING)$/.test(String(pos.status))) && tries < 40) setTimeout(() => bnfPaperFollowClose(planId, tries + 1), 1500);
}

function bnfPaperSubmitSettlement(expiry) {
    const v = parseFloat(document.getElementById('bnfp-settle-val')?.value);
    const ref = (document.getElementById('bnfp-settle-ref')?.value || '').trim() || 'owner entry';
    const bridge = nativeBridge();
    if (!Number.isFinite(v) || v <= 0 || !expiry || !bridge || typeof bridge.setBnfPaperSettlementValue !== 'function') { alert('Enter the official settlement value.'); return; }
    if (!confirm('Record ' + v + ' as the official settlement value for ' + expiry + '? It will be booked once.')) return;
    const res = safeParseNB(bridge.setBnfPaperSettlementValue(String(expiry), v, ref), null) || {};
    STATE.bnfPaperLastTap = { decision_id: '', status: (res.queued || res.stored) ? 'SETTLEMENT_VALUE_QUEUED_BOOKED_BY_NEXT_POLL' : 'SETTLEMENT_VALUE_NOT_STORED', reason: res.status || res.reason || null };
    renderBnfPaperCard();
}

function bnfPaperParseField(id, label, errors, { allowZero = true } = {}) {
    const raw = (document.getElementById(id)?.value ?? '').trim();
    if (raw === '') return undefined;                           // untouched/blank: keep what is stored, say it is still missing
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0 || (!allowZero && v === 0)) { errors.push(label + ': enter a number' + (allowZero ? ' ≥ 0' : ' > 0')); return null; }
    return v;
}

function bnfPaperSaveSettings() {
    const cur = readNativeJson('getBnfPaperSettings', {}) || {};
    const errors = [], patch = { auto_admit_paper_entries: !!document.getElementById('bnfp-auto')?.checked };
    // rate: a new rate needs a provenance; an existing provenance is RETAINED when only the rate changes
    const rate = bnfPaperParseField('bnfp-rate', 'Discount rate %', errors);
    const prov = (document.getElementById('bnfp-rate-prov')?.value || '').trim() || cur.rate_provenance || '';
    if (rate !== undefined && rate !== null) {
        if (!prov) errors.push('Rate source/date: required with a rate');
        else { patch.rate = rate / 100; patch.rate_provenance = prov; }
    } else if (rate === undefined && (document.getElementById('bnfp-rate-prov')?.value || '').trim() && cur.rate != null) {
        patch.rate_provenance = prov;
    }
    // budgets: each field saved on its own; blanks keep the stored value; the card says which are still missing
    const budgets = Object.assign({}, cur.budgets || {});
    // The per-trade capital cap was REMOVED by the owner (2026-12-07): the only per-trade limit is available capital, derived natively.
    const fields = [['bnfp-loss', 'Max planned loss', 'max_loss_budget_rupees'],
                    ['bnfp-worst', 'Max worst-case loss', 'max_worst_case_loss_rupees'], ['bnfp-port', 'Portfolio max loss', 'portfolio_max_loss_rupees']];
    for (const [id, label, key] of fields) {
        const v = bnfPaperParseField(id, label, errors);
        if (v !== undefined && v !== null) budgets[key] = v;
    }
    budgets.settings_source = 'OWNER_ENTERED_' + new Date().toISOString().slice(0, 10);
    patch.budgets = budgets;
    // The Paper account is NOT part of an ordinary save: re-sending it would move its as_of and drop already-booked P&L. It only
    // changes through the explicit reset below (and the native layer ignores any account in an ordinary save anyway).
    if (errors.length) { STATE.bnfPaperSettingsMsg = { ok: false, lines: errors }; renderBnfPaperCard(); return; }
    const saved = bnfPaperSetSetting(patch);
    const missing = [];
    if (patch.rate == null && cur.rate == null) missing.push('discount rate');
    for (const [, label, key] of fields) if (budgets[key] == null) missing.push(label);
    if (!(patch.paper_account || cur.paper_account)) missing.push('Paper account balance (or broker funds)');
    STATE.bnfPaperSettingsMsg = { ok: !!saved, lines: [saved ? 'Saved.' : 'Could not save.'].concat(missing.length ? ['Still missing: ' + missing.join(', ')] : []) };
    renderBnfPaperCard();
}

function bnfPaperResetAccount() {
    const bridge = nativeBridge();
    const v = bnfPaperParseField('bnfp-reset-bal', 'New Paper account balance', []);
    if (!bridge || typeof bridge.resetBnfPaperAccount !== 'function') { STATE.bnfPaperSettingsMsg = { ok: false, lines: ['Account reset is not available in this build.'] }; renderBnfPaperCard(); return; }
    if (v === undefined || v === null) { STATE.bnfPaperSettingsMsg = { ok: false, lines: ['New Paper account balance: enter a number.'] }; renderBnfPaperCard(); return; }
    if (!window.confirm('Set the Paper account to ' + bnfPaperRupees(v) + ' as of now?\n\nEnter your CURRENT total (gains and losses already booked included). Closed positions up to now are NOT added again; later closes are. Reserved capital for open positions is unaffected.')) return;
    const r = safeParseNB(bridge.resetBnfPaperAccount(v), {}) || {};
    STATE.bnfPaperSettingsMsg = r.ok ? { ok: true, lines: ['Paper account set to ' + bnfPaperRupees(v) + ' as of now.'] } : { ok: false, lines: ['Not reset: ' + (r.reason || 'unknown')] };
    renderBnfPaperCard();
}

function bnfPaperSettingsForm() {
    const cur = readNativeJson('getBnfPaperSettings', {}) || {};
    const b = cur.budgets || {};
    const f = (id, label, v) => `<label style="font-size:11px;display:block;margin-top:4px">${label}
        <input id="${id}" type="number" min="0" step="any" value="${v == null ? '' : escapeHtml(String(v))}" style="width:130px;margin-left:6px"></label>`;
    const acct = cur.paper_account;
    const card0 = bnfPaperCardView();
    const k0 = card0 && card0.capital && card0.capital.basis === 'PAPER_ACCOUNT_BALANCE' ? card0.capital : null;
    const acctLine = acct ? `stated ${bnfPaperRupees(acct.balance_rupees)} as of ${acct.as_of_ms ? new Date(acct.as_of_ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'unknown time'}${k0 ? ` · booked since ${bnfPaperRupees(k0.realized_since_rupees)} → available ${bnfPaperRupees(k0.available_rupees)}` : ''}` : 'not set (enter your current total to start)';
    const m = STATE.bnfPaperSettingsMsg;
    const msg = m ? `<div style="font-size:11px;margin-top:4px;color:${m.ok ? '#16a34a' : '#dc2626'}">${m.lines.map(escapeHtml).join('<br>')}</div>` : '';
    return `<details ${m ? 'open' : ''} style="margin-top:8px"><summary style="font-size:12px;cursor:pointer">Paper limits and inputs (owner settings)</summary>
        ${f('bnfp-rate', 'Discount rate % p.a.', cur.rate == null ? '' : cur.rate * 100)}
        <label style="font-size:11px;display:block;margin-top:4px">Rate source/date
            <input id="bnfp-rate-prov" type="text" value="${escapeHtml(String(cur.rate_provenance || ''))}" placeholder="e.g. RBI 91d T-bill 2026-12-05" style="width:200px;margin-left:6px"></label>
        ${f('bnfp-loss', 'Max planned loss ₹', b.max_loss_budget_rupees)}
        ${f('bnfp-worst', 'Max worst-case loss ₹', b.max_worst_case_loss_rupees)}
        ${f('bnfp-port', 'Portfolio max loss ₹', b.portfolio_max_loss_rupees)}
        <div style="font-size:11px;margin-top:8px"><b>Paper account</b>: ${acctLine}</div>
        <label style="font-size:11px;display:block;margin-top:4px">Reset to current total ₹
            <input id="bnfp-reset-bal" type="number" min="0" step="any" style="width:130px;margin-left:6px"></label>
        <button onclick="bnfPaperResetAccount()" style="margin-top:4px;padding:3px 10px;font-size:11px;border:1px solid var(--border);background:transparent;border-radius:6px">Reset Paper account…</button>
        <div style="font-size:11px;color:var(--text-muted)">Saving limits never changes the account. A reset restates your current total; earlier closes are not added again.</div>
        <label style="font-size:11px;display:block;margin-top:6px"><input id="bnfp-auto" type="checkbox" ${cur.auto_admit_paper_entries ? 'checked' : ''}> Auto-admit recommendations (Paper only)</label>
        <button onclick="bnfPaperSaveSettings()" style="margin-top:6px;padding:4px 12px;font-size:12px;border:1px solid var(--border);background:transparent;border-radius:6px">Save</button>
        ${msg}
        <div style="font-size:11px;color:var(--text-muted);margin-top:4px">Each field saves on its own. Nothing is assumed: a blank limit keeps the card on WAIT and the card names which one.</div></details>`;
}

const BNF_INPUT_LABELS = {
    broker_captures: 'Broker quotes & chain', forecast_artifacts: 'Forecast artifact', discount_rate: 'Discount rate',
    loss_limits: 'Loss limits', available_funds: 'Available funds', existing_paper_exposure: 'Existing Paper exposure',
    hedged_margin: 'Hedged margin quote'
};

function bnfPaperCapitalSync(c) {
    const e = escapeHtml, k = c.capital, sy = c.sync;
    let out = '';
    if (k) {
        out += k.status === 'OK'
            ? `<div style="font-size:11px;margin-top:6px">Paper capital (${e(k.basis || '')}): available ${bnfPaperRupees(k.available_rupees)} · reserved ${bnfPaperRupees(k.reserved_rupees)} · <b>free ${bnfPaperRupees(k.free_rupees)}</b></div>`
            : `<div style="font-size:11px;margin-top:6px;color:#f59e0b">Paper capital: ${e(k.status)} — admission is refused until a Paper account balance is entered or fresh broker funds are read.</div>`;
    }
    if (sy && sy.pending > 0) {
        out += `<div style="font-size:11px;margin-top:4px;color:#f59e0b">Not yet synced: ${e(String(sy.pending))} row(s)${sy.oldest_age_s != null ? ' · oldest ' + e(String(sy.oldest_age_s)) + 's' : ''}${sy.last_error ? ' · ' + e(String(sy.last_error)) : ''} (kept on this phone; retried automatically)</div>`;
    }
    return out;
}

function bnfPaperInputsTable(inputs) {
    if (!inputs) return '';
    const e = escapeHtml;
    const rows = Object.keys(inputs).map(k => {
        const v = inputs[k] || {};
        const ok = v.status === 'OK';
        return `<tr><td style="padding:1px 8px 1px 0">${e(BNF_INPUT_LABELS[k] || k)}</td>
            <td style="color:${ok ? '#16a34a' : '#f59e0b'}">${e(String(v.status || '—'))}</td></tr>`;
    }).join('');
    return `<details style="margin-top:6px"><summary style="font-size:11px;cursor:pointer">Inputs behind this card</summary>
        <table style="font-size:11px;margin-top:4px">${rows}</table></details>`;
}

function bnfPaperCloseLabel(x) {
    return x && x.text ? escapeHtml(x.text) : '—';
}

function bnfPaperEnterBody(c) {
    const e = escapeHtml;
    const p = c.projection || {};
    const m = p.managed_policy || {};
    const h = p.held_to_horizon || {};
    const mg = c.margin || {};
    const legs = (c.legs_detail || []).map(l => `<tr>
        <td>${e(l.side)} ${e(String(l.strike))} ${e(l.option_type)}</td>
        <td>${bnfPaperPx(l.executable_entry_px)} <span style="color:var(--text-muted)">(${e(l.entry_basis)})</span></td>
        <td>${bnfPaperPx(l.exit_p10_px)} – ${bnfPaperPx(l.exit_p90_px)} <span style="color:var(--text-muted)">med ${bnfPaperPx(l.exit_p50_px)} · ${l.exit_action === 'BUY_BACK' ? 'buy back' : 'sell to close'} · if held to horizon</span></td></tr>`).join('');
    const adm = c.admission || {};
    const expired = Number.isFinite(c.admit_valid_until_ms) && Date.now() > c.admit_valid_until_ms;
    const canTap = adm.status === 'NOT_REQUESTED' && c.state === 'ENTER' && !expired;
    const lr = STATE.bnfPaperLastTap && STATE.bnfPaperLastTap.decision_id === c.decision_id ? STATE.bnfPaperLastTap : null;
    const tapMsg = lr ? `<div style="font-size:12px;margin-top:4px;color:#0ea5e9">Your request: ${e(lr.status)}${lr.reason ? ' · ' + e(lr.reason) : ''}</div>` : '';
    return `<div style="margin-top:4px;font-weight:600">Enter ${e(String(c.structure || '').replace('_', ' '))} · exp ${e(String(c.exit_by_ist || '').slice(0, 10))} · ${e(String(c.units || ''))} units</div>
        <div style="font-size:12px;margin-top:4px">${e(c.thesis_text || '')}</div>
        <table style="font-size:12px;margin-top:4px;border-collapse:collapse"><tr style="color:var(--text-muted)"><td>Leg</td><td>Executable entry</td><td>Forecast premium if HELD to the horizon (p10–p90)</td></tr>${legs}</table>
        <div style="font-size:12px;margin-top:4px">Supported until ${e(p.supported_until_ist || '')} (${e(p.horizon || '')}; reassessed, not a forced exit)</div>
        <div style="font-size:12px"><b>Managed plan</b> (stop / target / thesis exits), after costs: expected <b>${bnfPaperRupees(m.mean_rupees)}</b> · confidence bound (LCB) <b>${bnfPaperRupees(m.lcb_rupees)}</b> · p10 ${bnfPaperRupees(m.p10_rupees)} · target first in ${Number.isFinite(m.prob_target_first) ? Math.round(m.prob_target_first * 100) + '%' : '—'} of paths</div>
        <div style="font-size:11px;color:var(--text-muted)">If held to the horizon with no stop or target: expected ${bnfPaperRupees(h.mean)} · p10 ${bnfPaperRupees(h.p10)} · p90 ${bnfPaperRupees(h.p90)} · P(profit) ${Number.isFinite(h.prob_positive) ? Math.round(h.prob_positive * 100) + '%' : '—'} (not what this plan does)</div>
        <div style="font-size:12px">Entry fee ${bnfPaperRupees(p.entry_fee_rupees)} · Stop ${bnfPaperRupees(p.stop_rupees)} (${bnfPaperCloseLabel(p.stop_close)}) · Target ${bnfPaperRupees(p.target_rupees)} (${bnfPaperCloseLabel(p.target_close)}) · Worst case ${bnfPaperRupees(c.max_loss_rupees)}</div>
        <div style="font-size:12px">Capital needed ${bnfPaperRupees(mg.capital_rupees)} · broker margin ${Number.isFinite(Number(mg.required_margin_rupees)) && Number(mg.required_margin_rupees) > 0 ? bnfPaperRupees(mg.required_margin_rupees) : 'none (long premium)'}</div>
        <div style="font-size:11px;color:var(--text-muted)">Hard exit by ${e(c.exit_by_ist || '')} · ${e(c.forecast_clock_authorization || '')}</div>
        <div style="font-size:12px;margin-top:4px">Admission: ${e(adm.status || '—')}${adm.reason ? ' · ' + e(adm.reason) : ''}${expired ? ' · this recommendation has expired; wait for the next update' : ''}</div>
        ${tapMsg}
        ${canTap ? `<button onclick="bnfPaperAdmitTap(${JSON.stringify(String(c.decision_id)).replace(/"/g, '&quot;')}, ${JSON.stringify(String(c.legs_signature)).replace(/"/g, '&quot;')})" style="margin-top:8px;padding:6px 14px;font-size:12px;border:1px solid #0ea5e9;background:transparent;color:#0ea5e9;border-radius:6px">Paper admit exactly this trade (re-checks fresh quotes, funds, risk, margin)</button>` : ''}`;
}

function bnfPaperPx(v) { const n = Number(v); return Number.isFinite(n) ? n.toFixed(2) : '—'; }

function renderBnfPaperCard() {
    const el = document.getElementById('bnf-paper-card');
    if (!el) return;
    const c = bnfPaperCardView();
    if (!c) { el.innerHTML = `<div class="card" style="padding:12px;margin-bottom:10px"><div style="font-size:11px;font-weight:700;color:#0ea5e9">BANK NIFTY · PAPER ONLY</div><div style="font-size:12px;margin-top:4px">Waiting for the first poll…</div>${bnfPaperSettingsForm()}</div>`; return; }
    const e = escapeHtml;
    const head = `<div style="font-size:11px;font-weight:700;letter-spacing:.04em;color:#0ea5e9">BANK NIFTY · PAPER ONLY · Real disabled · not a broker order</div>`;
    const asOf = `<div style="font-size:11px;color:var(--text-muted)">As of ${e(c.as_of_ist || '')} · decision ${e(String(c.decision_id).slice(0, 14))}</div>`;
    const disclosures = (c.disclosures || []).map(d => `<div style="font-size:11px;margin-top:4px;color:#b45309">${e(d.text)}</div>`).join('');
    const positions = (c.positions || []).map(p => `<div style="font-size:12px;margin-top:4px">${e(p.status)} · ${e(p.structure || '')} · exp ${e(p.expiry || '')} · id ${e(String(p.plan_id).slice(0, 14))}${p.state_note ? `<div style="font-size:11px;color:#b45309">${e(p.state_note)}</div>` : ''}
        ${/^(OPEN|EXIT_PENDING)$/.test(String(p.status)) ?
            `<button onclick="bnfPaperConfirmClose(${JSON.stringify(String(p.plan_id)).replace(/"/g, '&quot;')})" style="margin-left:8px;padding:2px 8px;font-size:11px;border:1px solid var(--border);background:transparent;border-radius:6px">Close now</button>` : ''}</div>`).join('');
    const actions = (c.position_actions || []).map(a => {
        const ev = a.expiry_evaluation, me = ev && ev.market_exit, st = ev && ev.settlement;
        const exp = me && st ? `<div style="font-size:11px;color:var(--text-muted)">Expiry hour · close now: ${me.available ? bnfPaperRupees(me.net_rupees) + ' after costs' : e(String(me.reason || 'unavailable'))} · hold to settlement: ${st.available ? bnfPaperRupees(st.hold_net_rupees) + ' (LCB of advantage ' + bnfPaperRupees(st.hold_advantage_lcb_rupees) + ')' : 'not available — ' + e((st.unsupported_reasons || []).join('; '))}</div>` : '';
        return `<div style="font-size:12px;color:#f59e0b">${e(a.action || '')} · ${e(a.trigger || a.reason || '')}</div>${exp}`;
    }).join('');
    const waitingServer = c.last_request && c.last_request.status === 'PENDING' && c.last_request.reason === 'AWAITING_SERVER_ADMISSION' ?
        `<div style="font-size:12px;margin-top:4px;color:#b45309">Entry requested - waiting for the server to accept it. It is not a position yet; nothing is monitored or exited until it is accepted, and it expires if the server does not accept it in time.</div>` : '';
    const lr = waitingServer || (c.last_request && c.last_request.status !== 'ADMITTED' && c.last_request.status !== 'PENDING' ?
        `<div style="font-size:12px;margin-top:4px;color:#f59e0b">Last admit request: ${e(c.last_request.status)}${c.last_request.reason ? ' · ' + e(c.last_request.reason) : ''}</div>` : '');
    let body;
    if (c.state === 'SETTLEMENT') {
        const pend = (c.position_actions || []).find(a => a.action === 'SETTLEMENT_PENDING') || {};
        body = `<div style="margin-top:4px;font-weight:600">SETTLEMENT · awaiting the exchange's official final value</div>
            <div style="font-size:12px;margin-top:2px">${e(pend.mode === 'HOLD_BY_DECISION' ? 'Held to settlement by a verified decision.' : 'The position was not exited before 15:30 and settles at the official value.')}
            Nothing is booked until the official value is entered; no price is estimated.</div>
            <div style="font-size:12px;margin-top:6px">Official settlement value (from NSE's publication):
            <input id="bnfp-settle-val" type="number" step="any" style="width:120px;margin-left:6px">
            <input id="bnfp-settle-ref" type="text" placeholder="source / reference" style="width:140px;margin-left:6px">
            <button onclick="bnfPaperSubmitSettlement(${JSON.stringify(String((c.positions || []).find(p => /SETTLEMENT/.test(p.status))?.expiry || '')).replace(/"/g, '&quot;')})" style="margin-left:6px;padding:3px 10px;font-size:12px;border:1px solid #0ea5e9;background:transparent;color:#0ea5e9;border-radius:6px">Record</button></div>`;
    } else if (c.state === 'HOLD' || c.state === 'EXIT') {
        body = `<div style="margin-top:4px;font-weight:600">${e(c.state)}${c.state_reason ? ' · ' + e(c.state_reason) : ''}</div>`;
    } else if (c.action === 'ENTER') {
        body = bnfPaperEnterBody(c);
    } else {
        const br = c.binding_reason;
        const why = (c.why || []).map(w => `<li>${e(w)}</li>`).join('');
        body = `<div style="margin-top:4px;font-weight:600">WAIT — no recommendation</div>
            ${br ? `<div style="font-size:12px;margin-top:2px"><b>Binding reason:</b> ${e(br.meaning)} <span style="color:var(--text-muted)">(${e(br.code)}${br.count != null ? ' · ' + e(String(br.count)) + ' candidates' : ''})</span></div>` : ''}
            ${c.evaluation && c.evaluation.status === 'SKIPPED_PENDING_RESTORE' ? `<div style="font-size:12px;margin-top:4px"><b>Candidates were not evaluated.</b> Recommendations are paused until your saved Paper record is read; the market inputs below are the real ones read this poll (${e(String(c.evaluation.contract_states_built))} contract states).${c.restore && c.restore.cause ? ` <span style="color:var(--text-muted)">Last read: ${e(c.restore.cause)}</span>` : ''}</div>` : ''}
            <ul style="font-size:12px;margin:4px 0 0 16px;color:var(--text-muted)">${why || '<li>No reason recorded</li>'}</ul>`;
    }
    el.innerHTML = `<div class="card" style="padding:12px;margin-bottom:10px">${head}${asOf}${disclosures}${body}${lr}${positions}${actions}${bnfPaperCapitalSync(c)}${bnfPaperInputsTable(c.inputs)}${bnfPaperSettingsForm()}</div>`;
}

function renderEvExperiment() {
    const el = document.getElementById('ev12-card');
    if (!el) return;
    const ev = ev12View();
    if (!ev) { el.innerHTML = ''; return; }
    const rec = ev.recommendation || {};
    const pick = rec.pick;
    const head = `<div style="font-size:11px;font-weight:700;letter-spacing:.04em;color:#f59e0b">EXPERIMENTAL · Implied-EV v1.2 · Paper only · ${ev12Escape(ev.mode)}</div>`;
    let body;
    if (pick) {
        const legs = (pick.legs || []).map(l => `${l[0] > 0 ? 'Buy' : 'Sell'} ${l[1]} ${l[2] === 1 ? 'CE' : 'PE'}`).join(' · ');
        const status = rec.acceptance_status ? `Accepted: ${ev12Escape(rec.acceptance_status)}` : (rec.expired ? 'Decision expired (10-minute validity)' : '');
        const btn = rec.actionable
            ? `<button onclick="acceptEvDecision(${jsArg(rec.session_date)})" style="margin-top:8px;padding:6px 14px;font-size:12px;border:1px solid #f59e0b;background:transparent;color:#f59e0b;border-radius:6px">Paper accept (revalidates with fresh quotes)</button>`
            : '';
        body = `<div style="margin-top:4px;font-weight:600">${ev12Escape(friendlyType(pick.type))} ${ev12Escape(pick.structure)} · exp ${ev12Escape(pick.expiry)}</div>
            <div style="font-size:12px;color:var(--text-muted)">${ev12Escape(legs)}</div>
            <div style="font-size:12px">Robust EV/lot ₹${ev12Escape(pick.ev_robust_per_lot)} · Risk allowance ₹${ev12Escape(pick.risk_allowance)}</div>
            <div style="font-size:12px">${ev12Escape(pick.planned_exit)}</div>
            <div style="font-size:11px;color:var(--text-muted)">Calibration ${ev12Escape(pick.calibration_version)} · not a v7 recommendation</div>
            ${status ? `<div style="font-size:12px;margin-top:4px">${status}</div>` : ''}${btn}`;
    } else {
        const reason = ev.wait_reason || rec.failure || '';
        body = `<div style="margin-top:4px;font-size:12px">Status: ${ev12Escape(rec.status || ev.status)}${reason ? ` — ${ev12Escape(reason)}` : ''}</div>`;
    }
    el.innerHTML = `<div class="card" style="border:1px dashed #f59e0b;padding:10px;margin-bottom:10px">${head}${body}</div>`;
}

// ── 2.6.74 (Codex revised A): persistent "EV experiment (Paper only)" control ──
// Visible even while Off and before any EV result. Reads the DEVICE's actual preference from native
// (NativeBridge.evGetStatus); never assumes Off, never keeps a browser-local copy as the device mode, never writes on
// load/refresh/restore. Off and Observe only (Active entry awaits its separate acceptance stage). Real disables changes.
const EV12_STATUS_SCHEMA = 'ev_native_status_v1';
const EV12_MODE_LABEL = { off: 'Off', observe: 'Observe', active: 'Active (set earlier — awaiting its separate acceptance stage; not changed here)' };
let ev12ControlMsg = '';
let ev12ControlBusy = false;

/** {available:true, ...status} or {available:false, reason}. Never throws; never falls back to a local value. */
function ev12NativeStatus() {
    const nb = (typeof NativeBridge !== 'undefined') ? NativeBridge : null;
    if (!nb) return { available: false, reason: 'NO_NATIVE_BRIDGE' };
    if (typeof nb.evGetStatus !== 'function') return { available: false, reason: 'OLDER_APK_NO_STATUS' };
    let s;
    try { s = JSON.parse(nb.evGetStatus()); } catch (_) { return { available: false, reason: 'STATUS_READ_FAILED' }; }
    if (!s || typeof s !== 'object' || s.schema !== EV12_STATUS_SCHEMA || s.error
        || !['off', 'observe', 'active'].includes(s.mode)) return { available: false, reason: 'STATUS_INVALID' };
    return { available: true, ...s };
}

function ev12FmtMs(ms) {
    if (!(typeof ms === 'number' && Number.isFinite(ms) && ms > 0)) return null;
    try { return new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false }) + ' IST'; }
    catch (_) { return new Date(ms).toISOString(); }
}

/** The brain's validation for THIS cached publication on a poll after it was stored; else null (Not yet validated). */
function ev12ValidationFor(st) {
    const cc = ev12View()?.calibration_check;
    if (!cc || typeof cc !== 'object' || !st.cached_calibration_version) return null;
    if (cc.calibration_version !== st.cached_calibration_version) return null;
    if (typeof st.cache_stored_ms === 'number' && !(typeof cc.poll_ms === 'number' && cc.poll_ms >= st.cache_stored_ms)) return null;
    return cc;
}

function renderEvControl() {
    const el = document.getElementById('ev12-control');
    if (!el) return;
    const e = ev12Escape;
    const st = ev12NativeStatus();
    const row = (k, v) => `<div style="font-size:12px"><span style="color:var(--text-muted)">${e(k)}:</span> ${e(v)}</div>`;
    let body, canSet = false;
    if (!st.available) {
        body = row('Device EV mode', 'Unknown — native status unavailable')
            + `<div style="font-size:11px;color:var(--text-muted)">${e(st.reason === 'OLDER_APK_NO_STATUS'
                ? 'EV bridge support is unavailable: the page could not reach the native EV status method (installed version not read). Install the matching Market Radar APK (2.6.76 / b507) and reopen the app.'
                : st.reason === 'NO_NATIVE_BRIDGE' ? 'Not running inside the Market Radar app.' : 'The app could not report its EV status.')}</div>`;
    } else {
        const paper = st.execution_mode === 'paper';
        canSet = paper && st.can_change === true && !ev12ControlBusy;
        const val = ev12ValidationFor(st);
        body = row('Device EV mode', (EV12_MODE_LABEL[st.mode] || 'Unknown') + (st.mode_stored === 'UNRECOGNIZED' ? ' (stored value unrecognized → treated as Off)' : ''))
            + row('Execution mode', paper ? 'Paper' : (st.execution_mode === 'live' ? 'Real' : String(st.execution_mode || 'unknown')))
            + row('Calibration cache', st.cache_present
                ? (st.cache_parse === 'PARSED' ? `present — ${st.cached_calibration_version} · available ${st.cached_available_at || '?'}` : 'present but unreadable')
                : 'absent')
            + row('Cache stored', ev12FmtMs(st.cache_stored_ms) || 'not recorded')
            + row('Last fetch attempt', (ev12FmtMs(st.last_fetch_attempt_ms) || 'none') + ' (an attempt, not proof of a successful refresh)')
            + row('Latest validation', val ? `${val.status} (poll ${ev12FmtMs(val.poll_ms) || '?'})` : 'Not yet validated')
            + (paper ? '' : `<div style="font-size:11px;color:var(--text-muted)">Experiment changes are disabled outside Paper execution.</div>`);
    }
    const dis = canSet ? '' : ' disabled';
    const btn = (m, label) => `<button onclick="ev12SetMode('${m}')"${dis} style="margin-right:6px;padding:4px 12px;font-size:12px;border:1px solid #f59e0b;background:transparent;color:#f59e0b;border-radius:6px">${label}</button>`;
    el.innerHTML = `<div class="card" style="border:1px dashed #f59e0b;padding:10px;margin-bottom:10px">
        <div style="font-size:11px;font-weight:700;letter-spacing:.04em;color:#f59e0b">EV experiment (Paper only)</div>
        ${body}
        <div style="margin-top:6px">${btn('off', 'Off')}${btn('observe', 'Observe')}<span style="font-size:11px;color:var(--text-muted)">Active: awaiting separate acceptance stage</span></div>
        <div style="font-size:11px;color:var(--text-muted);margin-top:4px">Switching Off does not close existing positions or erase experiment journals.</div>
        ${ev12ControlMsg ? `<div style="font-size:12px;margin-top:4px">${e(ev12ControlMsg)}</div>` : ''}
    </div>`;
}

// ── C1 capture pilot (CANDIDATE builds only; research evidence only; default OFF) ──────────────────────────
// The switch is shown ONLY when the native bridge reports a candidate build. It calls nothing but the C1 pilot
// bridge methods: manual Paper, single-leg admission, ranking, Real and EV controls are not touched or read here.
/** Parsed native pilot status, or {available:false, reason}. Never throws. */
function c1PilotStatus() {
    if (typeof NativeBridge === 'undefined') return { available: false, reason: 'NO_NATIVE_BRIDGE' };
    if (typeof NativeBridge.getC1CapturePilotStatus !== 'function') return { available: false, reason: 'NATIVE_METHOD_ABSENT' };
    try {
        const st = JSON.parse(NativeBridge.getC1CapturePilotStatus() || 'null');
        if (!st || typeof st !== 'object' || st.available === false) return { available: false, reason: (st && st.reason) || 'MALFORMED' };
        if (typeof st.candidate_build !== 'boolean' || typeof st.enabled !== 'boolean') return { available: false, reason: 'MALFORMED' };
        return Object.assign({}, st, { available: true });
    } catch (_) { return { available: false, reason: 'STATUS_ERROR' }; }
}

const C1_GATE_TEXT = {
    PILOT_DISABLED: 'Off — nothing is captured.',
    NOT_PAPER_MODE: 'On, waiting — Paper mode is not active, so nothing is captured.',
    NOT_CANDIDATE_BUILD: 'Unavailable on this build.',
};

let c1LastToggle = null;
/** Pure view. Empty string (hidden) unless the native bridge reports a candidate build. */
function c1PilotView(st) {
    if (!st || st.available !== true || st.candidate_build !== true) return '';
    const e = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const on = st.enabled === true;
    const active = on && st.gate == null;
    const line = active ? 'On — capturing exact-contract quote evidence for Paper proposals.'
        : (C1_GATE_TEXT[st.gate] || (on ? 'On — status ' + e(st.gate) : C1_GATE_TEXT.PILOT_DISABLED));
    const colour = active ? '#22c55e' : on ? '#f59e0b' : '#94a3b8';
    const t = c1LastToggle;
    const said = (v) => v === true ? 'on' : v === false ? 'off' : 'unknown';
    const rb = t ? `<div class="c1-toggle-readback" style="font-size:11px;color:${t.readback === t.requested ? 'var(--text-muted)' : '#f59e0b'}">Requested ${said(t.requested)} · app reads back ${said(t.readback)}${t.readback === t.requested ? '' : ' — NOT applied'}</div>` : '';
    return `<div class="card c1-capture" style="border:1px dashed #a855f7;padding:10px;margin-bottom:10px">
        <div style="font-size:11px;font-weight:700;letter-spacing:.04em;color:#a855f7">Paper capture (C1 research) — ${on ? 'ON' : 'OFF'} · candidate build</div>
        <div class="c1-status" style="font-size:12px;color:${colour}">${line}</div>
        <div style="margin-top:6px"><button class="c1-toggle" onclick="c1SetPilotEnabled(${on ? 'false' : 'true'})" style="padding:4px 12px;font-size:12px;border:1px solid #a855f7;background:transparent;color:#a855f7;border-radius:6px">${on ? 'Turn Paper capture off' : 'Turn Paper capture on'}</button></div>
        ${rb}
        <div style="font-size:11px;color:var(--text-muted)">Research evidence only, off by default. It does not change manual Paper, admission, ranking, exits or Real (Real stays disabled). Counts appear in the session export.</div>
    </div>`;
}

function renderC1Pilot() {
    const el = typeof document !== 'undefined' ? document.getElementById('c1-capture') : null;
    if (!el) return;
    el.innerHTML = c1PilotView(c1PilotStatus());
}

function c1SetPilotEnabled(on) {
    let readback;
    try {
        if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.setC1CapturePilotEnabled === 'function') NativeBridge.setC1CapturePilotEnabled(on === true);
    } catch (_) { /* the status read below reports the real state */ }
    try {
        if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.getC1CapturePilotEnabled === 'function') {
            const v = NativeBridge.getC1CapturePilotEnabled();
            if (typeof v === 'boolean') readback = v;
        }
    } catch (_) { /* unknown */ }
    c1LastToggle = { requested: on === true, readback };
    renderC1Pilot();
}
// ── end C1 capture pilot ──────────────────────────────────────────────────────────────────────────────────

// ── close_open_capture opt-in (CANDIDATE builds only; research evidence only; default OFF) ──────────────────
// Shown ONLY when the native status reports a candidate build. Calls nothing but the three close_open_capture
// bridge methods. It never reads or changes the intraday premium capture, Paper, admission, ranking, EV or Real.
/** Parsed native close_open_capture status, or {available:false, reason}. Never throws. */
function coCaptureStatus() {
    if (typeof NativeBridge === 'undefined') return { available: false, reason: 'NO_NATIVE_BRIDGE' };
    if (typeof NativeBridge.getCloseOpenCaptureStatus !== 'function') return { available: false, reason: 'NATIVE_METHOD_ABSENT' };
    try {
        const st = JSON.parse(NativeBridge.getCloseOpenCaptureStatus() || 'null');
        if (!st || typeof st !== 'object' || st.available === false) return { available: false, reason: (st && st.reason) || 'MALFORMED' };
        if (typeof st.candidate_build !== 'boolean' || typeof st.enabled !== 'boolean') return { available: false, reason: 'MALFORMED' };
        return Object.assign({}, st, { available: true });
    } catch (_) { return { available: false, reason: 'STATUS_ERROR' }; }
}

let coLastToggle = null;
/** Pure view. Empty string (hidden) unless the native status reports a candidate build. */
function coCaptureView(st) {
    if (!st || st.available !== true || st.candidate_build !== true) return '';
    const e = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const on = st.enabled === true;
    const colour = on ? '#22c55e' : '#94a3b8';
    const line = on ? 'On — records near-close quotes (received 15:10–15:30 IST) and the same contracts at the next session’s open (received 09:15–09:45 IST) from polls the app already makes.'
        : 'Off — nothing is recorded.';
    const cal = st.calendar || {};
    const years = Array.isArray(cal.covered_years) ? cal.covered_years.map(e).join(', ') : '?';
    const next = cal.next_regular_session ? 'next regular session ' + e(cal.next_regular_session) : 'refused: ' + e(cal.next_reason || 'unknown');
    const count = (o) => (o && typeof o === 'object') ? Object.keys(o).sort().map((k) => `${e(k)} ${e(o[k])}`).join(', ') : '';
    const rows = ['NF', 'BNF'].map((ix) => {
        const b = (st.indices || {})[ix] || {};
        const ls = b.last_slot ? `last ${e(b.last_slot.slot)} ${e(b.last_slot.result)} · ${e(b.last_slot.quote_receipt)} · write ${e(b.last_slot.durable_write)} · queue ${e(b.last_slot.queue_write)}` : `today ${e(b.today_session_file || 'NOT_WRITTEN')}`;
        const q = b.queue || {};
        const ref = count(b.refusals);
        return `<div class="co-index" style="font-size:11px;color:var(--text-muted)"><b>${ix}</b> — ${ls}; queue ${e(q.entries ?? 0)}${q.by_state && Object.keys(q.by_state).length ? ' (' + count(q.by_state) + ')' : ''}${q.by_reason && Object.keys(q.by_reason).length ? '; reasons ' + count(q.by_reason) : ''}${ref ? '; refusals ' + ref : ''}</div>`;
    }).join('');
    const t = coLastToggle;
    const said = (v) => v === true ? 'on' : v === false ? 'off' : 'unknown';
    const rb = t ? `<div class="co-toggle-readback" style="font-size:11px;color:${t.readback === t.requested ? 'var(--text-muted)' : '#f59e0b'}">Requested ${said(t.requested)} · app reads back ${said(t.readback)}${t.readback === t.requested ? '' : ' — NOT applied'}${t.refusal ? ' (' + e(t.refusal) + ')' : ''}</div>` : '';
    return `<div class="card co-capture" style="border:1px dashed #0ea5e9;padding:10px;margin-bottom:10px">
        <div style="font-size:11px;font-weight:700;letter-spacing:.04em;color:#0ea5e9">Close→open capture (research) — ${on ? 'ON' : 'OFF'} · candidate build</div>
        <div class="co-status" style="font-size:12px;color:${colour}">${line}</div>
        <div class="co-rule" style="font-size:11px;color:var(--text-muted)">Rule ${e(st.eligibility_rule)}: the receipt minute decides (inclusive); the slot is only intent. Nearest expiry only; refused when the next session is on or after expiry. Calendar ${years}; ${next}. Lot authority: absent — no after-cost use.</div>
        ${rows}
        <div style="margin-top:6px"><button class="co-toggle" onclick="coSetCaptureEnabled(${on ? 'false' : 'true'})" style="padding:4px 12px;font-size:12px;border:1px solid #0ea5e9;background:transparent;color:#0ea5e9;border-radius:6px">${on ? 'Turn close→open capture off' : 'Turn close→open capture on'}</button></div>
        ${rb}
        <div style="font-size:11px;color:var(--text-muted)">Research evidence only, off by default, no extra requests. It does not change the intraday premium capture or its denominator, Paper, admission, ranking, exits or Real (Real stays disabled). Records appear in the session export under premium_followon.</div>
    </div>`;
}

function renderCloseOpenCapture() {
    const el = typeof document !== 'undefined' ? document.getElementById('close-open-capture') : null;
    if (!el) return;
    el.innerHTML = coCaptureView(coCaptureStatus());
}

function coSetCaptureEnabled(on) {
    let readback, refusal;
    try {
        if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.setCloseOpenCapture === 'function') {
            const r = JSON.parse(NativeBridge.setCloseOpenCapture(on === true) || 'null');
            if (r && r.ok === false && r.status) refusal = String(r.status);
        }
    } catch (_) { /* the state read below reports the real state */ }
    try {
        if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.getCloseOpenCaptureState === 'function') {
            const s = JSON.parse(NativeBridge.getCloseOpenCaptureState() || 'null');
            if (s && s.state === 'ON') readback = true; else if (s && (s.state === 'OFF' || s.state === 'UNSET')) readback = false;   // UNSET = never set = default OFF
        }
    } catch (_) { /* unknown */ }
    coLastToggle = { requested: on === true, readback, refusal };
    renderCloseOpenCapture();
}
// ── end close_open_capture opt-in ──────────────────────────────────────────────────────────────────────────

// ── M0 full-day research collector (collection only; no conclusions) ──────────────────────────────────────
/** Parsed native collector status, or {available:false, reason}. Never throws. */
function m0ResearchStatus() {
    if (typeof NativeBridge === 'undefined') return { available: false, reason: 'NO_NATIVE_BRIDGE' };
    if (typeof NativeBridge.getResearchCollectorStatus !== 'function') return { available: false, reason: 'OLDER_APK_NO_STATUS' };
    try {
        const st = JSON.parse(NativeBridge.getResearchCollectorStatus() || 'null');
        if (!st || typeof st !== 'object' || typeof st.label !== 'string') return { available: false, reason: 'MALFORMED' };
        return Object.assign({ available: true }, st);
    } catch (_) { return { available: false, reason: 'STATUS_ERROR' }; }
}

const M0_LABELS = {
    COLLECTING: 'Full-day research — collecting',
    DISABLED: 'Full-day research — collector off',
    CALENDAR_UNAVAILABLE: 'Full-day research — calendar unavailable (coverage unknown)',
    ENABLED_NOT_CAPTURING: 'Full-day research — enabled, not currently capturing',
    INTEGRITY_FAULT: 'Full-day research — evidence integrity fault (not healthy)',
    BACKLOG_AT_CAPACITY: 'Full-day research — archive backlog at capacity; capture paused',
};

/**
 * Snapshot contract (native ResearchStatusCache, post-b549). The native getter returns a precomputed snapshot, so the card must
 * say what it knows: `snapshot.state` is FRESH / STALE (last known data, older or changed since) / INITIALIZING / ERROR, and a
 * missing or over-15-minute snapshot is a PLACEHOLDER (label INITIALIZING | ERROR | STALE, no counts, no enabled flag).
 * Payloads from an older APK have no `snapshot` object: they were computed synchronously and are authoritative.
 */
const M0_PLACEHOLDER_LABELS = ['INITIALIZING', 'ERROR', 'STALE'];
/** 'PLACEHOLDER' = no usable data, 'STALE' = last known data, 'CURRENT' = fresh (or an older APK's synchronous payload). */
function m0StatusMode(st) {
    if (!st || !st.available) return 'UNAVAILABLE';
    if (M0_PLACEHOLDER_LABELS.includes(st.label) && !Array.isArray(st.sessions)) return 'PLACEHOLDER';
    if (st.snapshot && typeof st.snapshot === 'object' && st.snapshot.state && st.snapshot.state !== 'FRESH') return 'STALE';
    return 'CURRENT';
}
/** The collector's enabled state is authoritative only as a boolean in a current payload (fresh snapshot or older-APK payload). */
function m0EnabledAuthoritative(o) {
    return !!o && typeof o === 'object' && typeof o.enabled === 'boolean' && !M0_PLACEHOLDER_LABELS.includes(o.label)
        && !(o.snapshot && typeof o.snapshot === 'object' && o.snapshot.state && o.snapshot.state !== 'FRESH');
}
function m0AgeText(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'unknown age';
    const s = Math.round(ms / 1000);
    return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${(s / 3600).toFixed(1)} h ago`;
}
/** A measured number, or an explicit dash. Never a defaulted zero for something native did not report. */
const m0Num = (v) => (typeof v === 'number' && Number.isFinite(v)) ? String(v) : '—';

/** Pure view: the "collecting" wording appears ONLY for label COLLECTING from the native collector. */
function m0ResearchView(st) {
    const e = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    if (!st || !st.available) {
        const why = (st?.reason === 'OLDER_APK_NO_STATUS' || st?.reason === 'NATIVE_METHOD_ABSENT') ? 'collector status is not available in the installed app'
            : st?.reason === 'NO_NATIVE_BRIDGE' ? 'not running inside the Market Radar app' : 'collector status unreadable';
        return `<div class="card m0-research" style="border:1px dashed #64748b;padding:10px;margin-bottom:10px"><div style="font-size:11px;font-weight:700;color:#94a3b8">Full-day research — status unknown</div><div style="font-size:11px;color:var(--text-muted)">${e(why)}</div></div>`;
    }
    const mode = m0StatusMode(st);
    const snap = st.snapshot && typeof st.snapshot === 'object' ? st.snapshot : null;
    const exportButton = `<button onclick="m0ExportResearch()" style="margin-left:6px;padding:4px 12px;font-size:12px;border:1px solid #94a3b8;background:transparent;color:#94a3b8;border-radius:6px">Export research evidence (read-only)</button>`;
    const claims = `<div style="font-size:11px;color:var(--text-muted);margin-top:4px">Collection only — no winner, profitability, validated EV, multiday maturity or trained-model claim. EV v1.2 Observe is a separate label, not an execution mode.</div>`;
    if (mode === 'PLACEHOLDER') {
        // No usable data: say so. No counts, no zeros, no capacity, no collector switch (its state is not known).
        const age = snap && typeof snap.age_ms === 'number' ? ` (last snapshot ${m0AgeText(snap.age_ms)})` : '';
        const err = st.error || (snap && snap.error);
        const title = st.label === 'INITIALIZING' ? 'Full-day research — status initializing (no snapshot yet)'
            : st.label === 'ERROR' ? `Full-day research — status unavailable${err ? ' (' + e(err) + ')' : ''}`
            : `Full-day research — status stale (snapshot too old to show counts)${age}`;
        return `<div class="card m0-research" style="border:1px dashed #f59e0b;padding:10px;margin-bottom:10px">
        <div style="font-size:11px;font-weight:700;letter-spacing:.04em;color:#f59e0b">${title}</div>
        <div style="font-size:11px;color:var(--text-muted)">Counts and the collector on/off state are unknown right now; the card re-reads automatically. Nothing is being turned on or off from here until it is known.</div>
        ${claims}
        <div style="margin-top:6px">${exportButton.replace('margin-left:6px;', '')}</div>
        ${m0ToggleReadbackView(e)}
        ${m0ExportResultView(e)}
    </div>`;
    }
    const stale = mode === 'STALE';
    const baseTitle = M0_LABELS[st.label] || 'Full-day research — status unknown';
    const title = stale ? `${baseTitle} — last known, ${m0AgeText(snap.age_ms)}` : baseTitle;
    const rows = [];
    for (const s of (Array.isArray(st.sessions) ? st.sessions : [])) {
        for (const ix of ['BNF']) {
            const c = s && s[ix];
            if (!c) continue;
            if (c.available === false) { rows.push(`<tr><td>${e(s.session_date)}</td><td>${ix}</td><td colspan="7">coverage unknown (${e(c.reason)})</td></tr>`); continue; }
            rows.push(`<tr><td>${e(s.session_date)}</td><td>${ix}</td><td>${e(m0Num(c.expected))}</td><td>${e(m0Num(c.pending))}</td><td>${e(m0Num(c.captured))}</td><td>${e(m0Num(c.late))}</td><td>${e(m0Num(c.partial))}</td><td>${e(m0Num(c.missing))}</td><td>${e(m0Num(c.chain_durable_acked))} / ${e(m0Num(c.chain_local_or_failed))}</td></tr>`);
        }
    }
    const evObj = st.envelopes_today && typeof st.envelopes_today === 'object' ? st.envelopes_today : null;
    const prObj = st.protection && typeof st.protection === 'object' ? st.protection : null;
    const fails = st.failures && typeof st.failures === 'object' ? Object.entries(st.failures).map(([k, v]) => `${k}:${v}`).join(', ') : '';
    const envLine = evObj
        ? `Forecast envelopes today: valid ${e(m0Num(evObj.VALID))} · neutral ${e(m0Num(evObj.NEUTRAL))} · missing ${e(m0Num(evObj.MISSING))} · malformed ${e(m0Num(evObj.MALFORMED))} · unavailable ${e(m0Num(evObj.FORECAST_UNAVAILABLE))} (stored on device only: ${e(st.envelopes_upload || 'LOCAL_ONLY')})`
        : 'Forecast envelopes today: unknown (not reported)';
    const intLine = prObj
        ? `Integrity: ${e(prObj.integrity || 'unknown')} · staged ${e(m0Num(prObj.STAGED))} · lag exceeded ${e(m0Num(prObj.LAG_EXCEEDED))} · capacity rejected ${e(m0Num(prObj.CAPACITY_REJECTED))} · conflicts ${e(m0Num(st.conflicts_total))}${fails ? ' · collector errors ' + e(fails) : ''}`
        : 'Integrity: unknown (not reported)';
    const staleNote = stale
        ? `<div style="font-size:11px;color:#f59e0b">Last known values from ${e(m0AgeText(snap.age_ms))}${snap.dirty ? ' (the collector has changed since)' : ''}${snap.error ? ' · last refresh failed: ' + e(snap.error) : ''}; refreshing. These are not current counts.</div>`
        : '';
    // The collector switch is offered only when its state is authoritative (a boolean in a current payload).
    const authoritative = m0EnabledAuthoritative(st);
    const toggle = authoritative
        ? `<button onclick="m0SetResearchEnabled(${st.enabled ? 'false' : 'true'})" style="padding:4px 12px;font-size:12px;border:1px solid #38bdf8;background:transparent;color:#38bdf8;border-radius:6px">${st.enabled ? 'Turn collector off' : 'Turn collector on'}</button>${exportButton}`
        : `<span style="font-size:11px;color:var(--text-muted)">Collector switch hidden until the on/off state is current.</span>${exportButton}`;
    return `<div class="card m0-research" style="border:1px dashed ${stale ? '#f59e0b' : '#38bdf8'};padding:10px;margin-bottom:10px">
        <div style="font-size:11px;font-weight:700;letter-spacing:.04em;color:${stale ? '#f59e0b' : '#38bdf8'}">${e(title)}</div>
        <div style="font-size:11px;color:var(--text-muted)">Collection start: ${e(st.collection_start || 'not started')} · calendar ${e(st.calendar_version || '?')}</div>
        ${staleNote}
        <table style="font-size:11px;width:100%"><tr><th>Session</th><th>Idx</th><th>Exp</th><th>Pend</th><th>Capt</th><th>Late</th><th>Part</th><th>Miss</th><th>Durable / local</th></tr>${rows.join('')}</table>
        <div style="font-size:11px">${envLine}</div>
        <div style="font-size:11px">${intLine}</div>
        ${m0CapacityView(st.capacity, e)}
        ${claims}
        <div style="margin-top:6px">${toggle}</div>
        ${m0ToggleReadbackView(e)}
        <div style="font-size:11px;color:var(--text-muted)">${e(st.toggle_semantics || 'Turning the collector off stops new research attempts only; market polling, position monitoring and evening evaluation are not affected.')}</div>
        ${m0ExportResultView(e)}
    </div>`;
}

// ── M0 Stage 2 CI-4: utilisation from the native capacity status (accepted formula; unknown is never 0) ──────
const M0_LEDGER_STATES = ['STAGED', 'LAG_EXCEEDED', 'ARCHIVE_ACKED', 'RELEASED'];
const M0_U_FIELDS = ['active', 'ledger_bytes', 'capacity', 'max_bytes', 'entry_growth_reserve_bytes', 'compaction_reserve_bytes', 'reject_reserve_bytes'];
/** {known:true,u_count,u_bytes,u,...} or {known:false, reason}. Caps come from the status, never assumed. */
function m0Utilization(cap) {
    if (!cap || typeof cap !== 'object') return { known: false, reason: 'capacity status not available in the installed app' };
    if (cap.known === false) return { known: false, reason: `${cap.integrity || 'UNKNOWN'}${cap.reason ? ' (' + cap.reason + ')' : ''}` };
    if (cap.known !== true) return { known: false, reason: 'capacity reading not marked known' };
    for (const k of M0_U_FIELDS) {
        const v = cap[k];
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return { known: false, reason: `malformed ${k}` };
    }
    // R2 (CDX-S2-BUILD-R1): a native reading with any unsupported state counter is not trusted as a number
    const counts = cap.counts;
    if (!counts || typeof counts !== 'object') return { known: false, reason: 'malformed counts' };
    for (const [k, v] of Object.entries(counts)) {
        if (!M0_LEDGER_STATES.includes(k)) return { known: false, reason: `unsupported ledger state ${k}` };
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return { known: false, reason: `malformed count ${k}` };
    }
    if ((counts.STAGED || 0) + (counts.LAG_EXCEEDED || 0) + (counts.ARCHIVE_ACKED || 0) !== cap.active) return { known: false, reason: 'active does not equal STAGED+LAG_EXCEEDED+ARCHIVE_ACKED' };
    const denom = cap.max_bytes - cap.reject_reserve_bytes;
    if (cap.capacity <= 0 || denom <= 0) return { known: false, reason: 'malformed caps' };
    const u_count = cap.active / cap.capacity;
    const u_bytes = (cap.ledger_bytes + cap.entry_growth_reserve_bytes * cap.active + cap.compaction_reserve_bytes) / denom;
    return { known: true, u_count, u_bytes, u: Math.max(u_count, u_bytes), active: cap.active, capacity: cap.capacity,
        ledger_bytes: cap.ledger_bytes, max_bytes: cap.max_bytes, denom };
}

function m0CapacityView(cap, e) {
    const u = m0Utilization(cap);
    const pct = (x) => (x * 100).toFixed(2) + '%';
    const fresh = cap && typeof cap.ledger_age_ms === 'number' ? `ledger written ${Math.round(cap.ledger_age_ms / 60000)} min ago` : 'ledger age unknown';
    const at = cap && typeof cap.computed_ms === 'number' ? new Date(cap.computed_ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST' : 'unknown';
    if (!u.known) return `<div class="m0-capacity" style="font-size:11px;color:#f59e0b">Capacity: UNKNOWN — ${e(u.reason)} (not zero; do not start a session on this reading) · read ${e(at)}</div>`;
    const ref = cap && cap.counts ? `staged ${e(cap.counts.STAGED)} · lag exceeded ${e(cap.counts.LAG_EXCEEDED)} · archive acked ${e(cap.counts.ARCHIVE_ACKED)} · released ${e(cap.counts.RELEASED)}` : '';
    return `<div class="m0-capacity" style="font-size:11px">Capacity: active ${e(u.active)} / ${e(u.capacity)} (U_count ${e(pct(u.u_count))}) · sealed ledger ${e(u.ledger_bytes)} B, reserve-inclusive ${e(u.ledger_bytes + (cap.entry_growth_reserve_bytes * u.active) + cap.compaction_reserve_bytes)} / ${e(u.denom)} B (U_bytes ${e(pct(u.u_bytes))}) · <b>U ${e(pct(u.u))}</b></div>
        <div style="font-size:11px">${ref} · refusals: capacity rejected ${e(cap.rejected_total)} · identity conflicts ${e(cap.identity_conflicts_total)} · byte-cap refusals (this process) ${e(cap.cap_refusals_process ?? 'unknown')} · integrity ${e(cap.integrity)} · ${e(fresh)} · read ${e(at)}</div>`;
}

// ── toggle with actual readback ────────────────────────────────────────────────────────────────────────────
let m0LastToggle = null;
function m0ToggleReadbackView(e) {
    if (!m0LastToggle) return '';
    const t = m0LastToggle;
    const said = (v) => v === true ? 'on' : v === false ? 'off' : 'unknown';
    if (typeof t.readback !== 'boolean') {
        return `<div class="m0-toggle-readback" style="font-size:11px;color:#f59e0b">Requested ${said(t.requested)} · app readback unavailable — not confirmed; check the collector state</div>`;
    }
    const ok = t.readback === t.requested;
    return `<div class="m0-toggle-readback" style="font-size:11px;color:${ok ? 'var(--text-muted)' : '#f59e0b'}">Requested ${said(t.requested)} · app reads back ${said(t.readback)}${ok ? '' : ' — NOT applied; check the collector state'}</div>`;
}

// ── M0 Stage 2 CI-2: read-only research export via the Android Storage Access Framework ──────────────────────
let m0ExportState = null;
const M0_PWA_IDENTITY = { version: '2.6.126', build: 557, app_js_v: 1421 };
function m0ExportResultView(e) {
    const r = m0ExportState;
    if (!r) return '';
    const st = String(r.status || 'UNKNOWN');
    const good = st === 'COMPLETE_VERIFIED';
    const rb = r.readback && typeof r.readback === 'object' ? (r.readback.ok ? `readback verified (${e(r.readback.files_verified)} files)` : `readback FAILED (${e(r.readback.reason || (r.readback.mismatches || []).join(', '))})`) : '';
    const findings = r.evidence_status && r.evidence_status !== 'NO_FINDINGS' ? ` · evidence findings: ${e(r.evidence_status)} (corrupt ${e(r.corrupt_count)}, missing refs ${e(r.missing_reference_count)}) — exported as-is, not repaired` : '';
    const partial = r.partial_output && r.partial_output !== 'NONE_WRITTEN' ? ` · the saved document is INCOMPLETE and not valid evidence` : '';
    return `<div class="m0-export" style="font-size:11px;color:${good ? '#22c55e' : '#f59e0b'}">Export: ${e(st)}${r.zip_sha256 ? ' · zip sha256 ' + e(r.zip_sha256) : ''}${r.zip_bytes != null ? ' · ' + e(r.zip_bytes) + ' B' : ''}${rb ? ' · ' + rb : ''}${findings}${partial}${r.error ? ' · ' + e(r.error) : ''}</div>`;
}
function m0ExportResearch() {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.exportResearchEvidence !== 'function') {
        m0ExportState = { status: 'UNAVAILABLE', error: 'export is not available in the installed app' };
    } else {
        try { m0ExportState = JSON.parse(NativeBridge.exportResearchEvidence(JSON.stringify(M0_PWA_IDENTITY)) || 'null') || { status: 'UNKNOWN' }; }
        catch (_) { m0ExportState = { status: 'ERROR', error: 'export call failed' }; }
    }
    renderResearchCollector();
}
/** Called by the native layer when the SAF export finishes (or is cancelled / fails). */
function m0OnResearchExportResult(json) {
    try { m0ExportState = typeof json === 'string' ? JSON.parse(json) : json; } catch (_) { m0ExportState = { status: 'MALFORMED_RESULT' }; }
    renderResearchCollector();
}
if (typeof window !== 'undefined') window.m0OnResearchExportResult = m0OnResearchExportResult;

// Re-read bounded times while the native snapshot is not current (it refreshes in the background within seconds), so the card does
// not stay on "initializing"/"last known" until the next full render. One pending timer; reset by every external render.
let m0StatusTimer = null;
let m0StatusRetries = 0;
const M0_STATUS_RETRY_MS = [2000, 4000, 8000, 15000, 30000, 60000];
function m0ScheduleStatusRefresh(st, fromTimer) {
    if (typeof setTimeout !== 'function') return;
    if (m0StatusTimer !== null && typeof clearTimeout === 'function') { clearTimeout(m0StatusTimer); }
    m0StatusTimer = null;
    if (!fromTimer) m0StatusRetries = 0;
    if (!st || !st.available || m0StatusMode(st) === 'CURRENT') { m0StatusRetries = 0; return; }
    if (m0StatusRetries >= M0_STATUS_RETRY_MS.length) return;
    const delay = M0_STATUS_RETRY_MS[m0StatusRetries++];
    m0StatusTimer = setTimeout(() => { m0StatusTimer = null; renderResearchCollector(true); }, delay);
}

function renderResearchCollector(fromTimer) {
    const el = document.getElementById('research-m0');
    if (!el) return;
    const st = m0ResearchStatus();
    el.innerHTML = m0ResearchView(st);
    m0ScheduleStatusRefresh(st, fromTimer === true);
}

function m0SetResearchEnabled(on) {
    let readback;
    try {
        if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.setResearchCollectorEnabled === 'function') {
            const r = JSON.parse(NativeBridge.setResearchCollectorEnabled(!!on) || 'null');
            // only an authoritative acknowledgement confirms the state; an error or non-fresh payload confirms nothing
            readback = m0EnabledAuthoritative(r) ? r.enabled : undefined;
        }
    } catch (_) { /* status below reports the real state */ }
    // the card is re-read from native; the readback shown is the app's actual state, not the request
    const st = m0ResearchStatus();
    if (readback === undefined && st.available && m0EnabledAuthoritative(st)) readback = st.enabled;
    m0LastToggle = { requested: !!on, readback };
    renderResearchCollector();
}

const EV12_SET_ACK_SCHEMA = 'ev_set_ack_v1';

/** Parsed checked-setter acknowledgment, or null when missing/malformed. */
function ev12ParseSetAck(raw) {
    let a;
    try { a = JSON.parse(raw); } catch (_) { return null; }
    if (!a || typeof a !== 'object' || a.schema !== EV12_SET_ACK_SCHEMA || typeof a.ok !== 'boolean'
        || typeof a.reason !== 'string') return null;
    return a;
}

/**
 * Explicit user action only. Saved requires BOTH a successful native acknowledgment (persisted write + matching
 * native readback) AND a matching status readback. A missing/failed/malformed acknowledgment or a setter exception
 * is never converted to success because the requested mode is visible afterwards. The effective mode is reported
 * separately from whether it was saved persistently; no rollback is attempted or claimed.
 */
function ev12SetMode(mode) {
    if (mode !== 'off' && mode !== 'observe') { ev12ControlMsg = 'Only Off and Observe can be selected.'; renderEvControl(); return false; }
    const before = ev12NativeStatus();
    if (!before.available) { ev12ControlMsg = 'Not changed: native status unavailable.'; renderEvControl(); return false; }
    if (before.execution_mode !== 'paper' || before.can_change !== true) { ev12ControlMsg = 'Not changed: experiment changes are allowed only in Paper execution.'; renderEvControl(); return false; }
    if (typeof NativeBridge.evSetModeChecked !== 'function') { ev12ControlMsg = 'Not changed: EV bridge setter support is unavailable (install the matching Market Radar APK, 2.6.76 / b507).'; renderEvControl(); return false; }
    ev12ControlBusy = true;
    let ok = false;
    try {
        let ack = null, threw = false;
        try { ack = ev12ParseSetAck(NativeBridge.evSetModeChecked(mode)); } catch (_) { threw = true; }
        const after = ev12NativeStatus();
        const eff = after.available ? (EV12_MODE_LABEL[after.mode] || 'unknown') : 'status unavailable';
        ok = !!ack && ack.ok === true && ack.reason === 'OK' && ack.effective_mode === mode
            && after.available && after.mode === mode;
        if (ok) {
            ev12ControlMsg = `Saved: ${EV12_MODE_LABEL[mode]} (persisted and read back from the device).`;
        } else if (threw) {
            ev12ControlMsg = `Not saved: the native setter failed. Effective mode now: ${eff} (not confirmed as saved).`;
        } else if (!ack) {
            ev12ControlMsg = `Not saved: no valid acknowledgment from the device. Effective mode now: ${eff} (not confirmed as saved).`;
        } else if (ack.reason === 'PREFERENCE_WRITE_FAILED') {
            ev12ControlMsg = `Not saved persistently: the preference write failed. Effective mode now: ${eff}`
                + (ack.in_memory_changed === true ? ' (in memory only — may revert to the previous mode after a restart).' : ' (unchanged).');
        } else {
            ev12ControlMsg = `Not saved (${ack.reason}). Effective mode now: ${eff}.`;
        }
    } finally {
        ev12ControlBusy = false;
        renderEvControl();
    }
    return ok;
}

async function ev12PollAcceptance(requestId, timeoutMs = 15000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
        const r = safeParseNB(NativeBridge.evGetAcceptance(requestId), { status: 'UNKNOWN' });
        if (r.status && r.status !== 'PENDING' && r.status !== 'UNKNOWN') return r;
        await new Promise(res => setTimeout(res, 400));
    }
    return { status: 'FAILED', reason: 'TIMEOUT' };
}

function ev12TradeFromAcceptance(view, acc) {
    const fill = acc.entry_fill;
    const fp = acc.frozen_policy;
    const legs = fill.legs.map(l => ({ ...l, ot: Number(l.cp) === 1 ? 'CE' : 'PE' }));
    const shorts = legs.filter(l => Number(l.qty) < 0);
    const longs = legs.filter(l => Number(l.qty) > 0);
    const pairLong = (s) => longs.find(l => l.ot === s.ot) || null;
    const s1 = shorts[0] || null, s2 = shorts[1] || null;
    const b1 = s1 ? pairLong(s1) : (longs[0] || null);
    const b2 = longs.find(l => l !== b1) || null;
    const family = String(fp.family || view?.recommendation?.pick?.family || '');
    const isCredit = EV12_CREDIT_FAMILIES.has(family);
    const units = Number(fill.units) || (Number(fp.contract_lot) * Number(fp.n_lots || 1));
    const entryCash = Number(fill.entry_cash_pts);
    // Codex R2: structural GROSS bounds from the frozen legs (points x units). The fee-inclusive risk allowance is
    // a different quantity and stays in entry_snapshot.risk_allowance_at_acceptance only.
    const structural = (pts) => Number.isFinite(Number(pts)) ? Math.round(Number(pts) * units * 100) / 100 : null;
    return {
        strategy_type: EV12_TYPE_BY_FAMILY[family] || family,
        index_key: 'NF',
        expiry: fp.expiry,
        entry_date: new Date(Number(acc.accepted_at_ms)).toISOString(),
        entry_premium: Math.abs(entryCash),
        width: (s1 && b1) ? Math.abs(Number(s1.strike) - Number(b1.strike)) : null,
        sell_strike: s1 ? Number(s1.strike) : null, sell_type: s1 ? s1.ot : null, sell_ltp: s1 ? Number(s1.price) : null,
        sell_instrument_key: s1 ? s1.instrument_key : null,
        buy_strike: b1 ? Number(b1.strike) : null, buy_type: b1 ? b1.ot : null, buy_ltp: b1 ? Number(b1.price) : null,
        buy_instrument_key: b1 ? b1.instrument_key : null,
        sell_strike2: s2 ? Number(s2.strike) : null, sell_type2: s2 ? s2.ot : null, sell_ltp2: s2 ? Number(s2.price) : null,
        sell_instrument_key2: s2 ? s2.instrument_key : null,
        buy_strike2: b2 ? Number(b2.strike) : null, buy_type2: b2 ? b2.ot : null, buy_ltp2: b2 ? Number(b2.price) : null,
        buy_instrument_key2: b2 ? b2.instrument_key : null,
        max_profit: structural(fill.structural_max_profit_pts), max_loss: structural(fill.structural_loss_pts),
        is_credit: isCredit,
        lot_size: units, number_of_lots: Number(fp.n_lots || 1), contract_lot_size: Number(fp.contract_lot), lots: Number(fp.n_lots || 1),
        status: 'OPEN', current_pnl: 0, peak_pnl: 0, paper: true,
        // Rule B is a multi-session hold: the IC/IB 'intraday' stamping does NOT apply to experiment trades.
        trade_mode: 'swing',
        entry_snapshot: {
            position_policy_id: EV12_POLICY_ID,
            ev_decision_id: fp.decision_id,
            ev_trade_uid: acc.trade_uid,
            ev_structure: fp.structure,
            ev_source_label: EV12_SOURCE_LABEL,
            planned_exit_session: fp.planned_exit_session,
            expiry: fp.expiry,
            frozen_policy: fp,
            entry_fill: fill,
            ev_robust_at_acceptance: acc.ev_robust_at_acceptance,
            risk_allowance_at_acceptance: acc.risk_allowance_at_acceptance,
            max_bounds_basis: 'structural_gross_points_x_units',
            selection_source: 'implied_ev_v12_experiment',
            evidence_source: 'experiment_rule_b',
            contract_lot_size: Number(fp.contract_lot), number_of_lots: Number(fp.n_lots || 1), lot_size: units,
            margin: 'NOT_MEASURED_PAPER'
        }
    };
}

/**
 * Codex R1 step 3 (shared by accept and startup recovery): idempotent insert of the COMMITTED acceptance.
 * Read back by entry_snapshot.ev_trade_uid first, insert only when absent, read back again after a lost or failed
 * insert response, then report the persisted row id to native. Never creates a second row for one decision.
 */
async function ev12PersistAcceptance(acc, view) {
    STATE.ev12Persisting = STATE.ev12Persisting || {};
    const uid = String(acc.trade_uid || '');
    const did = String(acc.decision_id || acc.frozen_policy?.decision_id || '');
    if (!uid || !did) return { ok: false, reason: 'ACCEPTANCE_RECORD_INCOMPLETE' };
    if (STATE.ev12Persisting[uid]) return { ok: false, reason: 'IN_FLIGHT' };
    STATE.ev12Persisting[uid] = true;
    try {
        const trade = ev12TradeFromAcceptance(view, acc);
        let row = await DB.findTradeByEvUid(uid);
        let inserted = false;
        if (!row) {
            const saved = await DB.insertTrade(trade);
            if (saved && saved.id != null) { row = { id: saved.id }; inserted = true; }
            else row = await DB.findTradeByEvUid(uid);   // lost response: the insert may have landed
        }
        if (!row || row.id == null) return { ok: false, reason: 'INSERT_UNCONFIRMED' };
        trade.id = row.id;
        // Codex C3: the native open-position install is part of the durable handoff (before markPersisted, and
        // re-checked by recovery for every PERSISTED acceptance).
        if (!row.status || row.status === 'OPEN') {
            if (!ev12InstallOpen(trade)) {
                safeParseNB(NativeBridge.evMarkTradePersisted(did, String(row.id), uid), {});
                return { ok: false, reason: 'NATIVE_OPEN_INSTALL_UNCONFIRMED', trade };
            }
        }
        const m = safeParseNB(NativeBridge.evMarkTradePersisted(did, String(row.id), uid), {});
        if (m.state !== 'PERSISTED') return { ok: false, reason: m.reason || 'MARK_PERSISTED_FAILED', trade };
        return { ok: true, trade, inserted };
    } finally {
        delete STATE.ev12Persisting[uid];
    }
}

function ev12NativeOpenIds() {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.getOpenTrades !== 'function') return null;
    const list = safeParseNB(NativeBridge.getOpenTrades(), null);
    return Array.isArray(list) ? new Set(list.map(t => String(t?.id))) : null;
}

/** Codex C3: install into STATE + native open_trades and verify the native list (PositionTickService source). */
function ev12InstallOpen(trade, opts) {
    const id = String(trade.id);
    const have = ev12NativeOpenIds();
    if (findOpenTradeById(id) && (!have || have.has(id))) return true;
    // opts.restore: an allowed rollback of a removal (not-recorded manual close, recovered acceptance); native refuses it when the
    // id has a durable close. A new acceptance is a plain entry.
    try { addOpenTradeToState(trade, opts); } catch (e) { console.warn('[EV12] open install failed:', e?.message || e); return false; }
    const after = ev12NativeOpenIds();
    return after ? after.has(id) : !!findOpenTradeById(id);
}

/**
 * Startup / poll (Codex R1 + C3): COMMITTED -> idempotent insert; PERSISTED -> reconcile with the remote row:
 * OPEN and missing from the native open list -> reinstall the ORIGINAL frozen entry (no new fill / row / decision);
 * CLOSED -> reconcile the acceptance (never reinstalled); unreadable -> retried next poll.
 * skipIds: trades with a pending manual close (never reinstalled while that close is being delivered).
 */
async function ev12RecoverAcceptances(skipIds) {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.evAcceptanceRecovery !== 'function') return [];
    const pending = safeParseNB(NativeBridge.evAcceptanceRecovery(), []);
    const skip = skipIds instanceof Set ? skipIds : new Set();
    const out = [];
    for (const acc of Array.isArray(pending) ? pending : []) {
        try {
            if (acc.state !== 'PERSISTED') { out.push(await ev12PersistAcceptance(acc, null)); continue; }
            const id = String(acc.trade_id || '');
            if (!id || skip.has(id)) { out.push({ ok: false, reason: 'MANUAL_CLOSE_PENDING' }); continue; }
            const native = ev12NativeOpenIds();
            if (findOpenTradeById(id) && (!native || native.has(id))) { out.push({ ok: true, reason: 'ALREADY_OPEN' }); continue; }
            const row = await DB.readTrade(id);
            if (!row) { out.push({ ok: false, reason: 'READBACK_FAILED' }); continue; }
            const es = ev12EntrySnapshot(row);
            if (es.ev_trade_uid !== acc.trade_uid) { out.push({ ok: false, reason: 'TRADE_UID_MISMATCH' }); continue; }
            if (row.status && row.status !== 'OPEN') {
                if (typeof NativeBridge.evAcceptanceReconciledClosed === 'function') NativeBridge.evAcceptanceReconciledClosed(acc.decision_id);
                out.push({ ok: true, reason: 'RECONCILED_CLOSED' }); continue;
            }
            const trade = ev12TradeFromAcceptance(null, acc);
            trade.id = row.id;
            out.push(ev12InstallOpen(trade, { restore: true }) ? { ok: true, reason: 'REINSTALLED', trade } : { ok: false, reason: 'NATIVE_OPEN_INSTALL_UNCONFIRMED' });
        } catch (e) { out.push({ ok: false, reason: e?.message || 'error' }); }
    }
    return out;
}

async function acceptEvDecision(sessionDate) {
    const view = ev12View();
    if (!view || !view.recommendation?.actionable) { alert('Experimental decision is not actionable.'); return; }
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.evPrepareAcceptance !== 'function') {
        alert('Experimental acceptance needs the matching APK (2.6.76 / b507).'); return;
    }
    if (STATE.ev12Accepting) return;          // R1: in-flight guard (double tap)
    STATE.ev12Accepting = true;
    try {
        // R1 step 1: PREPARE - native revalidates with fresh source-timed quotes; mode/capital are native-owned.
        const start = safeParseNB(NativeBridge.evPrepareAcceptance(String(sessionDate),
            String(view.recommendation.decision_id || '')), {});
        if (!start.ok) { alert(`Acceptance could not start: ${start.reason || 'native error'}`); return; }
        const prep = await ev12PollAcceptance(start.request_id);
        if (prep.status !== 'RESERVED' && !prep.replay) {
            alert(`Experimental Paper accept refused: ${prep.reason || prep.status}`); return;
        }
        let acc = prep;
        if (prep.status === 'RESERVED') {
            const label = `${prep.frozen_policy?.structure || ''}`;
            const ok = confirm(`EXPERIMENTAL Paper trade\n${label}\nPlanned exit ${prep.frozen_policy?.planned_exit_session || '?'} 15:15 IST (Rule B)\nRevalidated EV/lot ₹${Math.round(prep.ev_robust_at_acceptance)}\nConfirm within 45 s.`);
            if (!ok) { NativeBridge.evCancelAcceptance(prep.decision_id, prep.reservation_id); return; }
            // R1 step 2: CONFIRM - consumes the decision, persists the complete frozen record natively.
            acc = safeParseNB(NativeBridge.evConfirmAcceptance(prep.decision_id, prep.reservation_id), {});
            if (acc.status !== 'COMMITTED' && !acc.replay) {
                alert(`Experimental Paper accept not committed: ${acc.reason || acc.status}`); return;
            }
        }
        const r = await ev12PersistAcceptance(acc, view);
        if (!r.ok) {
            addNotificationLog('Experimental Paper trade pending sync', `${acc.decision_id}: ${r.reason}; retried automatically.`, 'urgent');
            return;
        }
        addNotificationLog('Experimental Paper trade', `${r.trade.entry_snapshot.ev_structure} · ${ev12PlannedExitLabel(r.trade)}`, 'entry');
        renderAll();
    } finally {
        STATE.ev12Accepting = false;
    }
}

/** Codex R3: native ledger -> journaled patch -> conditional remote write -> readback -> ACK with remote proof. */
function ev12ClosePatch(entry, trade) {
    const es = ev12EntrySnapshot(trade || {});
    if (entry.state === 'UNRESOLVED') {
        const did = entry.decision_id || es.ev_decision_id || null;
        return { close_trace_json: { ...(trade?.close_trace_json && typeof trade.close_trace_json === 'object' ? trade.close_trace_json : {}),
            policy_version: EV12_POLICY_ID, rule_b_state: 'UNRESOLVED', reason: entry.reason || null,
            ev_decision_id: did, ev_trade_uid: es.ev_trade_uid || null, close_writer: 'RULE_B',
            close_digest: ev12DigestOf(ev12CloseEvidence('RULE_B', did, es.ev_trade_uid, { rule_b_state: 'UNRESOLVED', reason: entry.reason || null })) } };
    }
    const f = entry.fill || {};
    const econ = entry.economics && entry.economics.status === 'OK' ? entry.economics : null;
    const units = Number(econ?.units ?? es.entry_fill?.units ?? trade?.lot_size);
    const entryCash = Number(es.entry_fill?.entry_cash_pts ?? econ?.entry_cash_pts);
    const closeValue = Number(f.close_value_pts);
    if (!Number.isFinite(units) || !Number.isFinite(closeValue) || (!econ && !Number.isFinite(entryCash))) return null;
    const r2 = (x) => Math.round(Number(x) * 100) / 100;
    const gross = econ ? r2(econ.gross_pnl) : r2(units * (entryCash + closeValue));
    const reason = f.kind === 'LATE_EXIT' ? 'RULE_B_LATE_EXIT' : 'RULE_B_PLANNED_EXIT';
    const exitIso = f.ts_iso ? new Date(f.ts_iso).toISOString() : null;
    const net = econ ? r2(econ.net_pnl) : null;
    const did = entry.decision_id || es.ev_decision_id || null;
    const digest = ev12DigestOf(ev12CloseEvidence('RULE_B', did, es.ev_trade_uid, { status: 'CLOSED', exit_reason: reason,
        exit_date: exitIso, actual_pnl: gross, net_pnl: net, fill: f }));
    return {
        status: 'CLOSED', exit_date: exitIso, actual_pnl: gross, canonical_won: gross > 0, outcome_h2: gross > 0 ? 1 : 0,
        exit_premium: Math.abs(closeValue), exit_reason: reason,
        // R4: net from the canonical dated Python fee contract (computed natively at fill time); never a JS formula
        net_pnl: net, net_won: net === null ? null : net > 0,
        friction_cost: econ ? r2(econ.fees_total) : null,
        friction_version: econ ? (econ.exit_fee_identity?.fee_contract_version || null) : null,
        friction_breakdown_json: econ ? { entry_fee: r2(econ.entry_fee), exit_fee: r2(econ.exit_fee),
            entry_fee_identity: econ.entry_fee_identity || null, exit_fee_identity: econ.exit_fee_identity || null,
            economics_version: econ.economics_version, units } : null,
        close_trace_json: {
            source: 'rule_b_native_ledger', policy_version: EV12_POLICY_ID, exit_reason: reason,
            ev_decision_id: did, ev_trade_uid: es.ev_trade_uid || null, close_writer: 'RULE_B', close_digest: digest,
            closed_at: exitIso, gross_close_pnl: gross, net_close_pnl: net,
            net_status: econ ? 'CANONICAL_DATED_FEES' : `UNKNOWN:${entry.economics?.reason || 'ECONOMICS_UNAVAILABLE'}`,
            fill: f, trade_mode: 'swing', paper: true
        }
    };
}

/** Deterministic canonical JSON (sorted keys) for close evidence (Codex D2). */
function ev12Canon(v) {
    if (Array.isArray(v)) return '[' + v.map(ev12Canon).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + ev12Canon(v[k])).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
}

function ev12Fnv64(str) {
    let h = 0xcbf29ce484222325n;
    const P = 0x100000001b3n, MASK = 0xffffffffffffffffn;
    for (let i = 0; i < str.length; i++) { h ^= BigInt(str.charCodeAt(i)); h = (h * P) & MASK; }
    return h.toString(16).padStart(16, '0');
}

/**
 * Codex D2: the COMPLETE frozen close evidence in a canonical form - writer, decision, uid, status, exit reason,
 * exit timestamp, gross, net and (Rule B) the fill kind/time/close value and every leg's instrument, quantity,
 * executed price, bid/ask and quote source time. Only key order and harmless numeric/timestamp representation are
 * normalized. Built identically from a patch and from a read-back row, so the STORED fields are what is proven.
 */
function ev12CloseEvidence(writer, did, uid, src) {
    // Codex R4-D2: strict, value-PRESERVING numeric canonicalization (no rounding). A number or numeric string maps to
    // its exact shortest round-trip form (1, 1.0, '1.000' -> '1'); booleans, objects, non-numeric strings, non-finite
    // values, fractional quantities and fractional source milliseconds are rejected -> the evidence is INVALID (null)
    // and no proof / winner can be built from it.
    const BAD = {};
    const NUMRE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
    const num = (x, { nullable = true, integer = false } = {}) => {
        if (x === null || x === undefined) { if (nullable) return null; throw BAD; }
        let v;
        if (typeof x === 'number') v = x;
        else if (typeof x === 'string' && NUMRE.test(x.trim())) v = Number(x.trim());
        else throw BAD;
        if (!Number.isFinite(v) || (integer && !Number.isInteger(v))) throw BAD;
        return String(v === 0 ? 0 : v);
    };
    const iso = (x) => {
        if (x === null || x === undefined || x === '') return null;
        if (typeof x !== 'string') throw BAD;
        const t = Date.parse(x); if (!Number.isFinite(t)) throw BAD;
        return new Date(t).toISOString();
    };
    const str = (x) => { if (x === null || x === undefined || x === '') return null; if (typeof x !== 'string') throw BAD; return x; };
    try {
        const ev = { v: 2, writer, did: did || null, uid: uid || null };
        if (src.rule_b_state === 'UNRESOLVED') {
            ev.rule_b_state = 'UNRESOLVED'; ev.reason = str(src.reason);
            return ev12Canon(ev);
        }
        Object.assign(ev, { status: str(src.status), exit_reason: str(src.exit_reason), exit_date: iso(src.exit_date),
            gross: num(src.actual_pnl), net: num(src.net_pnl) });
        if (writer === 'RULE_B') {
            const f = src.fill;
            if (!f || typeof f !== 'object' || Array.isArray(f) || !Array.isArray(f.legs)) throw BAD;
            ev.fill = { kind: str(f.kind), ts: iso(f.ts_iso), close: num(f.close_value_pts),
                legs: f.legs.map(l => {
                    if (!l || typeof l !== 'object' || Array.isArray(l)) throw BAD;
                    return { k: str(l.instrument_key), q: num(l.qty, { nullable: false, integer: true }),
                        p: num(l.price, { nullable: false }), b: num(l.bid), a: num(l.ask),
                        t: num(l.quote_ts_ms, { integer: true }) };
                }) };
        }
        return ev12Canon(ev);
    } catch (e) {
        if (e === BAD) return null;
        throw e;
    }
}

function ev12DigestOf(evidence) { return evidence === null ? null : 'ev12close2:' + ev12Fnv64(evidence); }

function ev12RowIdentity(row) {
    const es = ev12EntrySnapshot(row || {});
    const ct = row?.close_trace_json && typeof row.close_trace_json === 'object' ? row.close_trace_json : {};
    return { did: es.ev_decision_id || null, uid: es.ev_trade_uid || null, ct };
}

function ev12PatchEvidence(patch) {
    const ct = patch.close_trace_json || {};
    return ev12CloseEvidence(ct.close_writer, ct.ev_decision_id, ct.ev_trade_uid, {
        status: patch.status, exit_reason: patch.exit_reason, exit_date: patch.exit_date, actual_pnl: patch.actual_pnl,
        net_pnl: patch.net_pnl, fill: ct.fill, rule_b_state: ct.rule_b_state, reason: ct.reason });
}

function ev12RowEvidence(row, writer) {
    const { did, uid, ct } = ev12RowIdentity(row);
    return ev12CloseEvidence(writer, did, uid, {
        status: row.status, exit_reason: row.exit_reason, exit_date: row.exit_date, actual_pnl: row.actual_pnl,
        net_pnl: row.net_pnl, fill: ct.fill, rule_b_state: ct.rule_b_state, reason: ct.reason });
}

/** Codex C2/D2: proof that THIS journaled close landed - identity, digest AND every stored evidence field. */
function ev12RemoteApplied(row, patch) {
    if (!row || !patch) return false;
    const want = patch.close_trace_json || {};
    const { did, uid, ct } = ev12RowIdentity(row);
    if (!want.close_digest || ct.close_digest !== want.close_digest || ct.close_writer !== want.close_writer) return false;
    if (did !== want.ev_decision_id || uid !== want.ev_trade_uid) return false;
    if (patch.status === 'CLOSED' && row.status !== 'CLOSED') return false;
    const ev = ev12PatchEvidence(patch);
    return ev !== null && ev12DigestOf(ev) === want.close_digest && ev12RowEvidence(row, want.close_writer) === ev;
}

/** A competing winner is proven only by a self-consistent stored close (stored fields hash to its digest). */
function ev12WinnerOf(row, writer, did, uid) {
    const r = ev12RowIdentity(row);
    return !!row && row.status === 'CLOSED' && r.ct.close_writer === writer && !!r.ct.close_digest
        && r.did === did && r.uid === uid && ev12RowEvidence(row, writer) !== null
        && ev12DigestOf(ev12RowEvidence(row, writer)) === r.ct.close_digest;
}
function ev12ManualWinner(row, did, uid) { return ev12WinnerOf(row, 'MANUAL', did, uid); }
function ev12RuleBWinner(row, did, uid) { return ev12WinnerOf(row, 'RULE_B', did, uid); }

async function applyRuleBFill(entryIn) {
    let entry = entryIn;
    const id = String(entry.trade_id || '');
    if (!id) return { state: 'SKIPPED' };
    STATE.ev12Applying_ = STATE.ev12Applying_ || {};
    if (STATE.ev12Applying_[id]) return { state: 'IN_FLIGHT' };
    STATE.ev12Applying_[id] = true;
    try {
        // A missing open-trade cache entry is NOT proof of closure: the remote row decides.
        const local = findOpenTradeById(id);
        if (entry.state === 'MANUAL_CLOSED' || entry.manual_pending) {
            // Codex C2/D1: a manual close retries through the shared arbitration first (user intent); a patchless
            // legacy intent is reconciled against the remote row.
            const m = entry.manual_patch ? await ev12ManualDeliver(id, entry.manual_patch, local || null, null)
                : await ev12ReconcileUnjournaledManual(entry);
            if (m.state === 'MANUAL_INTENT_WITHDRAWN' && entry.state === 'EXIT_FILLED') entry = { ...entry, manual_pending: false };
            else if (m.state !== 'RULE_B_WON' || entry.state !== 'EXIT_FILLED') return m;
            else entry = { ...entry, manual_pending: false };
        }
        if (entry.state === 'MANUAL_CLOSED') return { state: 'MANUAL_PENDING', reason: 'NOT_JOURNALED' };
        const remote = await DB.readTrade(id);
        if (!remote) { NativeBridge.evRuleBRemoteFailed(id, 'READBACK_FAILED'); return { state: 'REMOTE_PENDING' }; }
        const trade = local || remote;
        let patch = entry.journal_patch || null;
        if (!patch) {
            patch = ev12ClosePatch(entry, trade);
            if (!patch) { NativeBridge.evRuleBRemoteFailed(id, 'PATCH_INPUTS_MISSING'); return { state: 'REMOTE_PENDING' }; }
            const j = NativeBridge.evRuleBJournal(id, JSON.stringify(patch));
            if (j !== 'JOURNALED' && j !== 'ALREADY_JOURNALED') return { state: 'REMOTE_PENDING', reason: j };
        }
        const did = patch.close_trace_json?.ev_decision_id || null;
        const uid = patch.close_trace_json?.ev_trade_uid || null;
        const decide = (row) => {
            if (ev12RemoteApplied(row, patch)) return ev12Ack(id, 'REMOTE_CONFIRMED', trade, patch, !!local);
            if (ev12ManualWinner(row, did, uid)) return ev12Ack(id, 'MANUAL_CLOSE_CONFLICT', trade, patch, !!local);
            if (row && row.status && row.status !== 'OPEN') {
                // closed, but neither this exact frozen close nor a proven manual close of this trade: no ACK
                NativeBridge.evRuleBRemoteFailed(id, 'CLOSE_PROOF_MISMATCH');
                return { state: 'ARBITRATION_MISMATCH' };
            }
            return null;
        };
        const first = decide(remote);
        if (first) return first;
        const wrote = await DB.updateOpenTrade(id, patch);       // conditional: only while status = OPEN
        const after = await DB.readTrade(id);
        const second = after ? decide(after) : null;
        if (second) return second;
        NativeBridge.evRuleBRemoteFailed(id, wrote ? 'READBACK_MISMATCH' : 'UPDATE_FAILED');
        return { state: 'REMOTE_PENDING' };
    } finally {
        delete STATE.ev12Applying_[id];
    }
}

function ev12Ack(id, state, trade, patch, wasLocal) {
    const ok = NativeBridge.evRuleBAckState(id, state);
    if (state === 'REMOTE_CONFIRMED' && patch.status === 'CLOSED') {
        if (wasLocal) removeOpenTradeFromState(id);
        recordClosedTradeToNative({ ...trade, id }, patch);
        addNotificationLog('Rule B Paper exit', `${ev12EntrySnapshot(trade).ev_structure || trade.strategy_type}: ${patch.exit_reason} gross ₹${patch.actual_pnl}${patch.net_pnl === null ? '' : ` · net ₹${patch.net_pnl}`}`,
            Number(patch.net_pnl ?? patch.actual_pnl) >= 0 ? 'entry' : 'urgent');
    } else if (state === 'REMOTE_CONFIRMED') {
        if (trade && wasLocal) trade.rule_b_state = 'UNRESOLVED';
        addNotificationLog('Rule B unresolved', `${id}: no valid executable quote by the expiry deadline — manual review required.`, 'urgent');
    } else {
        addNotificationLog('Rule B fill superseded', `${id}: the trade was already closed manually; Rule B fill kept as evidence only.`, 'entry');
    }
    renderAll();
    return { state, acked: !!ok };
}

/**
 * Codex C2: manual close of a Rule B experiment trade through the shared arbitration. Returns
 * { state: MANUAL_WON | RULE_B_WON | MANUAL_PENDING, reason }.
 */
/** Codex D2: the frozen manual close patch (writer MANUAL, digest over its complete stored evidence). */
function ev12ManualPatch(trade, remotePatch) {
    const es = ev12EntrySnapshot(trade);
    const did = es.ev_decision_id || null, uid = es.ev_trade_uid || null;
    const ct0 = remotePatch.close_trace_json && typeof remotePatch.close_trace_json === 'object' ? remotePatch.close_trace_json : {};
    let patch = { ...remotePatch, close_trace_json: { ...ct0, close_writer: 'MANUAL', ev_decision_id: did, ev_trade_uid: uid } };
    delete patch.close_trace_json.fill;   // the manual writer carries no Rule B fill
    if (JSON.stringify(patch).length > 15000 && patch.journey_stats) {
        // bounded native journal: the poll timeline is the only unbounded part of a close patch
        patch = { ...patch, journey_stats: { ...patch.journey_stats, timeline: [], timeline_dropped: true } };
    }
    patch.close_trace_json.close_digest = ev12DigestOf(ev12PatchEvidence(patch));
    return patch;
}

/**
 * Codex C2 + D1: manual close of a Rule B experiment trade. The manual intent and its complete frozen retry patch
 * are recorded natively in ONE durable transaction (evManualCloseRequest); a refusal records nothing and Rule B keeps
 * the position. Returns { state: MANUAL_WON | RULE_B_WON | MANUAL_PENDING | NOT_RECORDED | MANUAL_ALREADY_RECORDED }.
 */
async function ev12ManualClose(trade, nativePatch, remotePatch) {
    const id = String(trade.id);
    const es = ev12EntrySnapshot(trade);
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.evManualCloseRequest !== 'function') {
        return { state: 'NOT_RECORDED', reason: 'NATIVE_LEDGER_UNAVAILABLE' };
    }
    const patch = ev12ManualPatch(trade, remotePatch);
    let r;
    try { r = NativeBridge.evManualCloseRequest(id, String(es.ev_decision_id || ''), JSON.stringify(patch)); }
    catch (e) { return { state: 'NOT_RECORDED', reason: 'NATIVE_REQUEST_FAILED' }; }
    if (r === 'RULE_B_ALREADY_CONFIRMED') return { state: 'RULE_B_WON' };
    if (r === 'ALREADY_MANUAL') return { state: 'MANUAL_ALREADY_RECORDED' };
    if (r === 'JOURNALED_PATCH_DIFFERS') return { state: 'MANUAL_PENDING', reason: r };   // the earlier request is retried
    if (r !== 'MANUAL_PENDING' && r !== 'RULE_B_TERMINAL_PENDING_DELIVERY' && r !== 'ALREADY_JOURNALED') {
        return { state: 'NOT_RECORDED', reason: r || 'REFUSED' };
    }
    return ev12ManualDeliver(id, patch, trade, nativePatch);
}

/** Codex D1: a manual intent without a journaled patch (pre-D1 interruption) is reconciled, never left hidden. */
async function ev12ReconcileUnjournaledManual(entry) {
    const id = String(entry.trade_id || '');
    const row = await DB.readTrade(id);
    if (!row) return { state: 'MANUAL_PENDING', reason: 'READBACK_FAILED' };
    const { did, uid } = ev12RowIdentity(row);
    if (!row.status || row.status === 'OPEN') {
        // no manual close landed and no patch exists: withdraw the intent (Rule B owns the position again)
        const w = typeof NativeBridge.evManualIntentAbandon === 'function' ? NativeBridge.evManualIntentAbandon(id) : 'UNAVAILABLE';
        // the next acceptance recovery reinstalls the ORIGINAL frozen entry (no longer skipped as manual-pending)
        addNotificationLog('Experiment manual close not delivered', `${id}: the earlier manual close was interrupted before it was saved; Rule B manages the position again. Close it again if still wanted.`, 'urgent');
        return { state: 'MANUAL_INTENT_WITHDRAWN', reason: w };
    }
    if (ev12ManualWinner(row, did, uid)) { NativeBridge.evManualCloseResult(id, 'MANUAL_WON'); return { state: 'MANUAL_WON' }; }
    if (entry.state === 'EXIT_FILLED' && ev12RuleBWinner(row, did, uid)) { NativeBridge.evManualCloseResult(id, 'RULE_B_WON'); return { state: 'RULE_B_WON' }; }
    return { state: 'MANUAL_PENDING', reason: 'CLOSE_PROOF_MISMATCH' };
}

async function ev12ManualDeliver(id, patch, trade, nativePatch) {
    const did = patch.close_trace_json?.ev_decision_id || null, uid = patch.close_trace_json?.ev_trade_uid || null;
    const decide = (row) => {
        if (!row) return null;
        if (ev12RemoteApplied(row, patch)) return 'MANUAL_WON';
        if (ev12RuleBWinner(row, did, uid)) return 'RULE_B_WON';
        if (row.status && row.status !== 'OPEN') return 'MISMATCH';
        return null;
    };
    let row = await DB.readTrade(id);
    if (!row) return { state: 'MANUAL_PENDING', reason: 'READBACK_FAILED' };
    let d = decide(row);
    if (!d) {
        const wrote = await DB.updateOpenTrade(id, patch);
        row = await DB.readTrade(id);
        d = decide(row) || (wrote ? 'UNCONFIRMED' : 'UPDATE_FAILED');
    }
    if (d === 'MANUAL_WON' || d === 'RULE_B_WON') {
        NativeBridge.evManualCloseResult(id, d);
        if (d === 'MANUAL_WON') recordClosedTradeToNative({ ...(trade || row), id }, nativePatch || patch);
        return { state: d, patch: d === 'MANUAL_WON' ? patch : undefined };
    }
    return { state: 'MANUAL_PENDING', reason: d === 'MISMATCH' ? 'CLOSE_PROOF_MISMATCH' : d };
}

/** Manual close of a Rule B trade: Rule B stops natively; the close stays MANUAL_PENDING until arbitration. */
function ev12NoteManualClose(trade) {
    if (!isEvRuleBTrade(trade) || typeof NativeBridge === 'undefined' || typeof NativeBridge.evNoteManualClose !== 'function') return null;
    try { return NativeBridge.evNoteManualClose(String(trade.id), String(ev12EntrySnapshot(trade).ev_decision_id || '')); }
    catch (_) { return null; }
}

function applyRuleBFills() {
    if (typeof NativeBridge === 'undefined' || typeof NativeBridge.evRuleBPending !== 'function') return;
    if (STATE.ev12Applying) return;
    STATE.ev12Applying = true;
    (async () => {
        try {
            const pending0 = safeParseNB(NativeBridge.evRuleBPending(), []);
            const manual = new Set((Array.isArray(pending0) ? pending0 : [])
                .filter(e => e && (e.state === 'MANUAL_CLOSED' || e.manual_pending)).map(e => String(e.trade_id)));
            await ev12RecoverAcceptances(manual);
            const pending = safeParseNB(NativeBridge.evRuleBPending(), []);
            for (const e of Array.isArray(pending) ? pending : []) await applyRuleBFill(e);
        }
        catch (err) { console.warn('[EV12] Rule B apply failed:', err?.message || err); }
        finally { STATE.ev12Applying = false; }
    })();
}

// ═══════════════════════════════════════════════════════════════
// UI RENDERING
// ═══════════════════════════════════════════════════════════════

function friendlyType(type) {
    return {
        BEAR_CALL: 'Bear Call',
        BULL_PUT: 'Bull Put',
        BEAR_PUT: 'Bear Put',
        BULL_CALL: 'Bull Call',
        IRON_CONDOR: 'Iron Condor',
        IRON_BUTTERFLY: 'Iron Butterfly',
        DOUBLE_DEBIT: 'Double Debit'
    }[type] || type;
}

function forceIcon(val) {
    if (val === 1) return '<span class="force-pos">✅</span>';
    if (val === -1) return '<span class="force-neg">❌</span>';
    return '<span class="force-neutral">⚠️</span>';
}

function alignmentDots(aligned) {
    const on = '🟢';
    const off = '⚫';
    return on.repeat(aligned) + off.repeat(3 - aligned);
}

// ═══ BRAIN RENDERING — shared helpers + per-tab rendering ═══

const BRAIN_COLORS = {
    bullish: 'var(--green)', bearish: 'var(--danger)',
    caution: '#f59e0b', neutral: 'var(--text-muted)'
};

function renderBrainCard(ins) {
    const color = BRAIN_COLORS[ins.impact] || BRAIN_COLORS.neutral;
    const filled = Math.min(5, Math.max(0, ins.strength || 0));
    const dots = '●'.repeat(filled) + '○'.repeat(5 - filled);
    return `<div class="brain-card" style="border-left-color:${color}">
        <div class="brain-card-header">
            <span class="brain-icon">${ins.icon || '🧠'}</span>
            <span class="brain-label">${ins.label}</span>
            <span class="brain-strength" style="color:${color}">${dots}</span>
        </div>
        <div class="brain-detail">${ins.detail}</div>
    </div>`;
}

// ═══ B510 MARKET VIEW SEMANTICS ═══
// The legacy verdict `direction` is MIXED (synthesis view before alignment, selected
// strategy lane after it). The market label trusts ONLY the frozen synthesis view
// (verdict.market_direction, semantics v>=1) or a thesis captured with it. It never
// falls back to legacy `direction`; a legacy payload shows unavailable.
function b510MarketView(verdict) {
    const v = verdict && typeof verdict === 'object' ? verdict : {};
    const ok = (x) => x === 'BULL' || x === 'BEAR' || x === 'NEUTRAL';
    if (Number(v.direction_semantics_version) >= 1 && v.market_view_status === 'AVAILABLE' && ok(v.market_direction)) {
        return v.market_direction;
    }
    const t = v.market_thesis;
    if (t && typeof t === 'object' && ok(t.market_direction)) return t.market_direction;
    return null;
}

function b510MarketViewLine(verdict) {
    const view = b510MarketView(verdict);
    return view ? `Market view: ${view} · unvalidated, not a forecast` : 'Market view: unavailable';
}

function b510StrategyDirectionLine(verdict) {
    const lane = verdict && typeof verdict === 'object' ? verdict.execution_lane_direction : null;
    if (lane !== 'BULL' && lane !== 'BEAR' && lane !== 'NEUTRAL') return '';
    return `Strategy direction: ${lane} · selected spread lane, not buy-call/buy-put advice`;
}
// ═══ END B510 MARKET VIEW ═══

function renderBrainInsights() {
    const bi = bd;
    const liveWindow = isLiveRecommendationWindow();
    const freshness = brainFreshnessStatus(bi);
    const verdict = bi?.verdict;
    const market = bi?.market || [];
    const timing = bi?.timing || [];
    const risk = bi?.risk || [];
    const all = [...market, ...timing, ...risk];

    if (!all.length && !verdict && !STATE.brainReady && !STATE.brainError) return '';

    const age = STATE.brainLastRun > 0 ? Math.round((Date.now() - STATE.brainLastRun) / 1000) : null;
    const ageText = age !== null ? (age < 60 ? `${age}s ago` : `${Math.round(age/60)}m ago`) : '';

    // VERDICT CARD — the ONE answer
    let verdictHtml = '';
    if (!liveWindow) {
        verdictHtml = `<div class="brain-card" style="border-left-color:var(--text-muted);border-left-width:4px;padding:10px 12px">
            <div style="font-size:14px;font-weight:700;color:var(--text-muted)">Market closed</div>
            <div class="brain-detail" style="margin-top:4px">Live recommendation archived after the trading window. Review saved signals and ML outcomes instead of acting on the last intraday verdict.</div>
        </div>`;
    } else if (!freshness.fresh) {
        verdictHtml = `<div class="brain-card" style="border-left-color:var(--danger);border-left-width:4px;padding:10px 12px">
            <div style="font-size:14px;font-weight:700;color:var(--danger)">Brain result unavailable</div>
            <div class="brain-detail" style="margin-top:4px">${freshness.reason}. Old recommendations are display-only and cannot authorize a trade.</div>
        </div>`;
    } else if (isIndexAuthorityActive(bi)) {
        verdictHtml = renderIndexAuthorityPanels(bi);
    } else if (verdict && verdict.action) {
        const vColor = verdict.action === 'WAIT' || verdict.action === 'STOP' ? 'var(--warn)' :
            verdict.direction === 'BULL' ? 'var(--green)' : verdict.direction === 'BEAR' ? 'var(--danger)' : 'var(--accent)';
        const confBar = verdict.confidence > 0 ? `<div style="height:3px;background:var(--border);border-radius:2px;margin-top:4px"><div style="height:100%;width:${verdict.confidence}%;background:${vColor};border-radius:2px"></div></div>` : '';
        const urgencyText = verdict.action === 'WAIT' && verdict.urgency === 'ENTER NOW' ? '' : (verdict.urgency || '');
        verdictHtml = `<div class="brain-card" style="border-left-color:${vColor};border-left-width:4px;padding:10px 12px">
            <div style="font-size:14px;font-weight:700;color:${vColor}">${verdict.action}${verdict.strategy ? ' — ' + verdict.strategy.replace('_', ' ') : ''}</div>
            <div style="font-size:12px;font-weight:600;margin-top:2px">${urgencyText} ${verdict.confidence > 0 ? '· Confidence: ' + verdict.confidence + '%' : ''}</div>
            ${confBar}
            <div class="brain-detail">${b510MarketViewLine(verdict)}</div>
            ${b510StrategyDirectionLine(verdict) ? `<div class="brain-detail">${b510StrategyDirectionLine(verdict)}</div>` : ''}
            <div class="brain-detail" style="margin-top:4px">${verdict.reasoning || ''}</div>
            ${verdict.conflicts?.length ? `<div style="font-size:10px;color:var(--warn);margin-top:3px">⚠️ ${verdict.conflicts.join(' · ')}</div>` : ''}
        </div>`;
    }

    // Details — collapsible
    // Legacy Kelly / combined-direction / win-rate cards do not describe this policy.
    const sorted = isIndexAuthorityActive(bi) ? [] : [...risk, ...market.filter(i => i.strength >= 3), ...timing, ...market.filter(i => i.strength < 3)];
    const detailsHtml = sorted.length ? `<details style="margin-top:4px"><summary style="font-size:11px;color:var(--text-muted);cursor:pointer">▸ ${sorted.length} signals</summary>${sorted.map(renderBrainCard).join('')}</details>` : '';

    return `<div class="brain-section">
        <div class="brain-header">🧠 Copilot <span class="brain-meta">${ageText}</span></div>
        ${verdictHtml}
        ${detailsHtml}
    </div>`;
}

// ═══ Delivery A (draft): per-index direction authority (index_direction_v1) ═══
// One authority per index; no combined direction, no cross-index ranking. Real's displayed
// recommendations follow it (owner decision D3); Real order restrictions are unchanged.
const INDEX_SELECTOR_KEY = 'mr_index_selector_v1';
function isIndexAuthorityActive(bi) {
    return bi?.direction_authority?.active === 'index_direction_v1' && bi?.by_index && typeof bi.by_index === 'object';
}
function getIndexSelector() {
    return 'BNF';
}
function setIndexSelector(v) {
    v = 'BNF';
    try { localStorage.setItem(INDEX_SELECTOR_KEY, v); } catch (e) { /* display preference */ }
    // R5 s2: the selector also gates NEW managed admission natively (read into the analysis context)
    try { window.NativeBridge?.setIndexSelector?.(v); } catch (e) { /* native unavailable: display only */ }
    if (typeof renderAll === 'function') renderAll();
}
// R5 s2: explicit user choice between the index's allowed alternatives for a manual Paper entry.
// No EV / ML preference and no default: the user taps one specific alternative; native validates it against
// the CURRENT published result (same decision, allowed, executable) and persists the choice.
let PENDING_STRUCTURE_CHOICE = null;
function indexStructureChoiceAvailable(candidate, dec) {
    const ix = String(candidate?.index || '').toUpperCase();
    const sel = getIndexSelector();
    if (sel !== 'BOTH' && sel !== ix) return false;
    return dec?.action?.value === 'CANDIDATES' && candidate?.entryEligible === true
        && (dec?.structure_policy?.allowed || []).includes(candidate?.type);
}
function chooseIndexStructureForPaper(ix, decisionId, candidateId) {
    if (String(ix).toUpperCase() !== 'BNF') {
        return { status: 'REJECTED', reason: 'INDEX_RETIRED_BNF_ONLY' };
    }
    let out = null;
    // Recheck Paper authorization and capacity BEFORE recording a native choice, so a choice
    // cannot be recorded for an entry that takeTrade would refuse. Gates are unchanged.
    const src = typeof findCandidateById === 'function' ? findCandidateById(candidateId) : null;
    if (!src) {
        out = { status: 'REJECTED', reason: 'CANDIDATE_NOT_FOUND' };
        alert(`Choice not accepted: ${out.reason}`);
        return out;
    }
    const auth = paperObservationAuthorization(src);
    if (!auth?.allowed) {
        out = { status: 'REJECTED', reason: `PAPER_UNAVAILABLE: ${auth?.reason || 'not authorized'}` };
        alert(`Choice not accepted: ${out.reason}`);
        return out;
    }
    const cap = paperTradeCapacity(src.index || ix);
    if (!cap?.available) {
        out = { status: 'REJECTED', reason: `PAPER_FULL (${cap?.count}/${cap?.limit})` };
        alert(`Choice not accepted: ${out.reason}`);
        return out;
    }
    try {
        if (typeof window.NativeBridge?.indexAuthorityChoose !== 'function') {
            out = { status: 'REJECTED', reason: 'BRIDGE_UNAVAILABLE' };
        } else {
            out = JSON.parse(window.NativeBridge.indexAuthorityChoose(ix, decisionId, candidateId) || '{}');
        }
    } catch (e) { out = { status: 'ERROR' }; }
    if (out?.status !== 'CHOSEN') {
        alert(`Choice not accepted: ${out?.reason || out?.status || 'unknown'}`);
        return out;
    }
    PENDING_STRUCTURE_CHOICE = out.choice;
    if (typeof takeTrade === 'function') takeTrade(candidateId, true);
    return out;
}
function iaEsc(x) {
    return String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function indexAuthorityEntryAuthorization(candidate, bi) {
    const ix = String(candidate?.index || candidate?.index_key || '').toUpperCase();
    if (ix !== 'BNF') return { allowed: false, reason: 'INDEX_RETIRED_BNF_ONLY' };
    const dec = bi?.by_index?.[ix];
    if (!dec) return { allowed: false, reason: 'No per-index decision for this candidate' };
    const act = dec.action || {};
    if (act.value !== 'CANDIDATES') return { allowed: false, reason: `${ix} action ${act.value}: ${(act.reasons || []).join(', ') || dec.reason_codes?.join(', ') || ''}` };
    if (!(act.candidate_ids || []).includes(candidate?.id)) return { allowed: false, reason: `Candidate is not one of ${ix}'s policy candidates` };
    if (candidate?.entryEligible !== true) return { allowed: false, reason: 'Execution/risk checks not met' };
    if (bi?.decision_authority?.entry_recommendation_admission_notification_management === 'bnf_paper_entry_v1') {
        // The brain's managed selection is recorded evidence only. New Bank Nifty entries are recommended and admitted by the BNF card;
        // an explicit manual Paper choice (PENDING_STRUCTURE_CHOICE path) is separate and unaffected.
        return { allowed: false, reason: 'BNF_AUTHORITY_OWNS_ENTRY: use the BNF recommendation above, or choose a structure explicitly for manual Paper' };
    }
    const managed = bi?.managed_policy?.[ix];
    if (!managed?.selected || managed.selected.candidate_id !== candidate?.id) {
        return { allowed: false, reason: `Managed entry not admitted: ${managed?.reason || 'unknown'}` };
    }
    return { allowed: true, reason: '' };
}
function renderIndexAuthorityPanel(ix, dec, cands, managed) {
    if (!dec) return `<div class="brain-card"><b>${ix}</b>: no decision</div>`;
    const di = dec.direction || {};
    const v = di.value || 'UNAVAILABLE';
    const col = v === 'BULL' ? 'var(--green)' : v === 'BEAR' ? 'var(--danger)' : v === 'NEUTRAL' ? 'var(--accent)' : 'var(--text-muted)';
    const reasons = (dec.reason_codes || []).join(', ');
    const cal = dec.calendar_coverage && dec.calendar_coverage.status !== 'COVERED'
        ? `<div class="brain-detail" style="color:var(--warn)">CALENDAR_UNAVAILABLE: ${iaEsc(dec.calendar_coverage.reason)}</div>` : '';
    const act = dec.action || {};
    const candRows = (cands || []).map(c => {
        const el = c.entryEligibility || {};
        const g = (managed?.gates || []).find(x => x.candidate_id === c.id);
        return `<div class="brain-detail">• ${iaEsc(c.type)} ${iaEsc((c.legs || []).map(l => `${l.action[0]}${l.strike}${l.option_type}`).join(' '))}
            · W${iaEsc(c.width)} · max loss ${c.maxLoss == null ? 'n/a (lot unavailable)' : '₹' + Math.round(c.maxLoss)}
            · ${c.entryEligible ? 'checks OK' : 'not eligible: ' + iaEsc((el.reasons || []).join(', '))}
            ${g ? ` · managed: ${g.admit ? 'admissible' : iaEsc((g.reasons || []).join(', '))}` : ''}
            ${indexStructureChoiceAvailable(c, dec) ? `<button class="ia-choose" style="font-size:11px;margin-left:4px" onclick="chooseIndexStructureForPaper('${iaEsc(ix)}','${iaEsc(dec.decision_id)}','${iaEsc(c.id)}')">Choose for Paper</button>` : ''}</div>`;
    }).join('');
    return `<div class="brain-card ia-panel" data-index="${ix}" style="border-left-color:${col};border-left-width:4px;padding:10px 12px">
        <div style="font-size:14px;font-weight:700;color:${col}">${ix} · ${iaEsc(v)}${di.strength ? ' ' + iaEsc(di.strength) : ''}</div>
        <div class="brain-detail">${iaEsc(dec.display || '')}</div>
        ${v === 'UNAVAILABLE' ? `<div class="brain-detail" style="color:var(--warn)">Unavailable: ${iaEsc(reasons)}</div>` : ''}
        ${cal}
        <div class="brain-detail">Regime: ${iaEsc(dec.regime?.value)} · Allowed: ${iaEsc((dec.structure_policy?.allowed || []).join(', ') || 'none')}</div>
        <div class="brain-detail">Action: <b>${iaEsc(act.value)}</b>${(act.reasons || []).length ? ' — ' + iaEsc(act.reasons.join(', ')) : ''}</div>
        ${candRows ? `<div style="margin-top:3px;font-size:11px">Policy candidates (alternatives, not ranked — choose one explicitly):</div>${candRows}` : ''}
        ${renderIndexAlerts(ix)}
        <div class="brain-detail" style="color:var(--text-muted)">Context only, not used: VIX ${iaEsc(dec.structure_policy?.vol_context?.value?.vix ?? 'n/a')}, PCR, walls, max pain, ML, EV, calibration</div>
    </div>`;
}
function renderIndexAuthorityPanels(bi) {
    const da = bi.direction_authority || {};
    return `<div class="ia-wrap">
        <div style="margin:4px 0"><b>Bank Nifty</b>
            <span style="font-size:10px;color:var(--text-muted)">BNF only · existing legacy positions retain close handling</span></div>
        ${renderIndexAuthorityPanel('BNF', bi.by_index?.BNF, bi.candidates_by_index?.BNF, bi.managed_policy?.BNF)}
        <div style="font-size:10px;color:var(--text-muted)">Policy ${iaEsc(da.active)} · ${iaEsc(da.structure_policy)} · ${iaEsc(da.construction)} · BNF-only direction · Real orders unchanged (manual)</div>
        ${renderSingleLegCard(bi)}
        ${renderDailyReviewCard()}
    </div>`;
}
// Delivery B: index_single_leg_v1 local Paper (explicit opt-in, explicit per-proposal admission). Shows every
// block reason; admission is re-validated natively against the CURRENT published result. No broker order.
let SINGLE_LEG_STORE = null;
function singleLegEnabled() {
    try { return window.NativeBridge?.getSingleLegPaperEnabled?.() === true; } catch (e) { return false; }
}
function setSingleLegEnabled(v) {
    try { window.NativeBridge?.setSingleLegPaperEnabled?.(v === true); } catch (e) { /* native unavailable */ }
    if (typeof renderAll === 'function') renderAll();
}
function loadSingleLegStore() {
    try {
        SINGLE_LEG_STORE = typeof window.NativeBridge?.singleLegRead === 'function'
            ? JSON.parse(window.NativeBridge.singleLegRead() || '{}') : { status: 'BRIDGE_UNAVAILABLE' };
    } catch (e) { SINGLE_LEG_STORE = { status: 'READ_ERROR' }; }
    return SINGLE_LEG_STORE;
}
// R8 (Codex R7 s2): admission is non-blocking. Native returns PENDING with a stable request id; the page
// polls singleLegAdmitStatus(id) until the coordinator reports a completed (or reconciled) outcome.
// R9 (Codex R8): no poll limit - a request stays "pending / outcome unconfirmed" until native reports a definitive
// (recorded or fenced) outcome; polling backs off and the pending ids survive a page reload, so a late outcome is
// still shown.
// Codex reply 20 Nov 2026: recovery no longer depends on the Market Copilot card.  resumeSingleLegPending() runs from
// the shared startup / lifecycle paths (boot, renderAll, reconcileNativeSessionUi, visibilitychange, bridge-ready)
// and restores every saved id into SINGLE_LEG_PENDING immediately, whatever the market hours, quote freshness or
// brain result.  Recovery only POLLS singleLegAdmitStatus(id) - it never resubmits an admission.  While the bridge
// is not ready the request stays pending (OUTCOME_UNCONFIRMED / BRIDGE_UNAVAILABLE) and the same chain keeps
// retrying.  At most one poll chain per request id (SINGLE_LEG_POLLING[id]).  The saved id is kept until a
// definitive outcome (completed or found); that outcome is shown on the Trade tab for the matching index and id.
const SINGLE_LEG_PENDING_KEY = 'mr_single_leg_pending_v1';
const SINGLE_LEG_LAST_OUTCOME_KEY = 'mr_single_leg_last_outcome_v1';
let SINGLE_LEG_PENDING = {};
let SINGLE_LEG_POLLING = {};
function saveSingleLegPending() {
    try { localStorage.setItem(SINGLE_LEG_PENDING_KEY, JSON.stringify(SINGLE_LEG_PENDING)); } catch (e) { /* storage optional */ }
}
// Last definitive outcome per index (shown on Trade beside the row; persisted for the same IST session only).
function singleLegLastOutcomes() {
    const g = globalThis;
    if (!g.__slLastOutcome) {
        let saved = {};
        try { saved = JSON.parse(localStorage.getItem(SINGLE_LEG_LAST_OUTCOME_KEY) || '{}') || {}; } catch (e) { saved = {}; }
        let today = '';
        try { today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()); } catch (e) { today = ''; }
        g.__slLastOutcome = {};
        for (const ix of ['NF', 'BNF']) if (saved[ix] && saved[ix].session_date === today) g.__slLastOutcome[ix] = saved[ix];
    }
    return g.__slLastOutcome;
}
function singleLegRecordOutcome(ix, rid, out, recovered) {
    const o = singleLegLastOutcomes();
    let today = '';
    try { today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()); } catch (e) { today = ''; }
    o[ix] = { request_id: rid || out?.request_id || null, status: String(out?.status || 'UNKNOWN'), reason: out?.reason ? String(out.reason) : null,
        reasons: Array.isArray(out?.reasons) ? out.reasons.map(String).slice(0, 6) : [], recovered: recovered === true,
        quote_requested: typeof out?.quote_requested === 'boolean' ? out.quote_requested : null, at_ms: Date.now(), session_date: today };
    try { localStorage.setItem(SINGLE_LEG_LAST_OUTCOME_KEY, JSON.stringify(o)); } catch (e) { /* storage optional */ }
    return o[ix];
}
// A chain waiting for the bridge is retried NOW (same chain: the older timer is superseded by the generation).
function kickSingleLegPoll(rid) {
    const c = SINGLE_LEG_POLLING[rid];
    if (!c || typeof c !== 'object' || !c.waitingBridge || typeof window.NativeBridge?.singleLegAdmitStatus !== 'function') return false;
    c.gen = (c.gen || 1) + 1; c.waitingBridge = false;
    const g = c.gen;
    setTimeout(() => pollSingleLegAdmit(c.ix, rid, 0, g), 0);
    return true;
}
function resumeSingleLegPending(origin) {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(SINGLE_LEG_PENDING_KEY) || '{}') || {}; } catch (e) { saved = {}; }
    const slT = typeof slTrace === 'function' ? slTrace : () => {};
    for (const [ix, p] of Object.entries(saved)) {
        if (!p?.request_id) continue;
        if (!SINGLE_LEG_PENDING[ix]) {
            SINGLE_LEG_PENDING[ix] = { ...p, recovered: true };
            slT('RECOVERY_STARTED', { index: ix, request_id: p.request_id, phase: p.phase || 'PENDING', origin: String(origin || 'resume'),
                bridge_ready: typeof window.NativeBridge?.singleLegAdmitStatus === 'function' });
        }
    }
    for (const [ix, p] of Object.entries(SINGLE_LEG_PENDING)) {
        if (!p?.request_id) continue;
        const rid = p.request_id;
        // one chain per request id: an existing chain is reused (a bridge-wait chain is only kicked), never doubled
        if (!SINGLE_LEG_POLLING[rid]) { SINGLE_LEG_POLLING[rid] = { ix, gen: 1 }; setTimeout(() => pollSingleLegAdmit(ix, rid, 0, 1), 400); }
        else if (typeof kickSingleLegPoll === 'function') kickSingleLegPoll(rid);
    }
}
// Codex review 17 Nov 2026 (A2/A3): the ONE shared check both recommendation cards (Copilot single-leg card and
// the Trade screen status) apply before offering a Paper admission.  Identity: a present plan decision id equal to
// the index decision's id; the plan, its contract and (when present) the decision all name the slot's index; one
// instrument key across plan, contract and quote_needed; option type agrees with the action.  Action: outright
// buys only - SELL_* is an uncovered short and is never offered (UNCOVERED_SHORT_NOT_OFFERED); anything else is
// ACTION_NOT_ALLOWED.  It does not touch research capture, existing positions or their exits, or Manual Paper.
const SL_OUTRIGHT_BUY_ACTION = /^BUY_(CE|PE)$/;
function singleLegAdmissionCheck(ix, bi) {
    if (String(ix).toUpperCase() !== 'BNF') return { ok: false, state: 'BLOCKED', reasons: ['INDEX_RETIRED_BNF_ONLY'] };
    const p = (bi?.single_leg_by_index || {})[ix];
    const d = bi?.by_index?.[ix];
    const id = x => (typeof x === 'string' && x.trim()) ? x.trim() : null;
    const out = (ok, state, reasons) => ({ ok, state, reasons, decision_id: ok ? id(p.decision_id) : null,
        instrument_key: ok ? id(p.instrument_key) : null, action: p?.action ?? null });
    if (!p || typeof p !== 'object') return out(false, 'RESULT_UNAVAILABLE', ['PLAN_NOT_COMPUTED']);
    const bad = [];
    const pdid = id(p.decision_id), ddid = id(d?.decision_id);
    if (!pdid) bad.push('PLAN_DECISION_ID_MISSING');
    if (!ddid) bad.push('DECISION_ID_MISSING');
    if (pdid && ddid && pdid !== ddid) bad.push('PLAN_DECISION_MISMATCH');
    if (String(p.index ?? '') !== ix) bad.push('PLAN_INDEX_MISMATCH');
    if (d && d.index != null && String(d.index) !== ix) bad.push('DECISION_INDEX_MISMATCH');
    const c = p.contract && typeof p.contract === 'object' ? p.contract : null;
    if (!c || String(c.index ?? '') !== ix) bad.push('CONTRACT_INDEX_MISMATCH');
    const key = id(p.instrument_key);
    if (!key) bad.push('INSTRUMENT_KEY_MISSING');
    else {
        if (!c || id(c.instrument_key) !== key) bad.push('CONTRACT_INSTRUMENT_MISMATCH');
        const qn = Array.isArray(p.quote_needed) ? p.quote_needed : [];
        if (qn.length && (qn.length !== 1 || qn[0] !== key)) bad.push('QUOTE_INSTRUMENT_MISMATCH');
    }
    if (bad.length) return out(false, 'RESULT_UNAVAILABLE', bad);
    const a = String(p.action ?? '');
    if (/^SELL/.test(a)) return out(false, 'BLOCKED', ['UNCOVERED_SHORT_NOT_OFFERED']);
    if (!SL_OUTRIGHT_BUY_ACTION.test(a)) return out(false, 'BLOCKED', ['ACTION_NOT_ALLOWED:' + (a || 'MISSING')]);
    if (p.option_type != null && String(p.option_type) !== a.slice(-2)) return out(false, 'RESULT_UNAVAILABLE', ['OPTION_TYPE_MISMATCH']);
    return out(true, null, []);
}
function singleLegAdmitButton(ix, chk) {
    return `<button class="sl-admit" style="font-size:11px;margin-left:4px" data-index="${iaEsc(ix)}" data-decision-id="${iaEsc(chk.decision_id)}" data-instrument-key="${iaEsc(chk.instrument_key)}" onclick="admitSingleLegFromButton(this)">Paper: fetch quote &amp; admit</button>`;
}
function admitSingleLegFromButton(el) {
    const g = k => (el && typeof el.getAttribute === 'function') ? el.getAttribute(k) : null;
    return admitSingleLeg(g('data-index'), g('data-decision-id'), g('data-instrument-key'));
}
// A1: the tap carries the decision id and instrument key the card DISPLAYED; native requires its first read to
// match both (DISPLAYED_PROPOSAL_CHANGED otherwise).  No identity -> nothing is sent.  A native build without the
// bound entry point is refused here rather than falling back to the index-only call.
// 20 Nov trace: TAP (displayed identity), then REFUSED (no request id: refused in the page / before Python) or
// SUBMITTED (request id) - the coordinator adds quote-started and the outcome natively.
function admitSingleLeg(ix, decisionId, instrumentKey) {
    if (String(ix).toUpperCase() !== 'BNF') return { status: 'REJECTED', reason: 'INDEX_RETIRED_BNF_ONLY' };
    let out = null;
    const did = typeof decisionId === 'string' ? decisionId.trim() : '';
    const key = typeof instrumentKey === 'string' ? instrumentKey.trim() : '';
    const slT = typeof slTrace === 'function' ? slTrace : () => {};
    slT('TAP', { index: ix, decision_id: did || null, instrument_key: key || null,
        trade_visible: typeof slTradeVisible === 'function' ? slTradeVisible() : null });
    try {
        out = !did || !key ? { status: 'REJECTED', reason: 'DISPLAYED_IDENTITY_REQUIRED' }
            : typeof window.NativeBridge?.singleLegAdmitDisplayed === 'function'
            ? JSON.parse(window.NativeBridge.singleLegAdmitDisplayed(ix, did, key) || '{}')
            : { status: 'REJECTED', reason: typeof window.NativeBridge?.singleLegAdmit === 'function' ? 'NATIVE_IDENTITY_BINDING_UNAVAILABLE' : 'BRIDGE_UNAVAILABLE' };
    } catch (e) { out = { status: 'ERROR', reason: 'BRIDGE_CALL_FAILED' }; }
    if (out?.status === 'PENDING' && out.request_id) {
        slT('SUBMITTED', { index: ix, request_id: out.request_id, decision_id: did, instrument_key: key });
        SINGLE_LEG_PENDING[ix] = { request_id: out.request_id, phase: 'QUEUED' };
        saveSingleLegPending();
        if (typeof renderAll === 'function') renderAll();
        const rid = out.request_id;
        if (!SINGLE_LEG_POLLING[rid]) { SINGLE_LEG_POLLING[rid] = { ix, gen: 1 }; setTimeout(() => pollSingleLegAdmit(ix, rid, 0, 1), 400); }
        return out;
    }
    slT(out?.request_id ? 'OUTCOME' : 'REFUSED', { index: ix, request_id: out?.request_id || null, decision_id: did || null,
        instrument_key: key || null, status: out?.status || 'UNKNOWN', reason: out?.reason || null,
        reasons: Array.isArray(out?.reasons) ? out.reasons : undefined, quote_requested: out?.request_id ? out.quote_requested : false,
        requires_new_tap: out?.requires_new_tap === true, stage: out?.request_id ? 'NATIVE_IMMEDIATE' : 'BEFORE_REQUEST' });
    return finishSingleLegAdmit(ix, out);
}
function pollSingleLegAdmit(ix, rid, n, gen) {
    const chain = SINGLE_LEG_POLLING[rid];
    // A completed request removes its chain. Both removed and superseded timers are stale.
    if (gen !== undefined && (chain?.gen !== gen || SINGLE_LEG_PENDING[ix]?.request_id !== rid)) return null;
    let st = null;
    const slT = typeof slTrace === 'function' ? slTrace : () => {};
    const ready = typeof window.NativeBridge?.singleLegAdmitStatus === 'function';
    if (!ready) {
        st = { status: 'PENDING', phase: 'OUTCOME_UNCONFIRMED', reason: 'BRIDGE_UNAVAILABLE' };
        if (chain && typeof chain === 'object' && !chain.waitingBridge) {
            chain.waitingBridge = true;
            slT('RECOVERY_BRIDGE_WAIT', { index: ix, request_id: rid, reason: 'BRIDGE_UNAVAILABLE', bridge_ready: false });
        }
    } else {
        if (chain && typeof chain === 'object') chain.waitingBridge = false;
        try { st = JSON.parse(window.NativeBridge.singleLegAdmitStatus(rid) || '{}'); }
        catch (e) { st = { status: 'PENDING', phase: 'OUTCOME_UNCONFIRMED', reason: 'STATUS_READ_ERROR' }; }
    }
    if (!st?.completed && st?.found !== true) {
        const prev = SINGLE_LEG_PENDING[ix];
        SINGLE_LEG_PENDING[ix] = { request_id: rid, phase: st?.phase || 'PENDING', ...(st?.reason ? { reason: String(st.reason) } : {}),
            ...(prev?.request_id === rid && prev.recovered ? { recovered: true } : {}) };
        saveSingleLegPending();
        if (typeof renderAll === 'function') renderAll();
        setTimeout(() => pollSingleLegAdmit(ix, rid, n + 1, gen), n < 150 ? 400 : 5000);
        return st;
    }
    delete SINGLE_LEG_POLLING[rid];
    return finishSingleLegAdmit(ix, st, rid);
}
function finishSingleLegAdmit(ix, out, rid) {
    const id = rid || out?.request_id || null;
    const pend = SINGLE_LEG_PENDING[ix];
    const recovered = !!(pend && pend.recovered && pend.request_id === id);
    // only the matching request is cleared: a refusal without a request id never drops another saved request
    if (!pend || (id && pend.request_id === id) || !pend.request_id) {
        delete SINGLE_LEG_PENDING[ix];
        saveSingleLegPending();
    }
    if (id) {
        const slT = typeof slTrace === 'function' ? slTrace : () => {};
        if (rid) slT(recovered ? 'RECOVERY_OUTCOME' : 'OUTCOME', { index: ix, request_id: id, status: out?.status || 'UNKNOWN',
            reason: out?.reason || null, reasons: Array.isArray(out?.reasons) ? out.reasons : undefined,
            quote_requested: typeof out?.quote_requested === 'boolean' ? out.quote_requested : undefined,
            requires_new_tap: out?.requires_new_tap === true, reconciled: out?.reconciled === true, recovered });
        if (typeof singleLegRecordOutcome === 'function') singleLegRecordOutcome(ix, id, out, recovered);
    }
    if (out?.status !== 'ADMITTED' && out?.status !== 'DUPLICATE_IGNORED') {
        const changed = /^DISPLAYED_PROPOSAL_CHANGED:/.test(String(out?.reason || ''));
        alert(changed
            ? `Single-leg Paper not admitted: the proposal changed after you tapped (${String(out.reason).split(':')[1]}). Nothing was admitted - review the current proposal and tap again. [${out.reason}]`
            : `Single-leg Paper not admitted: ${out?.reason || out?.status || 'unknown'}${(out?.reasons || []).length ? ' (' + out.reasons.join(', ') + ')' : ''}`);
    }
    loadSingleLegStore();
    if (typeof renderAll === 'function') renderAll();
    return out;
}
function singleLegCapital() {
    try { return JSON.parse(window.NativeBridge?.getSingleLegCapital?.() || '{"status":"UNAVAILABLE"}'); }
    catch (e) { return { status: 'UNAVAILABLE' }; }
}
function setSingleLegCapitalPrompt() {
    const v = Number(prompt('Capital (₹) used for single-leg Paper admission and the managed policy budget:', ''));
    let out = null;
    try { out = JSON.parse(window.NativeBridge?.setSingleLegCapital?.(v) || '{}'); } catch (e) { out = { status: 'ERROR' }; }
    if (out?.status !== 'OK') alert(`Capital not saved: ${out?.reason || out?.status || 'unknown'}`);
    if (typeof renderAll === 'function') renderAll();
    return out;
}
function renderSingleLegCard(bi) {
    resumeSingleLegPending();
    if (!!(bi && bi.decision_authority && bi.decision_authority.entry_recommendation_admission_notification_management === 'bnf_paper_entry_v1')) {
        // One authority: Bank Nifty entries are recommended, admitted and announced by the BNF card at the top of this tab. Existing
        // single-leg positions are still listed and managed below (renderSingleLegTradeStatus); only NEW entry is closed here.
        return '<div class="brain-detail sl-row" data-index="BNF">Bank Nifty single-leg Paper entry is handled by the BNF recommendation above; no separate proposal or admission is offered here.</div>';
    }
    const on = singleLegEnabled();
    const plans = bi?.single_leg_by_index || {};
    const sel = getIndexSelector();
    const rows = ['BNF'].map(ix => {
        const p = plans[ix];
        if (!p) return `<div class="brain-detail sl-row" data-index="${ix}">${ix}: no single-leg proposal${on ? '' : ' (Paper single-leg is off)'}</div>`;
        const why = (p.reasons || []).join(', ');
        const required = p.capital_required == null
            ? (p.action?.startsWith('SELL') ? 'required margin: pending broker check' : 'required capital: pending quote check')
            : `required capital ₹${Math.round(p.capital_required)} (${iaEsc(p.capital_basis || '')})`;
        const desc = p.action ? `${p.action.startsWith('SELL') ? 'WAIT · excluded ' : ''}${iaEsc(p.action)} ${iaEsc(p.strike ?? '')} · units ${iaEsc(p.units ?? p.contract?.lot_size ?? 'n/a')} · ${required}` : 'no action';
        // R7: a proposal waiting only for the broker snapshot is admissible-on-tap: native fetches the exact
        // instrument's dedicated quote and re-checks every gate at the actual time; otherwise every reason shows.
        // A2/A3: the shared identity + outright-buy check runs first; it blocks (with its reason) regardless of
        // the plan status, so an uncovered short or a mismatched identity is never offered from this card either.
        const chk = p.action ? singleLegAdmissionCheck(ix, bi) : { ok: false, state: 'BLOCKED', reasons: [] };
        const tappable = chk.ok && (p.status === 'ADMISSIBLE' || p.status === 'ELIGIBLE_PENDING_SNAPSHOT');
        const pend = SINGLE_LEG_PENDING[ix];
        const btn = pend ? `<span class="sl-pending" style="font-size:11px;margin-left:4px">${pend.phase === 'OUTCOME_UNCONFIRMED' ? 'outcome not yet confirmed — still checking' : 'admission pending'} (${iaEsc(pend.phase)})…</span>` : on && tappable
            ? singleLegAdmitButton(ix, chk) : '';
        const state = !chk.ok ? (chk.state === 'BLOCKED' ? 'blocked: ' : 'unavailable: ') + iaEsc(chk.reasons.concat(why ? [why] : []).join(', '))
            : p.status === 'ADMISSIBLE' ? 'admissible' : p.status === 'ELIGIBLE_PENDING_SNAPSHOT' ? 'needs a fresh broker snapshot at tap' : 'blocked: ' + iaEsc(why || 'unknown');
        return `<div class="brain-detail sl-row" data-index="${ix}">${ix}: ${desc} · ${state}${btn}${typeof singleLegReadinessLine === 'function' ? singleLegReadinessLine(ix, p) : ''}${typeof singleLegHoldLine === 'function' ? singleLegHoldLine(p) : ''}</div>`;
    }).join('');
    const st = loadSingleLegStore();
    const now = new Date();
    const overdue = (st?.positions || []).some(x => {
        if (x.status === 'EXIT_PENDING') return true;
        if (x.status !== 'OPEN') return false;
        if (x.paper_pilot === 'paper_strong_buy_60m_v1') {
            const deadline = Date.parse(x.holding_plan?.exit_deadline);
            return Number.isFinite(deadline) && now.getTime() >= deadline;
        }
        return (x.session_date && x.session_date < iaTodayIst()) ||
            new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit',
                hourCycle: 'h23' }).format(now) >= '15:10';
    });
    const overdueWarning = overdue ? '<div class="brain-detail sl-overdue" style="color:var(--warn)">Paper position overdue or exit pending — check monitoring and fresh quotes. No exit fill is assumed.</div>' : '';
    const pos = (st?.positions || []).map(x => `<div class="brain-detail sl-pos">• ${iaEsc(x.index)} ${iaEsc(x.action)} ${iaEsc(x.instrument_key)} · ${iaEsc(x.status)}${typeof singleLegPositionHoldLine === 'function' ? singleLegPositionHoldLine(x) : ''}${x.exit_reason ? ' · ' + iaEsc(x.exit_reason) : ''}${x.status === 'CLOSED' ? ' · net ' + moneyOrUnavailable((st.closed || []).find(a => a.position_id === x.position_id)?.net_pnl) : ''}${x.exit_pending_reason ? ' · pending: ' + iaEsc(x.exit_pending_reason) : ''}${x.entry_quote?.basis === 'BROKER_SNAPSHOT' ? ' · simulated fill (broker snapshot)' : ''}</div>`).join('');
    const research = (st?.hold_observations || []).slice(-2).reverse().map(row => {
        const labels = { same_30: 'Same-day +30', same_120: 'Same-day +120', same_60: 'Same-day +60', near_close: 'Near close', next_open: 'Next open', next_60: 'Next open +60' };
        const marks = Object.entries(row.marks || {}).map(([key, value]) => {
            const status = value.status === 'SCORED' && Number.isFinite(value.net_pnl)
                ? '₹' + value.net_pnl.toFixed(2) : ({ PENDING: 'pending', MISSING_QUOTE: 'quote unavailable',
                    FEE_UNAVAILABLE: 'fee unavailable' }[value.status] || 'unavailable');
            return iaEsc((labels[key] || key) + ' ' + status);
        }).join(' · ');
        const refusal = row.next_session_refusal ? ' · next session unavailable: ' + iaEsc(row.next_session_refusal) : '';
        return `<div class="brain-detail sl-hold-observation"><b>Paper exit comparison</b> · ${iaEsc(row.session_date)} · ${iaEsc(row.index)} ${iaEsc(row.strike)} ${iaEsc(row.action)}<br>${marks}${refusal}</div>`;
    }).join('');
    const stErr = st && st.status ? `<div class="brain-detail" style="color:var(--warn)">Store: ${iaEsc(st.status)}</div>` : '';
    const cap = singleLegCapital();
    const capRow = `<div class="brain-detail sl-capital">Capital: ${cap.status === 'SET' ? '₹' + Math.round(cap.capital) : '<span style="color:var(--warn)">not set — admission is rejected until set</span>'}
        <button style="font-size:11px;margin-left:4px" onclick="setSingleLegCapitalPrompt()">Set</button></div>`;
    return `<div class="brain-card sl-card" style="padding:8px 12px">
        <div style="font-size:13px;font-weight:700">Single-leg (index_single_leg_v1) · Paper only
            <button class="sl-toggle" style="font-size:11px;margin-left:6px" onclick="setSingleLegEnabled(${on ? 'false' : 'true'})">${on ? 'Turn off' : 'Turn on'}</button></div>
        ${capRow}
        ${overdueWarning}
        ${rows}
        ${pos ? `<div style="font-size:11px;margin-top:3px">Local Paper positions:</div>${pos}` : ''}${research}${stErr}
        <div class="sl-disclosure" style="font-size:10px;color:var(--text-muted)">Paper fill estimate from broker snapshot; exchange quote age unavailable. A resolved Paper calculation is still simulated execution. No real orders.</div>
    </div>`;
}
function renderIndexAlerts(ix) {
    const rows = ((typeof bd !== 'undefined' && bd?.alerts) || []).filter(a => a?.category === 'INDEX' && a.index === ix);
    return rows.map(a => `<div class="brain-detail ia-alert" style="color:var(--accent)">🔔 ${iaEsc(a.title)}</div>`).join('');
}
let DAILY_REVIEW_CACHE = null;
function iaTodayIst() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}
function loadDailyReview(run) {
    try {
        if (!window.NativeBridge || typeof window.NativeBridge.dailyReviewLatest !== 'function') {
            DAILY_REVIEW_CACHE = { status: 'BRIDGE_UNAVAILABLE' };
        } else {
            const d = iaTodayIst();
            if (run && typeof window.NativeBridge.dailyReviewRun === 'function') window.NativeBridge.dailyReviewRun(d, '[]', '');
            DAILY_REVIEW_CACHE = JSON.parse(window.NativeBridge.dailyReviewLatest(d) || '{}');
        }
    } catch (e) {
        DAILY_REVIEW_CACHE = { status: 'READ_ERROR' };
    }
    if (typeof renderAll === 'function') renderAll();
}
function exportDailyReview() {
    try {
        const raw = JSON.stringify(DAILY_REVIEW_CACHE || {}, null, 2);
        const b64 = btoa(unescape(encodeURIComponent(raw)));
        window.NativeBridge?.saveExportFile?.(`daily_review_${iaTodayIst()}.json`, 'application/json', b64);
    } catch (e) { /* export is optional */ }
}
// PM1-5: session evidence export (native, allow-listed, bounded).  Feature-detected: on an APK without the
// bridge method (<= 2.6.85 / b516) the card says an app update is needed instead of calling an absent method.
// G0: the export lives in its own "Session evidence (local)" section on the Trade tab (#session-evidence), rendered
// by renderAll independently of market hours, polling and brain freshness (it used to sit inside the live authority
// branch only).  The user picks the IST session date; a fallback to another day is shown as a failure.
let SESSION_EVIDENCE_RESULT = null;
let SESSION_EVIDENCE_DATE = null;
function sessionEvidenceSupported() {
    return !!(window.NativeBridge && typeof window.NativeBridge.exportSessionEvidence === 'function');
}
function sessionEvidenceDateValid(d) {
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
    const t = new Date(d + 'T00:00:00Z');
    return !isNaN(t) && t.toISOString().slice(0, 10) === d && d <= iaTodayIst();
}
// Recent IST weekday sessions (today first); the native side reports whether each is actually retained.
function sessionEvidenceRecentDates(n = 6) {
    const out = [];
    const t = new Date(iaTodayIst() + 'T00:00:00Z');
    for (let i = 0; out.length < n && i < 14; i++) {
        const d = new Date(t.getTime() - i * 86400000);
        if (i === 0 || (d.getUTCDay() !== 0 && d.getUTCDay() !== 6)) out.push(d.toISOString().slice(0, 10));
    }
    return out;
}
function setSessionEvidenceDate(d) {
    if (!sessionEvidenceDateValid(d)) { SESSION_EVIDENCE_RESULT = { status: 'INPUT_INVALID', session_date_requested: String(d || '') }; }
    else { SESSION_EVIDENCE_DATE = d; SESSION_EVIDENCE_RESULT = null; }
    if (typeof renderAll === 'function') renderAll();
}
function exportSessionEvidence(sessionDate) {
    const requested = sessionDate || SESSION_EVIDENCE_DATE || iaTodayIst();
    if (!sessionEvidenceSupported()) {
        SESSION_EVIDENCE_RESULT = { status: 'APP_UPDATE_NEEDED' };
    } else if (!sessionEvidenceDateValid(requested)) {
        SESSION_EVIDENCE_RESULT = { status: 'INPUT_INVALID', session_date_requested: String(requested) };
    } else {
        SESSION_EVIDENCE_RESULT = { status: 'EXPORTING', session_date_requested: requested };
        if (typeof renderAll === 'function') renderAll();
        try {
            const v = `${M0_PWA_IDENTITY.version}/b${M0_PWA_IDENTITY.build}/v${M0_PWA_IDENTITY.app_js_v}`;
            const r = JSON.parse(window.NativeBridge.exportSessionEvidence(requested, v) || '{}');
            r.session_date_requested = requested;
            // G0: never present another day's evidence as the requested session (older APKs fell back silently).
            if (r.session_date_used && r.session_date_used !== requested) {
                r.ok = false;
                if (!String(r.status || '').startsWith('SESSION_DATE_')) { r.status = 'SESSION_DATE_MISMATCH'; r.legacy_fallback_saved = !!r.fileName; }
            }
            SESSION_EVIDENCE_RESULT = r;
        } catch (e) {
            SESSION_EVIDENCE_RESULT = { status: 'EXPORT_ERROR', session_date_requested: requested };
        }
    }
    if (typeof renderAll === 'function') renderAll();
}
function renderSessionEvidenceParts(parts) {
    if (!parts || typeof parts !== 'object' || !Object.keys(parts).length) {
        return '<div class="se-parts" style="font-size:10px;color:var(--text-muted)">Part statuses: not returned by this app build — read manifest.parts in the saved file.</div>';
    }
    const key = ['authority_doc', 'learning_ledger', 'logs'];
    const names = [...key, ...Object.keys(parts).filter(k => !key.includes(k)).sort()];
    return '<div class="se-parts" style="font-size:10px">' + names.map(k => {
        const st = parts[k]?.status || 'MISSING';
        const col = st === 'PRESENT' ? 'var(--green)' : 'var(--warn)';
        return `<span class="se-part" data-part="${iaEsc(k)}" style="margin-right:6px;${key.includes(k) ? 'font-weight:700;' : ''}">${iaEsc(k)}: <span style="color:${col}">${iaEsc(st)}</span></span>`;
    }).join('') + '</div>';
}
function renderSessionEvidenceLine() {
    const r = SESSION_EVIDENCE_RESULT;
    if (!r) return sessionEvidenceSupported() ? '' : '<div class="se-result" style="font-size:10px;color:var(--text-muted)">Session evidence export: app update needed (2.6.86 · b517)</div>';
    if (r.status === 'APP_UPDATE_NEEDED') return '<div class="se-result" style="font-size:10px;color:var(--warn)">Session evidence export: app update needed (2.6.86 · b517)</div>';
    if (r.status === 'EXPORTING') return `<div class="se-result" style="font-size:10px">Exporting ${iaEsc(r.session_date_requested || '')}…</div>`;
    const dates = `requested ${iaEsc(r.session_date_requested || '—')} · actual ${iaEsc(r.session_date_used || 'none')}`;
    if (r.ok) return `<div class="se-result" style="font-size:10px">Saved ${iaEsc(r.fileName || '')} · ${iaEsc(r.bytes)} bytes · sha256 ${iaEsc(String(r.sha256 || '').slice(0, 12))} · session ${iaEsc(r.session_date_used || '')}<br>${dates}</div>${renderSessionEvidenceParts(r.parts)}`;
    if (r.status === 'SESSION_DATE_MISSING' || r.status === 'SESSION_DATE_MISMATCH') {
        return `<div class="se-result" style="font-size:10px;color:var(--warn)">Session evidence export failed: ${iaEsc(r.status)} · ${dates}<br>No evidence retained on this phone for the requested IST session; another day is never exported in its place.${r.legacy_fallback_saved ? ` This app build already saved ${iaEsc(r.fileName)} — that file is the ${iaEsc(r.session_date_used)} session, not ${iaEsc(r.session_date_requested)}.` : ''}</div>`;
    }
    return `<div class="se-result" style="font-size:10px;color:var(--warn)">Session evidence export failed: ${iaEsc(r.status || 'UNKNOWN')}${r.bytes ? ' · ' + iaEsc(r.bytes) + ' bytes' : ''}${r.session_date_requested ? ' · ' + dates : ''}</div>`;
}
// G0: stable section (Trade tab), independent of the live verdict branch, market hours and brain freshness.
function renderSessionEvidenceCard() {
    const today = iaTodayIst();
    const sel = SESSION_EVIDENCE_DATE || today;
    const chips = sessionEvidenceRecentDates().map(d => `<button class="se-chip" style="font-size:11px;margin:2px 4px 2px 0;${d === sel ? 'font-weight:700;border:1px solid var(--accent)' : ''}" onclick="setSessionEvidenceDate('${d}')">${d === today ? 'Today ' : ''}${d.slice(8)} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(d.slice(5, 7)) - 1]}</button>`).join('');
    return `<section class="section brain-card se-card" id="session-evidence-card" style="padding:8px 12px">
        <div style="font-size:13px;font-weight:700">📦 Session evidence (local)</div>
        <div style="font-size:10px;color:var(--text-muted)">Exports this phone's retained evidence for one IST session (authority records, archive, review, single-leg, filtered logs) as mr_session_evidence_YYYY-MM-DD.json via Downloads. Separate from "Export research evidence (read-only)" in the full-day collector. Read-only: no scan, lock or upload.</div>
        <div style="margin-top:4px;font-size:11px">IST session: ${chips}
            <input type="date" class="se-date" value="${iaEsc(sel)}" max="${iaEsc(today)}" onchange="setSessionEvidenceDate(this.value)" style="font-size:11px"></div>
        <div style="margin-top:4px"><button class="se-export" style="font-size:11px" onclick="exportSessionEvidence()">Export session evidence for ${iaEsc(sel)}</button></div>
        ${renderSessionEvidenceLine()}
    </section>`;
}
function renderSessionEvidence() {
    const el = typeof document !== 'undefined' && document.getElementById('session-evidence');
    if (el) el.innerHTML = renderSessionEvidenceCard();
    const sc = typeof document !== 'undefined' && document.getElementById('session-evidence-shortcut');
    if (sc) sc.innerHTML = renderSessionEvidenceShortcut();
}
// G0: the user looked on the Market tab after close; this shortcut points to the one export section.
function renderSessionEvidenceShortcut() {
    return `<div class="se-shortcut" style="font-size:11px;margin:4px 0">📦 Session evidence (local): <button style="font-size:11px" onclick="switchTab('strategies');setTimeout(()=>document.getElementById('session-evidence')?.scrollIntoView(),50)">open export on Trade tab</button></div>`;
}
// PM1-2: which manual-trade input the review used (older reports carry no provenance; said so literally).
function renderReviewInputs(latest) {
    const i = latest && latest.inputs;
    if (!i) return '<div style="font-size:10px;color:var(--text-muted)">Inputs: provenance not recorded (older build)</div>';
    // Handoff 2026-12-07: the BNF Paper plan store is a declared review input. Said literally: its read status, the rows it contributed,
    // any manual copy of the same position that was dropped (one position = one row), and whether the index-authority history was there.
    const bnf = i.bnf_plan_store_status == null ? '' : ` · BNF Paper plans ${iaEsc(i.bnf_plan_store_status)} (${iaEsc(i.bnf_plan_rows ?? 0)} rows${(i.bnf_manual_duplicates_dropped || []).length ? ', ' + i.bnf_manual_duplicates_dropped.length + ' manual duplicate(s) dropped' : ''})${i.authority_history_status && i.authority_history_status !== 'READ' ? ' · authority history ' + iaEsc(i.authority_history_status) : ''}`;
    return `<div style="font-size:10px;color:var(--text-muted)">Inputs: manual trades ${iaEsc(i.manual_status)} (${iaEsc(i.manual_trade_rows)} rows, ${iaEsc(i.trades_source)}) · local single-leg outcomes ${iaEsc(i.single_leg_outcome_rows)} rows${bnf}</div>`;
}
// R8 (Codex R7 s3): per index, per policy/version segment; actual Paper and hypothetical kept apart; unknown
// stays unknown; long premium and short margin denominators shown separately; never a combined NF/BNF score.
function reviewNet(g) {
    if (g.net_status === 'NO_OBSERVATIONS') return '0 observations';
    if (g.net_pnl_after_costs == null) return `net unknown (${g.net_unknown ?? 0} unknown${g.unresolved ? ', ' + g.unresolved + ' unresolved' : ''})`;
    return `net after costs ₹${g.net_pnl_after_costs}${g.unresolved ? ' (+' + g.unresolved + ' unresolved, excluded)' : ''}`;
}
function renderReviewGroups(segs) {
    if (!segs) return '';
    return Object.values(segs).map(seg => {
        const rows = Object.entries(seg.groups || {}).map(([k, g]) => {
            const acts = g.by_action ? ' [' + Object.entries(g.by_action).map(([a, x]) => `${a}: ${x.entries} · ${reviewNet(x)}`).join('; ') + ']' : '';
            const den = Object.entries(g.denominators || {}).map(([b, d]) => `${b} ${d.capital_known}/${d.n}`).join(', ');
            const ex = Object.entries(g.exit_reasons || {}).map(([r, n]) => r + '×' + n).join(', ');
            return `<div class="rv-group" data-group="${iaEsc(k)}">${iaEsc(k)}: entries ${g.entries} · exits ${g.exits} · resolved ${g.resolved} · unresolved ${g.unresolved}
                · fees ${g.fees_total == null ? 'unknown' : '₹' + g.fees_total} · ${iaEsc(reviewNet(g))}${ex ? ' · exits: ' + iaEsc(ex) : ''}${den ? ' · basis: ' + iaEsc(den) : ''}${iaEsc(acts)}${g.provenance ? ' · provenance: ' + iaEsc(Object.entries(g.provenance).map(([p, n]) => p + '×' + n).join(', ')) : ''}</div>`;
        }).join('');
        return `<div class="rv-seg" style="font-size:11px;margin-top:2px"><i>${iaEsc(seg.source === 'HYPOTHETICAL' ? 'Hypothetical' : 'Actual Paper')} · ${iaEsc(seg.policy_version)}</i>${rows}</div>`;
    }).join('');
}
function renderDailyReviewCard() {
    const r = DAILY_REVIEW_CACHE;
    const latest = r?.latest;
    let body = '<div class="brain-detail">Not loaded.</div>';
    if (r && !latest) body = `<div class="brain-detail">Status: ${iaEsc(r.status || 'NO_REPORT')}</div>`;
    if (latest) {
        body = ['NF', 'BNF'].map(ix => {
            const b = latest.by_index?.[ix] || {};
            const c = b.coverage || {};
            const lc = b.label_counts || {};
            return `<div class="brain-detail"><b>${ix}</b> · decisions ${c.recorded ?? 0} · mature ${c.mature ?? 0}
                (match ${lc.MATCH || 0}, mismatch ${lc.MISMATCH || 0}, tie ${lc.TIE || 0}) · abstain ${c.abstained ?? 0}
                · unavailable ${c.unavailable ?? 0} · unresolved ${c.unresolved ?? 0} · n/a ${c.target_not_applicable ?? 0}
                ${Object.keys(b.data_issues || {}).length ? '<br>Data issues: ' + iaEsc(Object.entries(b.data_issues).map(([k, v]) => k + '×' + v).join(', ')) : ''}
                ${b.paper_trades_supplied === false ? '<br>Paper outcomes: not supplied' : ''}
                ${renderReviewGroups(b.paper_outcome_groups)}</div>`;
        }).join('') + `<div style="font-size:10px;color:var(--text-muted)">Report ${iaEsc(latest.report_status)} · rev ${iaEsc(latest.revision)} · ${iaEsc(latest.label_target_version)} · not model training</div>` + renderReviewInputs(latest);
    }
    return `<details class="brain-card" style="padding:8px 12px"><summary style="font-size:12px;font-weight:700;cursor:pointer">📋 Daily review (local)</summary>
        ${body}
        <div style="margin-top:4px"><button style="font-size:11px" onclick="loadDailyReview(false)">Load</button>
        <button style="font-size:11px" onclick="loadDailyReview(true)">Build now</button>
        <button style="font-size:11px" onclick="exportDailyReview()">Export</button></div>
        <div style="font-size:10px;color:var(--text-muted)">Session evidence export: see "Session evidence (local)" on the Trade tab.</div>
    </details>`;
}

// B3 item 2: Brain monitors Paper positions from the first poll while the
// entry warmup (3 polls) runs. History-based factors are unavailable then;
// say so rather than implying a full analysis. Real positions: unchanged.
function firstPollWarmupNote(data, trade) {
    if (!data || data.monitoring_mode !== 'FIRST_POLL_WARMUP') return '';
    if (trade && trade.paper === false) return '';
    return '<div style="font-size:10px;color:var(--warn);margin-top:2px">Warm-up monitoring · history-based factors (regime, momentum, VIX trend) unavailable until 3 polls</div>';
}

function renderBrainForTrade(tradeId) {
    const trade = findOpenTradeById(tradeId);
    const data = bd?.positions?.[tradeId];
    if (!data) {
        if (!trade) return '';
        const trackedKind = trade.paper ? 'Paper' : 'Real';
        const heldFor = trade.entry_date ? (() => {
            const mins = Math.floor((Date.now() - new Date(trade.entry_date).getTime()) / 60000);
            if (mins < 60) return `${mins}m`;
            if (mins < 1440) return `${Math.floor(mins / 60)}h ${mins % 60}m`;
            return `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`;
        })() : '--';
        return `<div class="brain-section" style="margin:6px 0 2px;border-left:3px solid var(--border)">
            <div style="font-size:12px;font-weight:700;color:var(--text-muted);padding:4px 0">🧠 ${trackedKind} position queued for brain poll</div>
            <div style="font-size:11px;color:var(--text-secondary)">
                ${trade.strategy_type ? `${friendlyType(trade.strategy_type)} · ` : ''}${trade.index_key || '--'} · Held ${heldFor}
            </div>
            <div style="font-size:11px;color:var(--text-muted);margin-top:2px">
                The latest brain result has not processed this position yet. It should attach on the next market poll; alerts appear only after brain tracking starts and state changes.
            </div>
        </div>`;
    }
    const freshness = brainFreshnessStatus();
    if (!freshness.fresh) {
        return `<div class="brain-section" style="margin:6px 0 2px;border-left:3px solid var(--danger)">
            <div style="font-size:12px;font-weight:700;color:var(--danger);padding:4px 0">🧠 STALE · NO CURRENT BRAIN VERDICT</div>
            <div style="font-size:11px;color:var(--text-secondary)">${freshness.reason}. The saved verdict is not used for current BOOK/EXIT guidance.</div>
        </div>`;
    }
    const v = data.verdict;
    const insights = data.insights || [];
    if (!v && !insights.length) return '';
    const vColor = v?.action === 'EXIT' ? 'var(--danger)' : v?.action === 'BOOK' ? 'var(--green)' : 'var(--text-muted)';
    const verdictLine = v ? `<div style="font-size:12px;font-weight:700;color:${vColor};padding:4px 0">🧠 ${v.action} ${v.urgency ? '· ' + v.urgency : ''}</div><div style="font-size:11px;color:var(--text-secondary)">${v.reason || ''}</div>` : '';
    const detailsHtml = insights.length ? `<details style="margin-top:2px"><summary style="font-size:10px;color:var(--text-muted);cursor:pointer">▸ ${insights.length} factors</summary>${insights.map(renderBrainCard).join('')}</details>` : '';
    return `<div class="brain-section" style="margin:6px 0 2px">${verdictLine}${firstPollWarmupNote(data, trade)}${detailsHtml}</div>`;
}

function renderBrainForCandidate(candId) {
    const insights = bd?.candidates?.[candId];
    if (!insights || !insights.length) return '';
    return `<div class="brain-section" style="margin:4px 0 2px">${insights.map(renderBrainCard).join('')}</div>`;
}

function detailsStateKey(detail) {
    const container = detail.closest('.tab-content')?.id || 'root';
    const directSummary = Array.from(detail.children).find(el => el.tagName === 'SUMMARY');
    const summaryText = (directSummary?.textContent || '')
        .replace(/\b\d+s ago\b/g, '')
        .replace(/\bPoll #\d+\b/g, 'Poll #')
        .replace(/\b\d{1,2}:\d{2}\s*(am|pm)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    const classes = (detail.className || '').replace(/\s+/g, '.');
    return `${container}|${classes}|${summaryText}`;
}

function detailsIndexKey(detail) {
    const container = detail.closest('.tab-content') || document.body;
    const containerId = container.id || 'root';
    const details = Array.from(container.querySelectorAll('details'));
    return `${containerId}|idx:${details.indexOf(detail)}`;
}

function captureOpenDetailsState() {
    const state = new Set();
    document.querySelectorAll('.tab-content details[open]').forEach(detail => {
        state.add(detailsStateKey(detail));
        state.add(detailsIndexKey(detail));
    });
    return state;
}

function restoreOpenDetailsState(state) {
    if (!state || state.size === 0) return;
    document.querySelectorAll('.tab-content details').forEach(detail => {
        if (state.has(detailsStateKey(detail)) || state.has(detailsIndexKey(detail))) detail.open = true;
    });
}

function updateLockScanUi(snapshot = null) {
    const btnLock = document.getElementById('btn-lock');
    const statusEl = document.getElementById('status');
    if (!btnLock && !statusEl) return;

    const snap = renderSnapshot(snapshot);
    // The acknowledged morning record, not a baseline or a restored draft,
    // determines whether Lock & Scan can be offered after a restart/update.
    if (!hasLockedMorningForToday(snap)) return;

    const serviceStatus = snap?.serviceStatus || readNativeJson('getServiceStatus', {});
    const pollCount = Number.isFinite(serviceStatus.polls)
        ? serviceStatus.polls
        : (STATE.pollCount || (Array.isArray(snap?.pollHistory) ? snap.pollHistory.length : 0) || 0);
    const isRunning = !!serviceStatus.running || !!STATE.isWatching;

    document.querySelectorAll('.morning-input').forEach(el => el.disabled = true);
    if (btnLock) {
        btnLock.disabled = true;
        btnLock.textContent = isRunning ? 'Watching...' : 'Locked';
    }
    if (statusEl && !statusEl.textContent.startsWith('Lock failed')) {
        statusEl.textContent = isRunning
            ? `✅ Watching market${pollCount ? ` · Poll #${pollCount}` : ''}`
            : '✅ Morning data locked. Use Trade → Rescan to refresh analysis.';
    }
    collapseMorning();
}

function renderAll(snapshot = null) {
    const openDetailsState = captureOpenDetailsState();
    const snap = snapshot || pullRenderSnapshot();
    CURRENT_RENDER_SNAPSHOT = snap;
    try {
        if (Array.isArray(snap.pollHistory)) {
            STATE.pollHistory = snap.pollHistory;
            STATE.pollCount = Math.max(Number(snap.serviceStatus?.polls || 0), snap.pollHistory.length, STATE.pollCount || 0);
        }
        if (snap.latestPoll && Object.keys(snap.latestPoll).length) STATE.live = snap.latestPoll;
        refreshBrainData(snap);  // F.2: keep bd fresh for all render functions
        try { renderEvExperiment(); applyRuleBFills(); } catch (e) { console.warn('[EV12] render failed:', e?.message || e); }
        try { renderBnfPaperCard(); } catch (e) { console.warn('[BNF-PAPER] card render failed:', e?.message || e); }
        try { renderEvControl(); } catch (e) { console.warn('[EV12] control render failed:', e?.message || e); }
        try { renderResearchCollector(); } catch (e) { console.warn('[M0] research render failed:', e?.message || e); }
        try { renderC1Pilot(); } catch (e) { console.warn('[C1] pilot render failed:', e?.message || e); }
        try { renderCloseOpenCapture(); } catch (e) { console.warn('[CO] close-open render failed:', e?.message || e); }
        try { renderSessionEvidence(); } catch (e) { console.warn('[G0] session evidence render failed:', e?.message || e); }
        // 20 Nov: restore saved single-leg requests before any card renders, whatever the market/brain state
        try { if (typeof resumeSingleLegPending === 'function') resumeSingleLegPending('renderAll'); } catch (e) { console.warn('[SL] resume failed:', e?.message || e); }
        renderTicker(snap);
        renderMarket(snap);
        renderOI(snap);
        renderWatchlist(snap);
        try { if (typeof slTraceObserveTrade === 'function') slTraceObserveTrade('render'); } catch (e) { /* trace optional */ }
        renderPosition(snap);
        if (STATE.activeTab === 'ml' || typeof NativeBridge === 'undefined' ||
            typeof NativeBridge.getMLDisplaySnapshot !== 'function') renderML(snap);
        renderDebug(snap);
        renderFooter(snap);
        updateLockScanUi(snap);
        restoreOpenDetailsState(openDetailsState);
        updateStickyLayout();
    } finally {
        CURRENT_RENDER_SNAPSHOT = null;
    }
}

function updateStickyLayout() {
    if (updateStickyLayout._pending) return;
    updateStickyLayout._pending = true;
    requestAnimationFrame(() => {
        updateStickyLayout._pending = false;
        const root = document.documentElement;
        const header = document.querySelector('.app-header');
        const ticker = document.getElementById('live-ticker');
        const headerHeight = header ? Math.ceil(header.getBoundingClientRect().height) : 0;
        const tickerVisible = ticker && getComputedStyle(ticker).display !== 'none';
        const tickerHeight = tickerVisible ? Math.ceil(ticker.getBoundingClientRect().height) : 0;
        const nextHeader = `${headerHeight}px`;
        const nextTicker = `${tickerHeight}px`;
        if (root.style.getPropertyValue('--app-header-h') !== nextHeader) {
            root.style.setProperty('--app-header-h', nextHeader);
        }
        if (root.style.getPropertyValue('--live-ticker-h') !== nextTicker) {
            root.style.setProperty('--live-ticker-h', nextTicker);
        }
    });
}

function renderTicker(snapshot = null) {
    const ticker = document.getElementById('live-ticker');
    if (!ticker) return;

    const snap = renderSnapshot(snapshot);
    const l = latestPollData(snap);
    if (!l) {
        ticker.style.display = 'none';
        updateStickyLayout();
        return;
    }

    ticker.style.display = 'flex';

    // Spots
    const bnfEl = document.getElementById('tk-bnf');
    const nfEl = document.getElementById('tk-nf');
    const vixEl = document.getElementById('tk-vix');
    if (bnfEl && l.bnfSpot) bnfEl.textContent = `BNF ${l.bnfSpot.toFixed(0)}`;
    if (nfEl && l.nfSpot) nfEl.textContent = `NF ${l.nfSpot.toFixed(0)}`;
    if (vixEl && l.vix) {
        vixEl.textContent = `VIX ${l.vix.toFixed(1)}`;
        vixEl.className = 'ticker-item ' + (l.vix > 22 ? 'down' : l.vix < 18 ? 'up' : '');
    }

    // Capital & margin
    const capEl = document.getElementById('tk-capital');
    const marginEl = document.getElementById('tk-margin');
    const pnlEl = document.getElementById('tk-pnl');

    const openTrades = Array.isArray(snap?.openTrades) ? snap.openTrades : readNativeJson('getOpenTrades', []);
    let marginUsed = 0;
    for (const t of openTrades) {
        if (!t.paper) marginUsed += estimateTradeMargin(t); // b92: real broker margin
    }
    const available = C.CAPITAL - marginUsed;

    if (capEl) capEl.textContent = `₹${(C.CAPITAL / 1000).toFixed(1)}K`;
    if (marginEl) marginEl.textContent = marginUsed > 0 ? `Blocked: ₹${(marginUsed / 1000).toFixed(1)}K · Free: ₹${(available / 1000).toFixed(1)}K` : `Free: ₹${(C.CAPITAL / 1000).toFixed(1)}K`;

    if (pnlEl && openTrades.length > 0) {
        const realTrades = openTrades.filter(t => !t.paper);
        const paperTrades = openTrades.filter(t => t.paper);
        let pnlText = '';
        if (realTrades.length > 0) {
            const real = pnlSummary(realTrades);
            const realPnl = real.total;
            pnlText += `📌${realPnl >= 0 ? '+' : ''}₹${realPnl}`;
            pnlEl.className = realPnl >= 0 ? 'ticker-pnl-pos' : 'ticker-pnl-neg';
            if (real.unvalued) pnlText += ` (${real.unvalued} unvalued)`;
        }
        if (paperTrades.length > 0) {
            const paper = pnlSummary(paperTrades);
            const paperPnl = paper.total;
            pnlText += `${pnlText ? ' ' : ''}📋${paperPnl >= 0 ? '+' : ''}₹${paperPnl}`;
            if (realTrades.length === 0) pnlEl.className = paperPnl >= 0 ? 'ticker-pnl-pos' : 'ticker-pnl-neg';
            if (paper.unvalued) pnlText += ` (${paper.unvalued} unvalued)`;
        }
        pnlEl.textContent = pnlText;
    } else if (pnlEl) {
        pnlEl.textContent = '';
    }
    updateStickyLayout();
}

// ── b105: ML manual retrain + calibration helpers ────────────────────────

async function triggerMLRetrain() {
    if (!window.NativeBridge?.triggerMLRetrain) {
        alert('Native bridge not available. Use APK version.');
        return;
    }
    alert(
        'Manual retrain disabled.\n\n' +
        'ML model retrains automatically when 500 labeled recommendations\n' +
        'accumulate through the monthly evaluation cadence.\n\n' +
        'Check the ML status panel for current progress.'
    );
}

async function triggerDayEvaluation() {
    const bridge = window.NativeBridge || window.AndroidBridge;
    if (!bridge?.triggerDayEvaluation) {
        alert('Native bridge not available. Use APK version.');
        return;
    }
    try {
        const response = safeParseNB(bridge.triggerDayEvaluation(), {});
        setTimeout(() => {
            getMLModelStatusCached(true);
            getMLEvaluationOutcomesCached(true);
            getMLEvaluationLaneSummaryCached(true);
            getMLTeacherResearchReportCached(true);
            getMLBrainSnapshotsCached(true);
            renderAll();
        }, 3000);
        alert(response.message || `Day evaluation started${response?.target_date ? ` for ${response.target_date}` : ''}. Refresh ML status in a few seconds.`);
    } catch (e) {
        alert('Day evaluation trigger failed: ' + e.message);
    }
}

async function triggerDayEvaluationForce() {
    const bridge = window.NativeBridge || window.AndroidBridge;
    if (!bridge?.triggerDayEvaluationForce) {
        alert('Force evaluation is not available in this APK yet.');
        return;
    }
    const proceed = confirm(
        'Force evaluation on an incomplete session?\n\n' +
        'Use this only for advisory analysis. The result will be excluded from promotion gates and should not be treated as baseline-quality evidence.'
    );
    if (!proceed) return;
    try {
        const response = safeParseNB(bridge.triggerDayEvaluationForce(), {});
        setTimeout(() => {
            getMLModelStatusCached(true);
            getMLEvaluationOutcomesCached(true);
            getMLEvaluationLaneSummaryCached(true);
            getMLTeacherResearchReportCached(true);
            getMLBrainSnapshotsCached(true);
            renderAll();
        }, 3000);
        alert(response.message || `Forced day evaluation started${response?.target_date ? ` for ${response.target_date}` : ''}. Refresh ML status in a few seconds.`);
    } catch (e) {
        alert('Forced day evaluation trigger failed: ' + e.message);
    }
}

function triggerRefreshMLStatus() {
    try {
        getMLModelStatusCached(true);
        getMLEvaluationOutcomesCached(true);
        getMLEvaluationLaneSummaryCached(true);
        getMLTeacherResearchReportCached(true);
        getMLBrainSnapshotsCached(true);
        STATE.mlStatusRefreshAt = Date.now();
        renderAll();
        const service = safeParseNB(typeof NativeBridge !== 'undefined' ? NativeBridge.getServiceStatus?.() : null, {});
        const done = service.evaluationDoneToday === true;
        const outcomes = Number.isFinite(service.lastEvaluationOutcomeCount) ? service.lastEvaluationOutcomeCount : null;
        const produced = Number.isFinite(service.lastEvaluationProducedCount) ? service.lastEvaluationProducedCount : null;
        if (done) {
            const detail = String(service.evaluationPhase || '').toUpperCase() === 'RESEARCH_ONLY'
                ? `ML status refreshed. ${outcomes || 0} research outcomes persisted; no trade decisions were labelable and no training labels were saved.`
                : outcomes === 0
                ? "ML status refreshed. Evaluation is done, but no outcomes were persisted to Supabase."
                : `ML status refreshed. Evaluation is done with ${outcomes} outcomes persisted to Supabase${produced != null ? ` (${produced} produced)` : ''}.`;
            alert(detail);
        } else if (service.evaluationRunning === true) {
            alert('ML status refreshed. Evaluation is still running.');
        } else {
            alert('ML status refreshed.');
        }
    } catch (e) {
        alert('Could not refresh ML status: ' + e.message);
    }
}

function setExecutionSandboxFromUI(enabled) {
    try {
        const bridge = window.NativeBridge || window.AndroidBridge;
        if (!bridge?.setExecutionSandboxEnabled) {
            alert('Native bridge not available.');
            return;
        }
        const ok = bridge.setExecutionSandboxEnabled(!!enabled);
        if (!ok) {
            alert('Could not update sandbox mode.');
            return;
        }
        renderAll();
    } catch (e) {
        alert('Could not update sandbox mode: ' + e.message);
    }
}

function saveOrderProxyUrlFromUI() {
    try {
        const bridge = window.NativeBridge || window.AndroidBridge;
        if (!bridge?.setOrderProxyUrl) {
            alert('Native bridge not available.');
            return;
        }
        const input = document.getElementById('execution-proxy-url');
        const value = (input?.value || '').trim();
        const ok = bridge.setOrderProxyUrl(value);
        if (!ok) {
            alert('Could not save proxy URL.');
            return;
        }
        renderAll();
    } catch (e) {
        alert('Could not save proxy URL: ' + e.message);
    }
}

function setNotificationTransportModeFromUI(mode) {
    try {
        const bridge = window.NativeBridge || window.AndroidBridge;
        if (!bridge?.setNotificationTransportMode) {
            alert('Native bridge not available.');
            return;
        }
        const ok = bridge.setNotificationTransportMode(String(mode || 'live'));
        if (!ok) {
            alert('Could not update notification routing mode.');
            return;
        }
        renderAll();
    } catch (e) {
        alert('Could not update notification routing mode: ' + e.message);
    }
}

function setStage2AGuardModeFromUI(mode) {
    try {
        const bridge = window.NativeBridge || window.AndroidBridge;
        if (!bridge?.setStage2AGuardMode) {
            alert('Native bridge not available.');
            return;
        }
        const ok = bridge.setStage2AGuardMode(String(mode || 'paper'));
        if (!ok) {
            alert('Could not update Stage 2A mode.');
            return;
        }
        renderAll();
    } catch (e) {
        alert('Could not update Stage 2A mode: ' + e.message);
    }
}

async function checkMLDecisions() {
    try {
        const { data, error } = await DB.supabase
            .from('ml_decisions')
            .select('ml_action, canonical_won, outcome_h2, won, p_final');
        if (error || !data?.length) {
            alert('No closed ML decisions yet. Take and close some trades first.');
            return;
        }
        const byAction = {};
        for (const r of data) {
            const won = resolveDecisionWon(r);
            if (!(won === 0 || won === 1)) continue;
            const a = r.ml_action || 'UNKNOWN';
            if (!byAction[a]) byAction[a] = { n: 0, wins: 0 };
            byAction[a].n++;
            if (won === 1) byAction[a].wins++;
        }
        let msg = `ML Calibration Report (${data.length} closed trades)\n\n`;
        for (const [action, s] of Object.entries(byAction)) {
            msg += `${action}: ${s.wins}/${s.n} won (${(s.wins/s.n*100).toFixed(0)}%)\n`;
        }
        msg += `\nTarget: TAKE ≥ 70%, SKIP ≤ 40%`;
        alert(msg);
    } catch(e) {
        alert('Could not fetch calibration data: ' + e.message);
    }
}

function renderDebug(snapshot = null) {
    const el = document.getElementById('debug-log');
    if (!el) return;
    const snap = renderSnapshot(snapshot);
    const crashReport = snap?.crashReport || readNativeJson('getLastCrashReport', {});
    const crashCard = crashReport && (crashReport.message || crashReport.stack || crashReport.tag) ? `
        <div style="background:var(--surface);border-radius:8px;padding:8px 10px;margin-bottom:8px;border-left:3px solid var(--warn)">
            <div style="font-size:11px;font-weight:600;color:var(--warn);margin-bottom:6px">
                ⚠️ Last Crash Report
            </div>
            <div style="font-size:10px;color:var(--text-primary);line-height:1.45">
                ${crashReport.captured_at_ms ? `Captured: <b>${new Date(Number(crashReport.captured_at_ms)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}</b><br>` : ''}
                ${crashReport.tag ? `Tag: <b>${crashReport.tag}</b><br>` : ''}
                ${crashReport.message ? `Message: <b>${String(crashReport.message).replace(/</g, '&lt;')}</b><br>` : ''}
                ${crashReport.evaluation_context ? `Eval: <b>${crashReport.evaluation_context.phase || '--'}</b> · ${Number(crashReport.evaluation_context.completed_snapshots || 0)}/${Number(crashReport.evaluation_context.total_snapshots || 0)} · produced <b>${Number(crashReport.evaluation_context.produced_count || 0)}</b> · persisted <b>${Number(crashReport.evaluation_context.persisted_count || 0)}</b><br>` : ''}
                ${crashReport.extra?.type ? `Kind: <b>${crashReport.extra.type}</b><br>` : ''}
                ${crashReport.stack ? `<details style="margin-top:6px"><summary>Stack</summary><pre style="white-space:pre-wrap;font-size:10px;max-height:180px;overflow:auto">${String(crashReport.stack).replace(/</g, '&lt;')}</pre></details>` : ''}
            </div>
        </div>` : '';

    // ── b105: ML status + manual retrain button ─────────────────────────
    const mlStatus = getMLModelStatusCached();
    const mlReady = mlStatus.ok === true;
    const mlSection = `
        <div style="background:var(--surface);border-radius:8px;padding:8px 10px;margin-bottom:8px;border-left:3px solid ${mlReady ? 'var(--green)' : 'var(--text-muted)'}">
            <div style="font-size:11px;font-weight:600;color:var(--text-primary);margin-bottom:6px">
                🧠 ML Engine — ${mlReady ? '<span style="color:var(--green)">Model loaded</span>' : '<span style="color:var(--text-muted)">Model not loaded</span>'}
            </div>
            ${mlReady ? `<div style="font-size:10px;color:var(--text-muted);margin-bottom:6px">
                        v${mlStatus.version || 'unknown'} · n=${mlStatus.nTrain || 0} · TAKE≥${mlStatus.thrTake || 0} · base WR=${(Number(mlStatus.baseWr || 0) * 100).toFixed(1)}%
                    </div>` : '<div style="font-size:10px;color:var(--text-muted);margin-bottom:6px">Install APK and open fresh to load model</div>'}
            <div style="display:flex;gap:8px;flex-wrap:wrap">
                ${mlReady ? `<button onclick="triggerMLRetrain()" style="background:var(--accent);color:#fff;border:none;border-radius:6px;padding:6px 12px;font-size:11px;font-weight:600;cursor:pointer">📊 ML Status</button>` : ''}
                ${mlReady ? `<button onclick="checkMLDecisions()" style="background:transparent;color:var(--accent);border:1.5px solid var(--accent);border-radius:6px;padding:6px 12px;font-size:11px;font-weight:600;cursor:pointer">📊 Calibration</button>` : ''}
            </div>
        </div>`;
    const debugEntries = window._API_DEBUG || [];
    if (debugEntries.length === 0) {
        el.innerHTML = crashCard + mlSection + '<div class="empty-state">Debug data appears after scan</div>';
        return;
    }

    // Also add app-level state debug
    const stateInfo = [];
    const baseline = snap?.baseline || readNativeJson('getBaseline', {});
    if (baseline && Object.keys(baseline).length) {
        stateInfo.push({
            time: '', label: 'APP_STATE',
            baseline: 'SET',
            candidates: (bd.generated_candidates || []).length,
            watchlist: (bd.watchlist || []).length,
            openTrades: (Array.isArray(snap?.openTrades) ? snap.openTrades : readNativeJson('getOpenTrades', [])).length,
            premiumHistoryDays: premiumHistoryDaysLabel(snap?.premiumHistoryState !== undefined ? snap.premiumHistoryState : readNativeJson('getPremiumHistoryState', null)),
            ivPercentile: baseline.ivPercentile,
            isWatching: !!(snap?.serviceStatus || readNativeJson('getServiceStatus', {})).running,
            pollCount: STATE.pollCount
        });
    }
    // Brain debug
    const bdi = bd || {};
    const bdiTotal = (bdi.market || []).length + (bdi.timing || []).length + (bdi.risk || []).length
        + Object.values(bdi.positions || {}).reduce((s, p) => s + (p?.insights?.length || 0), 0)
        + Object.values(bdi.candidates || {}).reduce((s, a) => s + a.length, 0);
    const v = bdi.verdict;
    stateInfo.push({
        time: '', label: 'BRAIN',
        ready: STATE.brainReady,
        verdict: v ? `${v.action} ${v.strategy || ''} ${v.confidence}% ${v.urgency || ''}` : 'none',
        insights: `${bdiTotal} (mkt:${(bdi.market||[]).length} pos:${Object.keys(bdi.positions||{}).length} cand:${Object.keys(bdi.candidates||{}).length} time:${(bdi.timing||[]).length} risk:${(bdi.risk||[]).length})`,
        lastRun: STATE.brainLastRun > 0 ? new Date(STATE.brainLastRun).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) : 'never',
        error: STATE.brainError || 'none',
        source: 'native'
    });

    const allEntries = [...stateInfo, ...debugEntries].reverse(); // newest first

    el.innerHTML = crashCard + mlSection + allEntries.map(entry => {
        const isError = entry.label === 'ERROR';
        const label = entry.label || '';
        const time = entry.time || '';

        // Format the rest of the entry (excluding label and time)
        const data = { ...entry };
        delete data.label;
        delete data.time;
        const dataStr = Object.entries(data)
            .map(([k, v]) => {
                const val = typeof v === 'object' ? JSON.stringify(v) : v;
                return `<span style="color:var(--text-muted)">${k}:</span> ${val}`;
            })
            .join(' · ');

        return `<div class="debug-entry ${isError ? 'error' : ''}">
            <span class="debug-time">${time}</span>
            <span class="debug-label"> ${label}</span><br>
            ${dataStr}
        </div>`;
    }).join('');
}

// ═══ INTRADAY CHART — SVG spot + VIX from poll history (b68) ═══
function renderIntradayChart(index = 'BNF', snapshot = null) {
    index = 'BNF';
    const snap = renderSnapshot(snapshot);
    const polls = Array.isArray(snap?.pollHistory) ? snap.pollHistory : (STATE.pollHistory || []);
    if (!polls || polls.length < 2) return '<div style="text-align:center;font-size:11px;color:var(--text-muted);padding:8px">Chart appears after 2+ polls</div>';

    const spotKey = index === 'NF' ? 'nf' : 'bnf';
    const spotAlias = index === 'NF' ? 'nfSpot' : 'bnfSpot';
    const getSpot = (p) => {
        const n = Number(p?.[spotKey] ?? p?.[spotAlias] ?? 0);
        return Number.isFinite(n) ? n : 0;
    };
    const getVix = (p) => {
        const n = Number(p?.vix ?? 0);
        return Number.isFinite(n) ? n : 0;
    };
    // Use only polls where BOTH spot and vix are valid (consistent indices)
    const validPolls = polls.filter(p => getSpot(p) > 0 && getVix(p) > 0);
    if (validPolls.length < 2) return '';

    const spots = validPolls.map(getSpot);
    const vixVals = validPolls.map(getVix);
    const times = validPolls.map(p => p.t || p.pollTime || p.time || '');

    // Chart dimensions — mobile-first
    const W = 340, H = 110, PAD_L = 42, PAD_R = 8, PAD_T = 12, PAD_B = 20;
    const plotW = W - PAD_L - PAD_R;
    const plotH = H - PAD_T - PAD_B;

    // Spot scale
    const spotMin = Math.min(...spots);
    const spotMax = Math.max(...spots);
    const spotRange = Math.max(spotMax - spotMin, 10);  // min 10 pts range
    const spotPad = spotRange * 0.1;
    const yMin = spotMin - spotPad;
    const yMax = spotMax + spotPad;

    // Map spot to Y coordinate
    const yScale = (v) => PAD_T + plotH - ((v - yMin) / (yMax - yMin)) * plotH;
    const xScale = (i) => PAD_L + (i / (spots.length - 1)) * plotW;

    // Spot line path
    let spotPath = spots.map((v, i) => `${i === 0 ? 'M' : 'L'}${xScale(i).toFixed(1)},${yScale(v).toFixed(1)}`).join(' ');
    const spotColor = spots[spots.length - 1] >= spots[0] ? 'var(--green)' : 'var(--danger)';

    // Spot fill (gradient area under line)
    const fillPath = spotPath + ` L${xScale(spots.length - 1).toFixed(1)},${(PAD_T + plotH).toFixed(1)} L${xScale(0).toFixed(1)},${(PAD_T + plotH).toFixed(1)} Z`;

    // VIX line (scaled to its own range, drawn as secondary)
    let vixPath = '';
    if (vixVals.length >= 2) {
        const vMin = Math.min(...vixVals) - 0.5;
        const vMax = Math.max(...vixVals) + 0.5;
        const vRange = Math.max(vMax - vMin, 0.5);
        vixPath = vixVals.map((v, i) => {
            const vy = PAD_T + plotH - ((v - vMin) / vRange) * plotH;
            return `${i === 0 ? 'M' : 'L'}${xScale(i).toFixed(1)},${vy.toFixed(1)}`;
        }).join(' ');
    }

    // Sell strike reference lines (from open trades)
    let strikeLines = '';
    const openTrades = Array.isArray(snap?.openTrades) ? snap.openTrades : readNativeJson('getOpenTrades', []);
    for (const t of openTrades) {
        if (t.index_key !== index) continue;
        const strike = t.sell_strike;
        if (strike >= yMin && strike <= yMax) {
            const sy = yScale(strike);
            strikeLines += `<line x1="${PAD_L}" y1="${sy.toFixed(1)}" x2="${W - PAD_R}" y2="${sy.toFixed(1)}" stroke="var(--danger)" stroke-width="0.8" stroke-dasharray="4,3" opacity="0.7"/>`;
            strikeLines += `<text x="${W - PAD_R - 2}" y="${(sy - 3).toFixed(1)}" fill="var(--danger)" font-size="8" text-anchor="end">${strike}</text>`;
        }
    }

    // The active policy is the sole direction/regime label, including on charts.
    let rangeIndicator = '';
    const chartBrain = snap?.brainResult || bd;
    if (isIndexAuthorityActive(chartBrain)) {
        const dec = chartBrain.by_index?.[index];
        const fresh = brainFreshnessStatus(chartBrain).fresh;
        const direction = fresh ? dec?.direction?.value || 'UNAVAILABLE' : 'UNAVAILABLE';
        const regime = fresh ? dec?.regime?.value : null;
        const label = direction + (regime ? ' · ' + regime : '');
        const color = direction === 'BEAR' ? 'var(--danger)' : direction === 'BULL' ? 'var(--green)' : 'var(--text-muted)';
        rangeIndicator = `<text x="${W - PAD_R}" y="${PAD_T + 10}" text-anchor="end" fill="${color}" font-size="7">${iaEsc(label)}</text>`;
    } else if (spots.length >= 3) {
        const last3 = spots.slice(-3);
        const range3 = Math.max(...last3) - Math.min(...last3);
        const spot = spots[spots.length - 1];
        const dailySigma = spot * (((latestPollData(snap))?.vix || 20) / 100) / 15.8745  /* √252 */;
        const rangeSigma = range3 / dailySigma;
        if (rangeSigma < 0.3) {
            rangeIndicator = `<rect x="${xScale(spots.length - 3).toFixed(1)}" y="${PAD_T}" width="${(xScale(spots.length - 1) - xScale(spots.length - 3)).toFixed(1)}" height="${plotH}" fill="var(--green)" opacity="0.06" rx="3"/>`;
            rangeIndicator += `<text x="${xScale(spots.length - 2).toFixed(1)}" y="${PAD_T + 10}" fill="var(--green)" font-size="7" text-anchor="middle" opacity="0.7">RANGE</text>`;
        }
    }

    // Y-axis labels (3 levels)
    const yMid = (spotMin + spotMax) / 2;
    const yLabels = [
        { v: spotMax, y: yScale(spotMax) },
        { v: yMid, y: yScale(yMid) },
        { v: spotMin, y: yScale(spotMin) }
    ];
    const yLabelsSvg = yLabels.map(l =>
        `<text x="${PAD_L - 4}" y="${(l.y + 3).toFixed(1)}" fill="var(--text-muted)" font-size="8" text-anchor="end">${l.v.toFixed(0)}</text>` +
        `<line x1="${PAD_L}" y1="${l.y.toFixed(1)}" x2="${W - PAD_R}" y2="${l.y.toFixed(1)}" stroke="var(--border)" stroke-width="0.3"/>`
    ).join('');

    // X-axis time labels (first, middle, last)
    const xLabels = [0, Math.floor(times.length / 2), times.length - 1]
        .filter(i => times[i])
        .map(i => `<text x="${xScale(i).toFixed(1)}" y="${H - 3}" fill="var(--text-muted)" font-size="8" text-anchor="middle">${times[i]}</text>`)
        .join('');

    // Current spot marker (last point)
    const lastX = xScale(spots.length - 1);
    const lastY = yScale(spots[spots.length - 1]);
    const spotDot = `<circle cx="${lastX.toFixed(1)}" cy="${lastY.toFixed(1)}" r="3" fill="${spotColor}" stroke="white" stroke-width="1"/>`;

    // Change stats
    const spotChange = spots[spots.length - 1] - spots[0];
    const spotChangePct = ((spotChange / spots[0]) * 100).toFixed(2);
    const vixNow = vixVals.length > 0 ? vixVals[vixVals.length - 1] : 0;
    const vixChange = vixVals.length >= 2 ? (vixVals[vixVals.length - 1] - vixVals[0]).toFixed(1) : '0';

    // Toggle between NF and BNF
    const otherIdx = index === 'NF' ? 'BNF' : 'NF';

    return `
    <div style="margin:6px 0;padding:4px 0;border-bottom:1px solid var(--border)">
        <div style="display:flex;justify-content:space-between;align-items:center;padding:0 2px 4px">
            <span style="font-size:11px;font-weight:600;color:var(--text-primary)">${index} ${spots[spots.length - 1].toFixed(0)} <span style="color:${spotChange >= 0 ? 'var(--green)' : 'var(--danger)'}">${spotChange >= 0 ? '+' : ''}${spotChange.toFixed(0)} (${spotChangePct}%)</span></span>
            <span style="font-size:10px;color:orange">VIX ${vixNow} (${vixChange >= 0 ? '+' : ''}${vixChange})</span>
        </div>
        <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;max-height:130px">
            ${rangeIndicator}
            ${yLabelsSvg}
            ${strikeLines}
            <path d="${fillPath}" fill="${spotColor}" opacity="0.08"/>
            <path d="${spotPath}" fill="none" stroke="${spotColor}" stroke-width="1.5" stroke-linejoin="round"/>
            ${vixPath ? `<path d="${vixPath}" fill="none" stroke="orange" stroke-width="0.8" stroke-dasharray="3,2" opacity="0.5"/>` : ''}
            ${spotDot}
            ${xLabels}
        </svg>
    </div>`;
}

// Fixed absolute VIX band (15/20/24). The brain no longer uses it for
// decisions; it is shown only as a labelled secondary reference.
function vixFixedBand(vix) {
    if (!Number.isFinite(vix)) return null;
    if (vix >= C.IV_VERY_HIGH) return 'VERY HIGH';
    if (vix >= C.IV_HIGH) return 'ELEVATED';
    if (vix <= C.IV_LOW) return 'LOW';
    return 'NORMAL';
}

// Sigma badges: native values arrive unrounded (e.g. -0.736975468032293).
function formatSigma(value) {
    const num = Number(value);
    if (value === null || value === undefined || value === '' || !Number.isFinite(num)) return null;
    const rounded = Math.round(num * 100) / 100;
    return (Object.is(rounded, -0) ? 0 : rounded).toFixed(2);
}

// Describes the brain's relative VIX regime (result.vixRegime) for display.
// Never invents a regime: stale, undated or thin history is shown as held
// neutral, which is what the brain itself does with it.
function describeVixRegime(brainVix, vix, opts = {}) {
    const band = vixFixedBand(vix);
    const bandText = band ? `Fixed band (15/20/24): ${band}` : '';
    const names = { VERY_HIGH: 'VERY HIGH', HIGH: 'HIGH', NORMAL: 'NORMAL', LOW: 'LOW' };
    const r = (brainVix && typeof brainVix === 'object' && !brainVix.error) ? brainVix : null;
    if (!r || !r.regime) {
        return {
            source: 'band', label: band || '--', stale: false, verdictClass: 'neutral', bandText,
            verdict: opts.brainStale
                ? 'Brain result is stale — IV regime not shown; fixed band for reference only'
                : 'Brain IV regime not available yet — fixed band shown for reference only',
        };
    }
    if (r.decision_scope === 'real_legacy_unchanged') {
        return {
            source: 'band', label: band || '--', stale: false, verdictClass: 'neutral', bandText,
            verdict: 'Corrected VIX regime is active for Paper only; fixed band shown for reference',
        };
    }
    const status = String(r.history_status || '');
    const newest = r.history_newest_date ? String(r.history_newest_date) : '';
    const num = (v) => (v === null || v === undefined || v === '') ? NaN : Number(v);
    // The brain may rank on the IV percentile when the VIX history cannot;
    // evidence_percentile is whichever one it actually used.
    const pct = Number.isFinite(num(r.evidence_percentile)) ? num(r.evidence_percentile) : num(r.vix_percentile);
    const support = Number(r.support_count) || 0;
    const minSupport = Number(r.min_support) > 0 ? Number(r.min_support) : 30;
    const usable = r.support_status === 'SUPPORTED' && Number.isFinite(pct)
        && (status === 'FRESH' || status === 'UNVERIFIED_NO_SESSION_DATE' || r.basis === 'iv_percentile');
    if (!usable) {
        let reason;
        if (status === 'STALE') {
            const behind = Number.isFinite(Number(r.history_sessions_behind)) ? Number(r.history_sessions_behind) : '?';
            reason = `VIX history is stale (newest close ${newest || 'unknown'}, ${behind} sessions behind)`;
        } else if (status === 'MISSING' || status === 'UNDATED') {
            reason = 'No dated VIX history';
        } else if (support < minSupport) {
            reason = `VIX history too thin (${support} closes, need ${minSupport})`;
        } else {
            reason = 'VIX history not stable enough to rank';
        }
        return {
            source: 'brain', label: 'NEUTRAL', stale: true, verdictClass: 'neutral', bandText,
            verdict: `⚠️ ${reason} — Paper Force 3 neutral; fixed VIX band used for strategy selection`,
        };
    }
    const name = names[r.regime] || String(r.regime);
    const pctText = `${Math.round(pct)}th pct`;
    const scope = r.basis === 'iv_percentile'
        ? 'by IV percentile'
        : `vs last ${support} sessions${newest ? ` to ${newest}` : ''}`;
    const guard = r.absolute_guard_applied && r.percentile_regime
        ? ` · relative ${String(r.percentile_regime).replace('_', ' ')} capped by absolute VIX guard`
        : '';
    const cls = (r.regime === 'VERY_HIGH' || r.regime === 'HIGH') ? 'sell' : (r.regime === 'LOW' ? 'buy' : 'neutral');
    return {
        source: 'brain', label: `${name} · ${pctText}`, stale: false, verdictClass: cls, bandText,
        verdict: `IV ${name} ${scope} (${pctText})${guard}`,
    };
}

function renderMarket(snapshot = null) {
    const el = document.getElementById('market-content');
    if (!el) return;

    const snap = renderSnapshot(snapshot);
    const l = latestPollData(snap);
    if (!Object.keys(l).length) return;
    const b = snap?.baseline || readNativeJson('getBaseline', {});
    const bnfChain = snap?.bnfChain || readNativeJson('getBnfChain', {});
    const bnfCand = firstCandidateFor('BNF');
    const dteFromExpiry = (expiry) => {
        if (!expiry || typeof expiry !== 'string') return null;
        const todayStr = (typeof API?.todayIST === 'function') ? API.todayIST() : new Date().toISOString().slice(0, 10);
        const today = new Date(`${todayStr}T00:00:00+05:30`);
        const exp = new Date(`${expiry}T00:00:00+05:30`);
        if (!Number.isFinite(today.getTime()) || !Number.isFinite(exp.getTime())) return null;
        return Math.max(0, Math.ceil((exp - today) / 86400000));
    };
    const bnfExpiry = validDateOrBlank(bnfChain.expiry || bnfCand.expiry || '');
    const bnfDte = bnfCand.tDTE ?? dteFromExpiry(bnfExpiry);
    const bnfAtm = bnfChain.atm || bd.bnfProfile?.atm || 0;
    const bnfAtmIv = bnfChain.atmIv || l.bnfAtmIv || b.bnfAtmIv || 0;
    const bnfTheta = bd.bnfProfile?.avgTheta ?? b.bnfAtmTheta ?? 0;
    const bias = l.bias;

    if (!b) {
        el.innerHTML = '<div class="empty-state">Enter morning data and scan to see market environment</div>';
        return;
    }

    const daily1s = b.dailySigmaBnf || Math.round(((l.bnfSpot || 0) * ((l.vix || 0) / 100)) / Math.sqrt(252));
    const trade1s = b.tradeSigmaBnf || (bnfDte != null ? Math.round(daily1s * Math.sqrt(Math.max(1, bnfDte))) : 0);
    const chosenSpot = Number(l.bnfSpot);
    const chosenBaseSpot = Number(b.bnfSpot);
    const chosenDailySigma = daily1s;
    const derivedSpotSigma = (Number.isFinite(chosenSpot) && Number.isFinite(chosenBaseSpot) && Number.isFinite(chosenDailySigma) && chosenDailySigma > 0)
        ? +(((chosenSpot - chosenBaseSpot) / chosenDailySigma).toFixed(1))
        : null;
    const spotSigma = formatSigma(Number.isFinite(l.spotSigma) ? l.spotSigma : derivedSpotSigma);
    const derivedVixSigma = (Number.isFinite(l.vix) && Number.isFinite(b.vix))
        ? +(((l.vix - b.vix) / 0.5).toFixed(1))
        : null;
    const vixSigma = formatSigma(Number.isFinite(l.vixSigma) ? l.vixSigma : derivedVixSigma);

    // VIX regime: the brain's relative regime (percentile of daily closes) is
    // the authority; the fixed 15/20/24 band is shown only as a reference.
    // A stale brain result must not keep presenting yesterday's regime.
    const brainFresh = brainFreshnessStatus(bd).fresh;
    const vixRegimeView = describeVixRegime(
        brainFresh ? bd?.vixRegime : null,
        Number(l.vix),
        { brainStale: !brainFresh && hasBrainPayload(bd) }
    );
    const ivRegime = vixRegimeView.label;
    const verdictClass = vixRegimeView.verdictClass;
    const verdict = escapeHtml(vixRegimeView.verdict) + (vixRegimeView.bandText
        ? `<div class="env-sub" style="margin-top:2px">${escapeHtml(vixRegimeView.bandText)}</div>` : '');

    // VIX vs previous session — only from brain previous_close_verified factual fields.
    let vixVsYday = '';
    const vixPrevAttr = readVixPreviousCloseAttribution(l.vix);
    if (vixPrevAttr.previous_close != null && Number.isFinite(Number(l.vix))) {
        const diff = Number(l.vix) - vixPrevAttr.previous_close;
        const arrow = diff > 0.3 ? '↑' : diff < -0.3 ? '↓' : '→';
        const pct = ((diff / vixPrevAttr.previous_close) * 100).toFixed(1);
        vixVsYday = `Prev close (${vixPrevAttr.previous_close_date}): ${vixPrevAttr.previous_close.toFixed(1)} · Change: ${diff > 0 ? '+' : ''}${diff.toFixed(1)} (${pct}%) ${arrow}`;
    }

    const fmtIv = (iv) => iv ? (iv > 1 ? iv.toFixed(1) + '%' : (iv * 100).toFixed(1) + '%') : '--';

    const scanTime = STATE.lastScanTime
        ? new Date(STATE.lastScanTime).toLocaleTimeString('en-IN', {hour:'2-digit', minute:'2-digit'})
        : API.istNow();

    el.innerHTML = `
        <!-- TIMESTAMP -->
        <div class="section-timestamp">Scanned: ${scanTime}${STATE.pollCount > 0 ? ` · Poll #${STATE.pollCount}` : ''}</div>

        <!-- INTRADAY CHART — spot + VIX from poll history (b68) -->
        ${renderIntradayChart('BNF', snap)}

        <!-- VERDICT -->
        <div class="env-verdict ${verdictClass}">${verdict}</div>

        <!-- INSTITUTIONAL REGIME — collapsible -->
        ${bd.institutionalRegime ? `
        <details>
            <summary style="cursor:pointer;font-size:13px;font-weight:600;color:${bd.institutionalRegime.regimeColor};padding:6px 0;">📊 ${bd.institutionalRegime.regime} · Confidence: ${bd.institutionalRegime.creditConfidence}${bd.institutionalRegime.absorptionRatio !== null ? ` · Absorption: ${bd.institutionalRegime.absorptionRatio}×` : ''} ▸</summary>
            <div style="border-left: 3px solid ${bd.institutionalRegime.regimeColor}; padding: 8px 12px; margin: 4px 0; background: var(--bg-input); border-radius: var(--radius-sm);">
                <div style="font-size:12px; color:var(--text-secondary); margin-top:4px;">${bd.institutionalRegime.regimeDetail}</div>
                <div style="font-size:11px; color:var(--text-muted); margin-top:4px;">
                    FII: ₹${bd.institutionalRegime.fiiCash}Cr · DII: ₹${bd.institutionalRegime.diiCash > 0 ? '+' : ''}${bd.institutionalRegime.diiCash}Cr
                    ${bd.institutionalRegime.absorptionRatio !== null ? ` · Absorption: ${bd.institutionalRegime.absorptionRatio}×` : ''}
                    · Idx Fut: ₹${bd.institutionalRegime.fiiIdxFut}Cr · Stk Fut: ₹${bd.institutionalRegime.fiiStkFut > 0 ? '+' : ''}${bd.institutionalRegime.fiiStkFut}Cr
                </div>
            </div>
        </details>
        ` : ''}

        <!-- GAP CLASSIFICATION -->
        ${bd.gapInfo && bd.gapInfo.type !== 'UNKNOWN' ? `
        <div class="env-row" style="padding: 6px 0;">
            <span class="env-row-label">BNF Gap</span>
            <span class="env-row-value" style="color: ${bd.gapInfo.gap > 0 ? 'var(--green)' : bd.gapInfo.gap < 0 ? 'var(--danger)' : 'var(--text-muted)'}">
                ${bd.gapInfo.gap > 0 ? '+' : ''}${bd.gapInfo.gap} pts (${bd.gapInfo.pct}%, ${bd.gapInfo.sigma}σ) — ${bd.gapInfo.type.replace('_', ' ')}
            </span>
        </div>
        ` : ''}

        <!-- OVERNIGHT DELTA — b507: computed for the acknowledged input revision, else named pending/unavailable -->
        ${b507RenderOvernightCard(b507OvernightCardModel(bd, b507ReadNativeInputState(typeof NativeBridge !== 'undefined' ? NativeBridge : null)))}

        <!-- TOP GRID: Key numbers at a glance -->
        <div class="env-grid-3">
            <div class="env-item">
                <div class="env-label">VIX</div>
                <div class="env-value">${l.vix?.toFixed(1) || '--'}</div>
                <div class="env-sub">${escapeHtml(ivRegime)}</div>
            </div>
            <div class="env-item">
                <div class="env-label">BNF</div>
                <div class="env-value">${l.bnfSpot?.toFixed(0) || '--'}</div>
                <div class="env-sub">ATM: ${bnfAtm || '--'} · IV: ${fmtIv(bnfAtmIv)}</div>
            </div>
        </div>

        <!-- FORCE 3: IV / VOLATILITY — collapsible -->
        <details>
            <summary class="env-section-title" style="cursor:pointer;user-select:none;">Force 3 — IV & Volatility ▸</summary>
        <div class="env-row">
            <span class="env-row-label">VIX vs Yesterday</span>
            <span class="env-row-value">${vixVsYday || 'No history yet'}</span>
        </div>
        <table class="oi-table">
            <thead><tr><th></th><th class="oi-th">BNF</th></tr></thead>
            <tbody>
	                <tr>
	                    <td class="oi-td-label">ATM IV</td>
	                    <td class="oi-td-val">${fmtIv(bnfAtmIv)}</td>
	                </tr>
	                <tr>
	                    <td class="oi-td-label">Θ ₹/day</td>
	                    <td class="oi-td-val" style="color:var(--green)">₹${Math.abs(bnfTheta || 0)}</td>
	                </tr>
	                <tr>
	                    <td class="oi-td-label">DTE</td>
	                    <td class="oi-td-val">${bnfDte ?? '--'}T</td>
	                </tr>
	                <tr>
	                    <td class="oi-td-label">Expiry</td>
	                    <td class="oi-td-val">${bnfExpiry || '--'}</td>
	                </tr>
            </tbody>
        </table>
        </details>

        <!-- FORCE 1: DIRECTION / INTRINSIC — badge visible, signals collapsible -->
        <details class="bias-details">
            <summary class="bias-summary">
                <span class="bias-badge bias-${bias?.bias?.toLowerCase() || 'neutral'}">${bias?.label || 'N/A'}</span>
                <span class="bias-net">${bias?.net > 0 ? '+' : ''}${bias?.net || 0} net</span>
                ${spotSigma != null ? `<span class="sigma-badge">Spot: ${spotSigma}σ</span>` : ''}
                ${vixSigma != null ? `<span class="sigma-badge">VIX: ${vixSigma}σ</span>` : ''}
            </summary>
            <div class="env-signals">${(bias?.signals || []).map(s =>
                `<span class="signal-chip signal-${s.dir.toLowerCase()}">${s.name}: ${s.value}</span>`
            ).join('')}</div>
        </details>

        <!-- BRAIN INSIGHTS — native Kotlin/Chaquopy analysis -->
        ${renderBrainInsights()}

        <!-- RANGE BUDGET — collapsible -->
        <details>
            <summary class="env-section-title" style="cursor:pointer;user-select:none;">Range Budget — σ Framework ▸</summary>
        <table class="oi-table">
            <thead><tr><th></th><th class="oi-th">BNF</th></tr></thead>
            <tbody>
	                <tr>
	                    <td class="oi-td-label">Daily 1σ</td>
	                    <td class="oi-td-val">±${daily1s}</td>
	                </tr>
	                <tr>
	                    <td class="oi-td-label">Daily 2σ</td>
	                    <td class="oi-td-val">±${daily1s * 2}</td>
	                </tr>
	                <tr>
	                    <td class="oi-td-label">Trade 1σ</td>
	                    <td class="oi-td-val" style="color:var(--accent)">±${trade1s} (${bnfDte ?? '--'}T)</td>
	                </tr>
            </tbody>
        </table>
        </details>

        <!-- Overnight comparison panel retired with afternoon positioning -->

        ${STATE.pollCount > 0 ? `
        <!-- INTRADAY: Morning → Now — collapsible -->
        <details>
            <summary class="env-section-title" style="cursor:pointer; user-select:none;">📈 Intraday (morning → now) ▸</summary>
            <div class="env-signals">
                ${b.vix && l.vix ? `<span class="signal-chip signal-${Math.abs(l.vix - b.vix) > 0.5 ? (l.vix > b.vix ? 'bear' : 'bull') : 'neutral'}">VIX: ${b.vix.toFixed(1)}→${l.vix.toFixed(1)} (${(l.vix - b.vix) > 0 ? '+' : ''}${(l.vix - b.vix).toFixed(1)})</span>` : ''}
                ${b.bnfSpot && l.bnfSpot ? `<span class="signal-chip signal-${Math.abs(l.bnfSpot - b.bnfSpot) > 100 ? (l.bnfSpot > b.bnfSpot ? 'bull' : 'bear') : 'neutral'}">BNF: ${b.bnfSpot.toFixed(0)}→${l.bnfSpot.toFixed(0)} (${(l.bnfSpot - b.bnfSpot) > 0 ? '+' : ''}${(l.bnfSpot - b.bnfSpot).toFixed(0)})</span>` : ''}
                ${b.pcr && l.pcr ? `<span class="signal-chip signal-neutral">PCR: ${b.pcr.toFixed(2)}→${l.pcr.toFixed(2)}</span>` : ''}
                ${spotSigma != null ? `<span class="sigma-badge">Spot: ${spotSigma}σ</span>` : ''}
                ${vixSigma != null ? `<span class="sigma-badge">VIX: ${vixSigma}σ</span>` : ''}
            </div>
        </details>
        ` : ''}
    `;
}

function renderOI(snapshot = null) {
    const el = document.getElementById('oi-content');
    const snap = renderSnapshot(snapshot);
    const l = latestPollData(snap);
    if (!el || !Object.keys(l).length) return;

    const b = snap?.baseline || readNativeJson('getBaseline', {});
    const bnfChain = snap?.bnfChain || readNativeJson('getBnfChain', {});
    if (!b) {
        el.innerHTML = '<div class="empty-state">Scan to see OI structure & institutional positioning</div>';
        return;
    }

    const toFiniteNum = (v) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
    };

    const fmtOI = (oi) => {
        const n = toFiniteNum(oi);
        if (n == null || n === 0) return '--';
        if (n >= 1e7) return (n / 1e7).toFixed(1) + 'Cr';
        if (n >= 1e5) return (n / 1e5).toFixed(1) + 'L';
        if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
        return n.toString();
    };

    // BNF
    const bnfPCR = bnfChain.nearAtmPCR || l.nearAtmPCR || bnfChain.pcr;
    const bnfMP = bnfChain.maxPain || l.maxPainBnf || b.maxPainBnf;
    const bnfSpotNum = toFiniteNum(l.bnfSpot);
    const bnfMPNum = toFiniteNum(bnfMP);
    const bnfMPDist = (bnfSpotNum != null && bnfMPNum != null) ? Math.round(bnfSpotNum - bnfMPNum) : null;
    const bnfCW = bnfChain.callWallStrike || l.bnfCallWall || b.bnfCallWall;
    const bnfCWOI = bnfChain.callWallOI || l.bnfCallWallOI || b.bnfCallWallOI;
    const bnfPW = bnfChain.putWallStrike || l.bnfPutWall || b.bnfPutWall;
    const bnfPWOI = bnfChain.putWallOI || l.bnfPutWallOI || b.bnfPutWallOI;
    const bnfCallOI = bnfChain.nearTotalCallOI || bnfChain.totalCallOI || l.bnfTotalCallOI || b.bnfTotalCallOI || 0;
    const bnfPutOI = bnfChain.nearTotalPutOI || bnfChain.totalPutOI || l.bnfTotalPutOI || b.bnfTotalPutOI || 0;
    const bnfTotal = bnfCallOI + bnfPutOI;
    const bnfCPct = bnfTotal > 0 ? Math.round(bnfCallOI / bnfTotal * 100) : 50;
    const bnfFP = l.futuresPremBnf ?? l.fp;


    const pc = (v) => !v ? 'var(--text-muted)' : v > 1.2 ? 'var(--green)' : v < 0.9 ? 'var(--danger)' : 'var(--text-primary)';
    const pl = (v) => !v ? '--' : v > 1.2 ? 'Bull' : v < 0.9 ? 'Bear' : 'Neut';
    const md = (d) => {
        if (!Number.isFinite(d)) return '--';
        return d > 100 ? `↑${d}` : d < -100 ? `↓${Math.abs(d)}` : `→${Math.abs(d)}`;
    };
    const fpC = (v) => !v ? 'var(--text-muted)' : v > 0.05 ? 'var(--green)' : v < -0.05 ? 'var(--danger)' : 'var(--text-muted)';

    el.innerHTML = `
        <div class="section-timestamp">Updated: ${API.istNow()}${STATE.pollCount > 0 ? ` · Poll #${STATE.pollCount}` : ''}</div>

        <!-- COMPARISON TABLE -->
        <table class="oi-table">
            <thead>
                <tr><th></th><th class="oi-th">Bank Nifty</th></tr>
            </thead>
            <tbody>
                <tr class="oi-pcr-row">
                    <td class="oi-td-label">PCR</td>
                    <td class="oi-td-val" style="color:${pc(bnfPCR)}"><span class="oi-big">${bnfPCR?.toFixed(2) || '--'}</span><br><span class="oi-sub">${pl(bnfPCR)} · F:${l.pcr?.toFixed(2) || '--'}</span></td>
                </tr>
                <tr>
                    <td class="oi-td-label">Max Pain</td>
                    <td class="oi-td-val">${bnfMP || '--'}<br><span class="oi-sub">${md(bnfMPDist)}</span></td>
                </tr>
                <tr>
                    <td class="oi-td-label">Call Wall</td>
                    <td class="oi-td-val" style="color:var(--danger)">${bnfCW || '--'}<br><span class="oi-sub">${fmtOI(bnfCWOI)}</span></td>
                </tr>
                <tr>
                    <td class="oi-td-label">Put Wall</td>
                    <td class="oi-td-val" style="color:var(--green)">${bnfPW || '--'}<br><span class="oi-sub">${fmtOI(bnfPWOI)}</span></td>
                </tr>
                <tr>
                    <td class="oi-td-label">OI Split</td>
                    <td class="oi-td-val">CE ${bnfCPct}% / PE ${100-bnfCPct}%
                        <div class="oi-bar-mini"><div class="oi-bar-fill call" style="width:${bnfCPct}%"></div><div class="oi-bar-fill put" style="width:${100-bnfCPct}%"></div></div>
                    </td>
                </tr>
                <tr>
                    <td class="oi-td-label">Fut Prem</td>
                    <td class="oi-td-val" style="color:${fpC(bnfFP)}">${bnfFP?.toFixed(3) || '--'}%</td>
                </tr>
                <tr>
                    <td class="oi-td-label">Spot</td>
                    <td class="oi-td-val">${l.bnfSpot?.toFixed(0) || '--'}</td>
                </tr>
            </tbody>
        </table>

        <!-- BREADTH -->
        <div class="env-section-title">📊 Market Breadth</div>
        ${(() => {
            const breadth = snap?.bnfBreadth || readNativeJson('getBnfBreadth', {});
            if (typeof breadth.weightedPct !== 'number') return '';
            return `
        <div class="env-row">
            <span class="env-row-label">BNF (5 stocks, 79%)</span>
            <span class="env-row-value" style="color:${breadth.weightedPct > 0 ? 'var(--green)' : breadth.weightedPct < 0 ? 'var(--danger)' : 'var(--text-muted)'}">
                ${breadth.weightedPct > 0 ? '+' : ''}${breadth.weightedPct}% · ${breadth.advancing || 0}↑ ${breadth.declining || 0}↓
            </span>
        </div>
        <div class="env-signals">${(breadth.results || []).map(r =>
            `<span class="signal-chip signal-${r.change > 0 ? 'bull' : r.change < 0 ? 'bear' : 'neutral'}">${r.name}: ${r.pctChange > 0 ? '+' : ''}${r.pctChange}%</span>`
        ).join('')}</div>
        `;
        })()}

        <!-- INSTITUTIONAL PCR READ — Dynamic context-aware (Phase 8.1) -->
        ${bd.pcrContext ? (() => {
            const ctx = bd.pcrContext;
            const biasColor = ctx.bias === 'BULL' ? 'var(--green)' : ctx.bias === 'BEAR' ? 'var(--danger)' : ctx.bias === 'MILD_BULL' ? 'var(--green)' : 'var(--text-muted)';
            const phaseLabel = ctx.phase === 'B' ? '🔄 Live vs 2PM' : '📊 Morning Read';
            const confDot = ctx.confidence === 'HIGH' ? '🟢' : ctx.confidence === 'MEDIUM' ? '🟡' : '⚪';
            return `
            <details>
                <summary class="env-section-title" style="cursor:pointer;user-select:none">🏛️ Institutional PCR Read ${confDot} ${phaseLabel} ▸</summary>
                <div class="traj-alert ${ctx.severity === 'high' ? 'warn' : ''}" style="border-left:3px solid ${biasColor}">
                    ${ctx.reading}
                </div>
                <div class="env-row">
                    <span class="env-row-label">Confidence</span>
                    <span class="env-row-value">${confDot} ${ctx.confidence}</span>
                </div>
                ${ctx.sessionTrend ? `<div class="traj-alert">${ctx.sessionTrend.text}</div>` : ''}
            </details>
            `;
        })() : STATE.contrarianPCR?.length ? `
        <details>
            <summary class="env-section-title" style="cursor:pointer;user-select:none">⚡ Contrarian Alert ▸</summary>
            ${STATE.contrarianPCR.map(f => `<div class="traj-alert ${f.severity === 'high' ? 'warn' : ''}">${f.text}</div>`).join('')}
        </details>
        ` : ''}

        ${bd.fiiTrend ? `
        <details>
            <summary class="env-section-title" style="cursor:pointer;user-select:none">📊 FII Short% Trend — <span style="color:${bd.fiiTrend.trend === 'COVERING' ? 'var(--green)' : bd.fiiTrend.trend === 'BUILDING' ? 'var(--danger)' : 'var(--warn)'}">
                ${bd.fiiTrend.label}</span> ▸</summary>
            <div class="env-row">
                <span class="env-row-label">3-Session</span>
                <span class="env-row-value" style="color:${bd.fiiTrend.trend === 'COVERING' ? 'var(--green)' : bd.fiiTrend.trend === 'BUILDING' ? 'var(--danger)' : 'var(--warn)'}">
                    ${bd.fiiTrend.label}${bd.fiiTrend.accel ? ' ACCELERATING' : ''}${bd.fiiTrend.aggressive ? ' ⚠️ AGGRESSIVE' : ''}
                </span>
            </div>
        </details>
        ` : ''}

        ${bd.sessionTrajectory ? `
        <details class="traj-details">
            <summary>📅 Session Trajectory (${bd.sessionTrajectory.dates?.length || 0} sessions) ▸</summary>
            <div class="traj-grid">
            ${bd.sessionTrajectory.trajectory.map(row =>
                `<div class="traj-row"><span class="traj-label">${row.label}</span>${row.arrows.map(a =>
                    `<span class="traj-arrow ${a === '↑' ? 'up' : a === '↓' ? 'down' : ''}">${a}</span>`
                ).join('')}</div>`
            ).join('')}
            </div>
            ${bd.sessionTrajectory.reversal ? `<div class="traj-alert">${bd.sessionTrajectory.reversal}</div>` : ''}
            ${bd.sessionTrajectory.alignment ? `<div class="traj-alert">${bd.sessionTrajectory.alignment}</div>` : ''}
        </details>
        ` : ''}

        <!-- Yesterday's Signal validation UI retired with afternoon positioning -->

            `;
}

function renderWatchlist(snapshot = null) {
    const el = document.getElementById('watchlist');
    if (!el) return;
    const snap = renderSnapshot(snapshot);
    const latestPoll = latestPollData(snap);
    const baseline = snap?.baseline || readNativeJson('getBaseline', {});
    const bnfChain = snap?.bnfChain || readNativeJson('getBnfChain', {});
    const nfChain = snap?.nfChain || readNativeJson('getNfChain', {});

    function renderModeActionRow() {
        return `
            <div style="display:flex;gap:8px;justify-content:center;align-items:center;margin-top:10px;flex-wrap:wrap">
                <button onclick="toggleTradeMode()" style="padding:6px 14px;font-size:12px;font-weight:600;border:2px solid ${STATE.tradeMode === 'intraday' ? 'var(--warn)' : 'var(--accent)'};background:${STATE.tradeMode === 'intraday' ? 'var(--warn)' : 'var(--accent)'};color:white;border-radius:var(--radius-sm);cursor:pointer;">
                    ${STATE.tradeMode === 'intraday' ? '⚡ INTRADAY' : '📅 SWING'}
                </button>
                <button onclick="rescanStrategies()" style="padding:6px 14px;font-size:12px;background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border);border-radius:var(--radius-sm);cursor:pointer;">🔄 Rescan</button>
            </div>`;
    }

    if (isIndexAuthorityActive(bd)) {
        el.innerHTML = renderAuthorityWatchlist(bd) + renderSingleLegRecoveryBlock('AUTHORITY') + renderModeActionRow();
        return;
    }

    if (nativeBridge() && !getTodayNativeBaseline(snap)) {
        el.innerHTML = renderSingleLegRecoveryBlock('NO_TODAY_BASELINE') + '<div class="empty-state">Lock & Scan to generate strategies</div>';
        return;
    }

    if (!(bd.watchlist || []).length && !(bd.generated_candidates || []).length) {
        if (STATE.brainRefreshPending) {
            const modeLabel = STATE.tradeMode === 'intraday' ? 'intraday' : 'swing';
            el.innerHTML = renderSingleLegRecoveryBlock('NO_AUTHORITY_RESULT') + `<div class="empty-state">Refreshing ${modeLabel} strategies from native brain...${renderModeActionRow()}</div>`;
            return;
        }
        if (STATE.brainReady && hasBrainPayload(bd)) {
            const verdict = bd.verdict || {};
            const conflicts = Array.isArray(verdict.conflicts) ? verdict.conflicts.filter(Boolean) : [];
            const reason = bd.candidate_error || verdict.reasoning || bd.decisionReason || bd.decision_reason || '';
            el.innerHTML = renderSingleLegRecoveryBlock('NO_AUTHORITY_RESULT') + `
                <div class="empty-state">
                    No ${STATE.tradeMode} strategies ready right now
                    ${reason ? `<div style="margin-top:6px;font-size:12px;color:var(--text-muted)">${reason}</div>` : ''}
                    ${conflicts.length ? `<div style="margin-top:6px;font-size:11px;color:var(--warn)">⚠️ ${conflicts.join(' · ')}</div>` : ''}
                    ${renderModeActionRow()}
                </div>`;
            return;
        }
        el.innerHTML = renderSingleLegRecoveryBlock('NO_AUTHORITY_RESULT') + '<div class="empty-state">Lock & Scan to generate strategies</div>';
        return;
    }

    const bnfAtm = bnfChain?.atm || baseline?.bnfAtm || 0;
    const nfAtm = nfChain?.atm || baseline?.nfAtm || 0;

    // Display-only: Python/Kotlin brain owns candidate generation, ranking, and watchlist selection.
    const brainWatchlist = Array.isArray(bd.watchlist) ? bd.watchlist : [];
    const entryReadyCandidates = brainWatchlist.filter(c => c?.entryEligible === true);
    const brainVerdict = bd.verdict || {};
    const finalAuthorizedCandidates = brainWatchlist.filter(c => finalEntryAuthorization(c).allowed);
    const executable = finalAuthorizedCandidates.length;
    const total = (bd.generated_candidates || []).length;

    // ═══ GO VERDICT BANNER ═══
    const biasLabel = bd.effective_bias?.label || latestPoll?.bias?.label || baseline?.bias?.label || 'NEUTRAL';
    const vix = latestPoll?.vix || baseline?.vix || 0;
    const modeLabel = STATE.tradeMode === 'intraday' ? '⚡ INTRADAY' : '📅 SWING';
    const finalGateState = String(brainVerdict.decision_gate?.state || '').toUpperCase();
    const finalAction = String(brainVerdict.action || '').toUpperCase();
    const finalStop = finalGateState === 'STOP' || finalAction === 'STOP';
    const bannerState = executable >= 1 ? 'GO' : finalStop ? 'STOP' : brainWatchlist.length ? 'MONITOR' : 'WAIT';
    const goClass = bannerState === 'GO' ? 'go-banner go-green' : bannerState === 'MONITOR' ? 'go-banner go-yellow' : 'go-banner go-grey';
    const goIcon = bannerState === 'GO' ? '✅' : bannerState === 'STOP' ? '🛑' : bannerState === 'MONITOR' ? '🟡' : '⏹';

    const marketThesis = brainVerdict.market_thesis || {};
    const displayedStrategy = brainVerdict.strategy || marketThesis.strategy;
    const displayedAction = brainVerdict.strategy ? brainVerdict.action : marketThesis.action;
    const brainStrategyLabel = displayedStrategy ? friendlyType(displayedStrategy) : '';
    const brainActionLabel = displayedAction ? String(displayedAction).replace('_', ' ') : '';
    const brainRegimeType = bd.regime?.type || bd.marketPhase?.type || '';
    const brainRangeDetected = brainRegimeType === 'range'
        || brainVerdict.strategy === 'IRON_CONDOR'
        || brainVerdict.strategy === 'IRON_BUTTERFLY';

    let html = `<div class="${goClass}">
        <div class="go-title">${goIcon} ${bannerState} · ${modeLabel}</div>
        <div class="go-detail">${executable} final-authorized · ${entryReadyCandidates.length} backend entry-ready · ${brainWatchlist.length} monitor/watchlist (of ${total} generated) · VIX: ${vix.toFixed(1)} · Context bias: ${biasLabel}</div>
        <div class="go-detail">${b510MarketViewLine(brainVerdict)}</div>
        ${!executable && brainVerdict.decision_gate?.reason ? `<div class="go-detail" style="font-size:11px;color:var(--warn)">Final gate: ${brainVerdict.decision_gate.reason}</div>` : ''}
        ${STATE.brainRefreshPending ? `<div class="go-detail" style="font-size:11px;color:var(--accent)">🔄 Refreshing ${STATE.tradeMode.toUpperCase()} candidates...</div>` : ''}
        ${(() => {
            if (!STATE.lastScanTime) return '';
            const ageMin = Math.floor((Date.now() - STATE.lastScanTime) / 60000);
            if (ageMin < 5) return '';
            const stale = ageMin >= 30;
            const color = stale ? 'var(--danger)' : ageMin >= 15 ? 'var(--warn)' : 'var(--text-muted)';
            return `<div class="go-detail" style="font-size:11px;color:${color}">${stale ? '⚠️' : '⏱️'} Scanned ${ageMin}m ago${stale ? ' — tap Rescan for fresh candidates' : ''}</div>`;
        })()}
        ${bd.morningBias && latestPoll?.bias ? (() => {
            const drift = STATE.biasDrift || 0;
            const driftColor = Math.abs(drift) >= 2 ? 'var(--danger)' : Math.abs(drift) >= 1 ? 'var(--warn)' : 'var(--green)';
            const driftIcon = STATE.driftOverridden ? '⚠️' : Math.abs(drift) >= 1 ? '🔄' : '✅';
            const morningL = bd.morningBias.label;
            const liveL = STATE.live.bias.label;
            return morningL !== liveL || drift !== 0
                ? `<div class="go-detail" style="font-size:11px; color:${driftColor}">${driftIcon} Morning: ${morningL} · Now: ${liveL} · Drift: ${drift > 0 ? '+' : ''}${drift}${STATE.driftOverridden ? ' · OVERRIDDEN' : ''}</div>`
                : `<div class="go-detail" style="font-size:11px; color:var(--green)">✅ Plan holding: ${morningL}</div>`;
        })() : ''}
        ${brainStrategyLabel ? `<div class="go-detail" style="font-weight:700; margin-top:4px;">🧠 ${executable >= 1 ? 'Entry strategy' : 'Market thesis'}: ${brainStrategyLabel}${brainActionLabel ? ' · ' + brainActionLabel : ''}</div>` : ''}
        ${bd.effective_bias && bd.morningBias && bd.effective_bias.bias !== bd.morningBias.bias ? (() => {
            const eb = bd.effective_bias;
            const mw = Math.round(eb.morning_weight * 100);
            const reasons = eb.drift_reasons?.length ? eb.drift_reasons.join(', ') : '';
            const ebLabel = eb.label || `${eb.strength ? eb.strength + ' ' : ''}${eb.bias || 'NEUTRAL'}`;
            return `<div class="go-detail" style="font-size:11px; color:var(--accent); font-weight:600; margin-top:2px;">🧠 Brain: ${bd.morningBias.label} → ${ebLabel} (MW:${mw}%${reasons ? ' · ' + reasons : ''})</div>`;
        })() : ''}
        ${brainRangeDetected ? `<div class="go-detail" style="font-size:11px; color:var(--green); margin-top:2px;">📊 Range detected (${STATE.rangeSigma}σ) — brain prioritized IB/IC</div>` : (STATE.pollHistory?.length >= 3 ? `<div class="go-detail" style="font-size:10px; color:var(--text-muted); margin-top:2px;">📊 Brain regime: ${brainRegimeType || 'active'} (${STATE.rangeSigma}σ)</div>` : '')}
        ${bd.marketPhase && bd.marketPhase.id !== 'PRE_MARKET' && bd.marketPhase.id !== 'UNKNOWN' ? `<div class="go-detail" style="font-size:11px; color:var(--accent); margin-top:2px; font-weight:600;">${bd.marketPhase.label}: ${bd.marketPhase.hint}</div>
        <div class="go-detail" style="font-size:10px; color:var(--text-muted);">${bd.marketPhase.detail}</div>` : ''}
        <div style="display:flex;gap:8px;margin-top:8px;align-items:center">
            <button onclick="toggleTradeMode()" style="padding:6px 14px;font-size:12px;font-weight:600;border:2px solid ${STATE.tradeMode === 'intraday' ? 'var(--warn)' : 'var(--accent)'};background:${STATE.tradeMode === 'intraday' ? 'var(--warn)' : 'var(--accent)'};color:white;border-radius:var(--radius-sm);cursor:pointer;">
                ${STATE.tradeMode === 'intraday' ? '⚡ INTRADAY' : '📅 SWING'}
            </button>
            <button onclick="rescanStrategies()" style="padding:6px 14px;font-size:12px;background:var(--bg-input);color:var(--text-primary);border:1px solid var(--border);border-radius:var(--radius-sm);cursor:pointer;">🔄 Rescan</button>
        </div>
    </div>`;

    // Position-for-tomorrow planning removed from Trade tab.

    const bnfCands = brainWatchlist.filter(c => c.index === 'BNF');
    const bnfTop = bnfCands.slice(0, 5);
    const nfTotal = (bd.generated_candidates || []).filter(c => c.index === 'NF').length;
    // ═══ BANK NIFTY — collapsed by default ═══
    const bnfTotal = (bd.generated_candidates || []).filter(c => c.index === 'BNF').length;
    if (bnfTop.length) {
        html += `<details><summary style="cursor:pointer;font-size:13px;font-weight:600;color:var(--text-primary);padding:8px 0;user-select:none;">BANK NIFTY — top ${bnfTop.length} by current menu rank${bnfCands.length > bnfTop.length ? ` of ${bnfCands.length}` : ''} ▸</summary>`;
        bnfTop.forEach((c, i) => { html += renderCandidateCard(c, bnfAtm, i + 1); });
        html += '</details>';
    } else if (bnfTotal > 0) {
        html += `<div class="empty-state">BNF: ${bnfTotal} generated — brain returned no BNF watchlist candidate.</div>`;
    } else {
        html += '<div class="empty-state">No BNF candidates</div>';
    }

    // Paper analysis alternatives — structurally recordable non-watchlist candidates.
    // Does not change Real authorization. Sole experimental lane remains Paper TEST.
    const watchlistIds = brainWatchlist.map(c => c?.id).filter(id => id != null);
    const nfAlt = paperAnalysisAlternatives('NF', watchlistIds, nfAtm);
    const bnfAlt = paperAnalysisAlternatives('BNF', watchlistIds, bnfAtm);
    if (nfAlt.length || bnfAlt.length) {
        html += `<details style="margin-top:10px"><summary style="cursor:pointer;font-size:12px;font-weight:600;color:var(--accent);padding:6px 0;user-select:none;">📋 PAPER ANALYSIS — non-primary alternatives (${nfAlt.length + bnfAlt.length}) ▸</summary>`;
        html += `<div class="section-note" style="font-size:11px;color:var(--text-muted);margin:0 0 8px 0;">Structurally valid candidates rejected by ranking/ML/final authority remain Paper-testable. Real/Sandbox buttons stay locked to the final brain selection.</div>`;
        nfAlt.forEach((c, i) => { html += renderCandidateCard(c, nfAtm, `A${i + 1}`); });
        bnfAlt.forEach((c, i) => { html += renderCandidateCard(c, bnfAtm, `B${i + 1}`); });
        html += '</details>';
    }

    el.innerHTML = renderSingleLegRecoveryBlock('LEGACY') + html;
}


/** G9 Kelly card hidden until Python G9 sizing is wired safely — no lot-count readout. */
function experimentalKellyAdvisoryReadout(_cand) {
    return '';
}

// Trade screen single-leg Paper status (Codex review 17 Nov 2026). One status per index, shown beside that
// index's spread candidates, derived only from the published result plus the existing checks:
//   OFF | RESULT_UNAVAILABLE | NO_DIRECTIONAL_PROPOSAL | BLOCKED | AWAITING_BROKER_SNAPSHOT | ELIGIBLE.
// The entry action is admitSingleLeg bound to the DISPLAYED decision id + instrument key (native requires its first
// read to match, then re-validates every gate).  Identity and the outright-buy rule come from the shared
// singleLegAdmissionCheck: SELL_* (uncovered short) shows BLOCKED and is never offered; identity failures show
// RESULT_UNAVAILABLE with the reason.
// No combined NF+BNF status, no ranking between indices, no real-order path.
const SL_TRADE_STATE_LABEL = {
    OFF: 'Paper single-leg off',
    RESULT_UNAVAILABLE: 'Result unavailable',
    NO_DIRECTIONAL_PROPOSAL: 'No directional proposal',
    BLOCKED: 'WAIT — proposal blocked',
    AWAITING_BROKER_SNAPSHOT: 'Awaiting broker snapshot',
    ELIGIBLE: 'Eligible for Paper',
};
function singleLegTradeState(ix, bi, env) {
    if (String(ix).toUpperCase() !== 'BNF') return { index: ix, state: 'BLOCKED', reasons: ['INDEX_RETIRED_BNF_ONLY'], plan: null, identity: null };
    const e = env || {};
    const plan = (bi?.single_leg_by_index || {})[ix];
    const p = plan && typeof plan === 'object' ? plan : null;
    const out = (state, reasons, chk) => ({ index: ix, state, reasons: (reasons || []).map(String), plan: p,
        identity: chk && chk.ok ? { decision_id: chk.decision_id, instrument_key: chk.instrument_key } : null });
    if (e.enabled !== true) return out('OFF', []);
    if (e.fresh !== true) return out('RESULT_UNAVAILABLE', [e.freshReason || 'RESULT_NOT_CURRENT']);
    const d = bi?.by_index?.[ix];
    if (!d || typeof d !== 'object') return out('RESULT_UNAVAILABLE', ['INDEX_RESULT_MISSING']);
    const dv = d.direction?.value;
    if ((d.availability != null && d.availability !== 'AVAILABLE') || !dv || dv === 'UNAVAILABLE') {
        return out('RESULT_UNAVAILABLE', (d.reason_codes || []).length ? d.reason_codes : ['DIRECTION_UNAVAILABLE']);
    }
    const permits = (d.structure_policy?.allowed || []).some(a => /^(BUY|SELL)_(CE|PE)$/.test(String(a)));
    if (!p) return permits ? out('RESULT_UNAVAILABLE', ['PLAN_NOT_COMPUTED'])
        : out('NO_DIRECTIONAL_PROPOSAL', ['DIRECTION_' + dv]);
    const rs = (p.reasons || []).map(String);
    if (!p.action) {
        if (p.decision_id && d.decision_id && p.decision_id !== d.decision_id) return out('RESULT_UNAVAILABLE', ['PLAN_DECISION_MISMATCH']);
        return rs.some(r => r.startsWith('NO_ENTRY_DIRECTION')) ? out('NO_DIRECTIONAL_PROPOSAL', rs)
            : out('BLOCKED', rs.length ? rs : ['NO_ACTION']);
    }
    // A2/A3: identity and the outright-buy rule (shared with the Copilot card) gate every proposal with an action.
    const chk = singleLegAdmissionCheck(ix, bi);
    // R2 (Codex): an identity failure stays RESULT_UNAVAILABLE (no admit action) but keeps the source plan's own
    // reasons beside the identity reasons, deduplicated in order (e.g. an expiry-day plan with no instrument key).
    if (!chk.ok) return out(chk.state, [...new Set(chk.reasons.concat(rs))]);
    if (p.status === 'ADMISSIBLE') return out('ELIGIBLE', [], chk);
    if (p.status === 'ELIGIBLE_PENDING_SNAPSHOT') return out('AWAITING_BROKER_SNAPSHOT', rs, chk);
    return out('BLOCKED', rs.length ? rs : ['PLAN_STATUS_' + String(p.status || 'MISSING')]);
}
function singleLegHoldLine(plan) {
    const c = plan?.holding_contract;
    if (!c) return '';
    if (c.hold_minutes === 60) {
        return '<div class="sl-hold" style="font-size:11px">STRONG Paper pilot · one BNF entry per session · target exit 60 minutes after admission, with earlier exit on the existing premium stop or two confirmed opposite observations.</div>';
    }
    return `<div class="sl-hold" style="font-size:11px">Hold from admission until ${iaEsc(c.time_exit || 'unknown')} IST on ${iaEsc(c.deadline_session || 'entry session')}; earlier exit on 30% premium stop or two confirmed opposite observations.</div>`;
}
function singleLegPositionHoldLine(position) {
    const h = position?.holding_plan;
    if (!h) return '';
    const anchor = Date.parse(h.anchor_ts);
    const elapsed = Number.isFinite(anchor) ? Math.max(0, Math.floor((Date.now() - anchor) / 60000)) + ' min elapsed' : 'elapsed unavailable';
    return ` · ${iaEsc(elapsed)} · exit by ${iaEsc(h.exit_deadline || 'unknown')} · ${iaEsc(h.policy_version || '')}`;
}
function singleLegReadinessLine(ix, plan) {
    if (!plan || !/^BUY_(CE|PE)$/.test(plan.action || '')) return '';
    let record;
    try {
        const store = JSON.parse(window.NativeBridge?.singleLegRead?.() || '{}');
        record = store.quote_readiness?.by_index?.[ix];
    } catch (e) { return ''; }
    if (!record || record.decision_id !== plan.decision_id || record.instrument_key !== plan.instrument_key)
        return '<div class="sl-readiness" style="font-size:11px">Broker quote not requested</div>';
    const labels = { QUOTE_NOT_REQUESTED: 'Broker quote not requested', REQUEST_PENDING: 'Checking broker quote', QUOTE_VALIDATED: 'Broker quote checked',
        REQUEST_FAILED: 'Broker request failed', RESPONSE_REJECTED: 'Broker quote rejected',
        QUOTE_EXPIRED: 'Broker quote expired', REQUEST_INTERRUPTED: 'Quote check interrupted',
        SUPERSEDED: 'Proposal changed' };
    return `<div class="sl-readiness" style="font-size:11px">${iaEsc(labels[record.state] || record.state)}${record.reason ? ' · ' + iaEsc(record.reason) : ''} · fresh admission checks run at your tap</div>`;
}

function renderSingleLegTradeStatus(ix, bi) {
    let fr = null;
    try { fr = brainFreshnessStatus(bi); } catch (e) { fr = { fresh: false, reason: 'FRESHNESS_UNAVAILABLE' }; }
    const s = singleLegTradeState(ix, bi, { enabled: singleLegEnabled(), fresh: fr?.fresh === true, freshReason: fr?.reason });
    const p = s.plan;
    const ident = p && p.action
        ? `<div class="sl-ts-ident" style="font-size:11px">${p.action.startsWith('SELL') ? 'WAIT · excluded ' : ''}${iaEsc(p.action)} ${iaEsc(p.strike ?? 'strike n/a')}${iaEsc(p.option_type || '')} · ${p.instrument_key ? iaEsc(p.instrument_key) : 'instrument unavailable'}${p.contract?.expiry ? ' · exp ' + iaEsc(p.contract.expiry) : ''} · lot ${iaEsc(p.contract?.lot_size ?? 'n/a')}</div>` : '';
    const pilotReasons = {
        PAPER_PILOT_WAIT_FOR_STRONG: 'Waiting for a STRONG signal',
        PAPER_PILOT_60M_HOLD_UNAVAILABLE: 'A 60-minute hold cannot be completed within this market session',
        PAPER_PILOT_SESSION_CAP: 'Today’s managed pilot entry has been used',
        PAPER_PILOT_BUY_ONLY: 'The current proposal is outside the long-option pilot',
    };
    const why = s.reasons.length ? ` · ${iaEsc(s.reasons.map(r => pilotReasons[r] || r).join(', '))}` : '';
    const pend = (typeof SINGLE_LEG_PENDING === 'object' && SINGLE_LEG_PENDING) ? SINGLE_LEG_PENDING[ix] : null;
    const tappable = (s.state === 'ELIGIBLE' || s.state === 'AWAITING_BROKER_SNAPSHOT') && !!s.identity;
    const act = pend
        ? `<span class="sl-pending" data-request-id="${iaEsc(pend.request_id || '')}" style="font-size:11px;margin-left:4px">${pend.phase === 'OUTCOME_UNCONFIRMED' ? 'outcome not yet confirmed — still checking' : 'admission pending'} (${iaEsc(pend.phase)}${pend.reason === 'BRIDGE_UNAVAILABLE' ? ' · waiting for the app bridge' : ''})…${pend.recovered ? ' · recovered after restart' : ''}</span>`
        : tappable ? singleLegAdmitButton(ix, s.identity)
        : s.state === 'OFF' ? `<button class="sl-toggle" style="font-size:11px;margin-left:4px" onclick="setSingleLegEnabled(true)">Turn on</button>` : '';
    const col = s.state === 'ELIGIBLE' ? 'var(--accent)' : (s.state === 'BLOCKED' || s.state === 'RESULT_UNAVAILABLE') ? 'var(--warn)' : 'var(--text-muted)';
    const last = typeof singleLegOutcomeLine === 'function' ? singleLegOutcomeLine(ix) : '';
    return `<div class="sl-trade-status" data-index="${iaEsc(ix)}" data-sl-state="${s.state}" data-sl-reasons="${iaEsc(s.reasons.slice(0, 6).join(','))}" style="border:1px dashed var(--border);border-radius:6px;padding:6px 8px;margin:4px 0">
        <div style="font-size:12px"><b>${iaEsc(ix)} single-leg · Paper only:</b> <span style="color:${col}">${SL_TRADE_STATE_LABEL[s.state]}</span>${why}${act}</div>
        ${ident}${last}${typeof singleLegReadinessLine === 'function' ? singleLegReadinessLine(ix, p) : ''}${typeof singleLegHoldLine === 'function' ? singleLegHoldLine(p) : ''}
        <div style="font-size:10px;color:var(--text-muted)">Separate from the spread alternatives below · admission re-checked natively at tap · simulated Paper fill, no real orders</div>
    </div>`;
}

// Codex reply 20 Nov 2026: a saved single-leg request (pending or with its recovered outcome) is shown on the Trade
// tab for its index and request id in EVERY branch of renderWatchlist - market closed / not locked, stale or
// missing brain result, legacy page - not only when the authority rows render.  Display only: no admit action.
function singleLegOutcomeLine(ix) {
    const o = typeof singleLegLastOutcomes === 'function' ? singleLegLastOutcomes()[ix] : null;
    if (!o || !o.request_id) return '';
    const good = o.status === 'ADMITTED' || o.status === 'DUPLICATE_IGNORED';
    const why = [o.reason, ...(o.reasons || [])].filter((x, i, a) => x && a.indexOf(x) === i).join(', ');
    return `<div class="sl-last-outcome" data-index="${iaEsc(ix)}" data-request-id="${iaEsc(o.request_id)}" data-sl-outcome="${iaEsc(o.status)}" style="font-size:11px;color:${good ? 'var(--accent)' : 'var(--warn)'}">Last Paper request ${iaEsc(String(o.request_id).slice(0, 12))}: ${iaEsc(o.status)}${why ? ' · ' + iaEsc(why) : ''}${o.quote_requested === true ? ' · after quote request' : o.quote_requested === false ? ' · before any quote request' : ''}${o.recovered ? ' · recovered after restart' : ''}</div>`;
}
// Legacy requests can still be checked by ID. The active BNF row already shows its own status.
function renderSingleLegRecoveryBlock(branch) {
    try { if (typeof slTraceState === 'function') slTraceState().branch = String(branch || ''); } catch (e) { /* trace optional */ }
    const indices = branch === 'AUTHORITY' ? ['NF'] : ['NF', 'BNF'];
    const rows = indices.map(ix => {
        const pend = (typeof SINGLE_LEG_PENDING === 'object' && SINGLE_LEG_PENDING) ? SINGLE_LEG_PENDING[ix] : null;
        if (pend && pend.request_id) {
            return `<div class="sl-recovery" data-index="${iaEsc(ix)}" data-request-id="${iaEsc(pend.request_id)}" data-sl-recovery="PENDING" style="font-size:12px"><b>${ix === 'NF' ? 'Legacy NF' : 'BNF'} single-leg Paper request ${iaEsc(String(pend.request_id).slice(0, 12))}:</b> <span class="sl-pending">${pend.phase === 'OUTCOME_UNCONFIRMED' ? 'outcome not yet confirmed — still checking' : 'admission pending'} (${iaEsc(pend.phase || 'PENDING')}${pend.reason === 'BRIDGE_UNAVAILABLE' ? ' · waiting for the app bridge' : ''})…</span>${pend.recovered ? ' · recovered after restart' : ''}</div>`;
        }
        const line = singleLegOutcomeLine(ix);
        return line ? `<div class="sl-recovery" data-index="${iaEsc(ix)}" data-sl-recovery="OUTCOME"><b style="font-size:12px">${ix === 'NF' ? 'Legacy NF' : 'BNF'} single-leg Paper</b>${line}</div>` : '';
    }).filter(Boolean);
    if (!rows.length) return '';
    return `<div class="sl-recovery-block" data-sl-branch="${iaEsc(branch || '')}" style="border:1px dashed var(--border);border-radius:6px;padding:6px 8px;margin:4px 0">${rows.join('')}<div style="font-size:10px;color:var(--text-muted)">Saved Paper request status · checked by request id only, never resubmitted · no real orders</div></div>`;
}
// ── Codex reply 20 Nov 2026: compact on-device single-leg Trade trace (page side) ───────────────────────────────
// Records go to NativeBridge.singleLegTraceAppend (bounded, allow-listed native store exported as the session
// evidence part `single_leg_trace`).  Before the bridge is ready they wait in a small bounded queue.  RENDER records
// are deduplicated per index while the displayed identity, state and reasons stay the same.
// trade_visible is true only while the Trade tab is active AND the page is visible.  No capital amount, credential,
// account detail or quote body is ever put in a record.
function slTraceState() {
    const g = globalThis;
    if (!g.__slTraceState) g.__slTraceState = { queue: [], lastRender: {}, lastConfig: '', branch: '', queueDropped: 0 };
    return g.__slTraceState;
}
function slTradeVisible() {
    try { return STATE.activeTab === 'strategies' && document.visibilityState === 'visible'; } catch (e) { return false; }
}
function flushSingleLegTrace() {
    const st = slTraceState();
    try {
        const bridge = window.NativeBridge;
        if (typeof bridge?.singleLegTraceAppend !== 'function') return false;
        const append = record => JSON.parse(bridge.singleLegTraceAppend(JSON.stringify(record)))?.ok === true;
        if (st.queueDropped) {
            if (!append({ kind: 'PAGE_QUEUE_LOSS', source: 'page', t_ms: Date.now(), dropped_count: st.queueDropped })) return false;
            st.queueDropped = 0;
        }
        while (st.queue.length) {
            if (!append(st.queue[0])) return false;
            st.queue.shift();
        }
        return true;
    } catch (e) {
        return false;
    }
}
function slTrace(kind, rec) {
    const st = slTraceState();
    const r = { kind, t_ms: Date.now(), source: 'page', ...rec };
    st.queue.push(r);
    if (st.queue.length > 60) {
        const render = st.queue.findIndex(record => record.kind === 'RENDER');
        st.queue.splice(render >= 0 ? render : 0, 1);
        st.queueDropped++;
    }
    return flushSingleLegTrace();
}
function slTraceConfig(origin) {
    let cap = null, enabled = null, sel = null, date = null;
    try { const c = JSON.parse(window.NativeBridge?.getSingleLegCapital?.() || 'null'); cap = c && c.status ? c.status === 'SET' : null; } catch (e) { cap = null; }
    try { enabled = typeof singleLegEnabled === 'function' ? singleLegEnabled() : null; } catch (e) { enabled = null; }
    try { sel = typeof getIndexSelector === 'function' ? getIndexSelector() : null; } catch (e) { sel = null; }
    try { date = typeof iaTodayIst === 'function' ? iaTodayIst() : null; } catch (e) { date = null; }
    const pwa = typeof M0_PWA_IDENTITY === 'object' ? `${M0_PWA_IDENTITY.version}/b${M0_PWA_IDENTITY.build}/v${M0_PWA_IDENTITY.app_js_v}` : null;
    const key = JSON.stringify([pwa, date, enabled, sel, cap]);
    const st = slTraceState();
    if (st.lastConfig === key) return false;
    st.lastConfig = key;
    return slTrace('CONFIG', { pwa, session_date: date, enabled, index_selector: sel, capital_set: cap, origin: String(origin || '') });
}
// Called after the Trade tab is (re)rendered and on display-state changes (tab switch, page visibility).
function slTraceObserveTrade(origin) {
    if (typeof document === 'undefined') return 0;
    try { flushSingleLegTrace(); slTraceConfig(origin); } catch (e) { /* trace optional */ }
    const st = slTraceState();
    const visible = slTradeVisible();
    let sel = 'BOTH';
    try { sel = getIndexSelector(); } catch (e) { sel = 'BOTH'; }
    const bi = (typeof bd === 'object' && bd) ? bd : {};
    let n = 0;
    for (const ix of ['BNF']) {
        const row = document.querySelector(`#watchlist .sl-trade-status[data-index="${ix}"]`);
        const btn = row ? row.querySelector('button.sl-admit') : null;
        const plan = (bi.single_leg_by_index || {})[ix] || null;
        const pend = (typeof SINGLE_LEG_PENDING === 'object' && SINGLE_LEG_PENDING) ? SINGLE_LEG_PENDING[ix] : null;
        const rec = { index: ix, trade_visible: visible, branch: st.branch || null,
            decision_id: (btn && btn.getAttribute('data-decision-id')) || plan?.decision_id || null,
            instrument_key: (btn && btn.getAttribute('data-instrument-key')) || plan?.instrument_key || null,
            row_state: row ? row.getAttribute('data-sl-state') : (sel !== 'BOTH' && sel !== ix ? 'NOT_SELECTED' : 'ROW_UNAVAILABLE'),
            action_exposed: !!btn, action: plan?.action || null, index_action: bi.by_index?.[ix]?.action?.value || null,
            reasons: row ? String(row.getAttribute('data-sl-reasons') || '').split(',').filter(Boolean) : [],
            pending_request_id: pend?.request_id || null, origin: String(origin || '') };
        if (!row) rec.reason = sel !== 'BOTH' && sel !== ix ? 'INDEX_NOT_SELECTED' : (st.branch || 'TRADE_ROW_NOT_RENDERED');
        const key = JSON.stringify([rec.decision_id, rec.instrument_key, rec.trade_visible, rec.row_state, rec.action_exposed,
            rec.branch, rec.reason, rec.reasons, rec.index_action, rec.pending_request_id]);
        if (st.lastRender[ix] === key) continue;
        st.lastRender[ix] = key;
        slTrace('RENDER', rec);
        n++;
    }
    return n;
}

function renderAuthorityWatchlist(bi) {
    const authorityBanner = !!(bi && bi.decision_authority && bi.decision_authority.entry_recommendation_admission_notification_management === 'bnf_paper_entry_v1') ? '<div class="brain-detail" style="font-size:11px;margin-bottom:6px">Evidence only — the index-direction output below is not a recommendation. The recommendation is the BNF card above. Manual Paper entry stays available.</div>' : '';
    const shown = ['BNF'];
    return authorityBanner + `<div class="section-note">Per-index policy alternatives · choose explicitly for Paper</div>` + shown.map(ix => {
        const d = bi.by_index?.[ix] || {};
        const cs = bi.candidates_by_index?.[ix] || [];
        return `<section class="ia-index-section" data-index="${iaEsc(ix)}"><h3>${iaEsc(ix)} · ${iaEsc(d.direction?.value || 'UNAVAILABLE')}</h3>
            <div class="section-note">${iaEsc(d.display || '')}</div>
            <div class="section-note">Action: ${iaEsc(d.action?.value || 'WAIT')} · ${iaEsc((d.action?.reasons || []).join(', '))}</div>
            ${renderSingleLegTradeStatus(ix, bi)}
            ${cs.length ? cs.map(renderAuthorityCandidateCard).join('') : '<div class="empty-state">No policy candidate for this index</div>'}
            </section>`;
    }).join('');
}

function renderAuthorityCandidateCard(cand) {
    // Authority candidates deliberately have no legacy LTP, probability, EV or rank.
    const esc = iaEsc;
    const money = x => typeof x === 'number' && Number.isFinite(x) ? '₹' + x.toFixed(2) : 'Unavailable';
    const dec = bd.by_index?.[cand.index] || {};
    const auth = paperObservationAuthorization(cand);
    const capacity = paperTradeCapacity(cand.index);
    const why = cand.entryEligibility?.reasons || [];
    const lotEvidence = cand.lotEvidence || {};
    const managedGate = bd.managed_policy?.[cand.index]?.gates?.find(g => g.candidate_id === cand.id);
    const lot = Number.isInteger(cand.lotSize) && cand.lotSize > 0 ? String(cand.lotSize) : 'Unavailable';
    const choose = indexStructureChoiceAvailable(cand, dec);
    const paperOpen = auth.allowed && capacity.available;
    const arg = x => esc(JSON.stringify(String(x || '')));
    const paperButton = !auth.allowed
        ? `<button class="btn-paper" disabled title="${esc(auth.reason)}">PAPER UNAVAILABLE</button>`
        : !capacity.available
        ? `<button class="btn-paper" disabled>PAPER FULL (${capacity.count}/${capacity.limit})</button>`
        : `<button class="btn-paper" onclick="takeTrade(${arg(cand.id)}, true)">Manual Paper <span class="ia-btn-count">${capacity.count}/${capacity.limit}</span></button>`;
    const chooseButton = !choose ? ''
        : paperOpen
        ? `<button class="ia-choose" onclick="chooseIndexStructureForPaper(${arg(cand.index)},${arg(dec.decision_id)},${arg(cand.id)})">Choose for Paper</button>`
        : `<button class="ia-choose" disabled title="${esc(!auth.allowed ? auth.reason : 'Paper slots full')}">Choose unavailable</button>`;
    // Compact card (Vivek, 4 Nov): summary row + compact grid + actions always visible; full legs/quotes,
    // evidence and notes behind an accessible tap-to-expand. Presentation only: same data, same gates.
    const legs = Array.isArray(cand.legs) ? cand.legs : [];
    const sells = legs.filter(l => String(l.action).toUpperCase() === 'SELL').length;
    const buys = legs.filter(l => String(l.action).toUpperCase() === 'BUY').length;
    const side = legs.length === 1 ? String(legs[0].action).toUpperCase()
        : `${legs.length}-leg · SELL ${sells} / BUY ${buys}`;
    const cost = cand.frictionCostStatus === 'OK' ? money(cand.frictionCost) : 'Unavailable';
    const verdict = cand.entryEligible === true ? 'Eligible' : 'Blocked';
    const miniV = (v, cls = '') => { const na = v === 'Unavailable'; const k = [cls, na ? 'ia-na' : ''].filter(Boolean).join(' '); return `<strong${k ? ` class="${k}"` : ''}>${v}</strong>`; };
    const detId = 'ia-det-' + String(cand.index || '') + '-' + String(cand.id || '').replace(/[^A-Za-z0-9_-]/g, '_');
    const expanded = typeof iaExpandedCards !== 'undefined' && iaExpandedCards.has(detId);
    const paperReason = !auth.allowed ? `Paper unavailable (${esc(auth.reason)})`
        : !capacity.available ? `Paper slots full (${capacity.count}/${capacity.limit})` : '';
    const typeName = friendlyType(cand.type);
    const name = legs.length === 1
        ? `${cand.index} ${legs[0].strike} ${legs[0].option_type} ${String(legs[0].action).toUpperCase()}`
        : `${cand.index} ${typeName}`;
    const legText = legs.length === 1 ? `Single leg ${String(legs[0].action).toUpperCase()}` : `SELL ${sells} / BUY ${buys}`;
    const expShort = (() => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(cand.expiry || '')); return m ? `${Number(m[3])} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(m[2]) - 1] || m[2]}` : String(cand.expiry || ''); })();
    const lotsText = Number.isInteger(cand.lots) && cand.lots > 0 ? ` · ${cand.lots} lot${cand.lots === 1 ? '' : 's'}` : '';
    const ev = typeof cand.ev === 'number' && Number.isFinite(cand.ev) && cand.authorityPolicyVersion !== 'index_direction_v1' ? cand.ev : null;
    const rightVal = ev != null ? `EV ${money(ev)}` : verdict;
    const rightCls = ev != null ? (ev >= 0 ? 'ia-pos' : 'ia-neg') : (verdict === 'Eligible' ? 'ia-pos' : 'ia-amber');
    const pop = typeof cand.pop === 'number' && Number.isFinite(cand.pop) ? cand.pop : null;
    const primaryButton = choose ? chooseButton : paperButton;
    return `<div class="candidate-card authority-candidate ia-compact ia-v2" data-index="${esc(cand.index)}">
        <div class="ia-card-head ia-r1"><h3 class="ia-name"><span class="ia-index">${esc(cand.index)}</span> ${esc(name.slice(String(cand.index).length + 1))}</h3><span class="ia-verdict ${rightCls}">${esc(rightVal)}</span></div>
        <div class="ia-r2"><span class="ia-side">${esc(legText)} · Exp ${esc(expShort)}${esc(lotsText)}</span><span class="ia-r2v">Cost ${cost}</span></div>
        <div class="ia-mini-grid ia-r3">
            <div><span>Max profit</span>${miniV(money(cand.maxProfit), 'ia-profit-v')}</div>
            <div><span>Max loss</span>${miniV(money(cand.maxLoss), 'ia-loss-v')}</div>
            ${pop != null ? `<div><span>POP</span>${miniV(esc((pop * (pop <= 1 ? 100 : 1)).toFixed(0) + '%'))}</div>` : `<div><span>Lot</span>${miniV(esc(lot))}</div>`}
        </div>
        <div class="ia-card-actions ia-ctl">
            ${primaryButton}
            <button type="button" class="ia-toggle" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${esc(detId)}" aria-label="${expanded ? 'Hide details' : 'Show details'}" onclick="toggleIaCardDetails(this)">${expanded ? '⌃' : '⌄'}</button>
        </div>
        ${paperReason ? `<div class="ia-action-reason" title="${choose ? 'Choose for Paper disabled: ' : ''}${paperReason}">${choose ? 'Choose for Paper disabled: ' : ''}${paperReason}</div>` : ''}
        <div class="ia-details" id="${esc(detId)}"${expanded ? '' : ' hidden'}>
        <div class="ia-sum-sub"><span class="ia-alternative">Policy alternative, not ranked</span></div>
        <div class="ia-leg-strip" aria-label="Option legs summary">${legs.map(l => `<span class="${String(l.action).toUpperCase() === 'SELL' ? 'ia-sell' : 'ia-buy'}">${esc(String(l.action).toUpperCase())} ${esc(l.strike)}${esc(l.option_type)}</span>`).join(' ')}</div>
        <div class="ia-expiry">Expiry ${esc(cand.expiry)}</div>
        <div class="ia-legs" aria-label="Option legs">${legs.map(l => `<div class="ia-leg">
            <span class="ia-leg-action ${String(l.action).toUpperCase() === 'SELL' ? 'ia-sell' : 'ia-buy'}">${esc(l.action)}</span>
            <strong>${esc(l.strike)} ${esc(l.option_type)}</strong>
            <span class="ia-quote">bid ${money(l.bid)} / ask ${money(l.ask)}</span>
        </div>`).join('')}</div>
        <div class="ia-metrics">
            <div class="ia-metric ia-profit"><span>Max profit:</span><strong>${money(cand.maxProfit)}</strong></div>
            <div class="ia-metric ia-loss"><span>Max loss:</span><strong>${money(cand.maxLoss)}</strong></div>
            <div class="ia-metric"><span>Lot:</span><strong>${esc(lot)}</strong></div>
            <div class="ia-metric"><span>Estimated costs:</span><strong>${cost}</strong></div>
        </div>
        <div class="ia-evidence">${lotEvidence.status === 'VERIFIED' ? 'broker contract + dated NSE table verified' : 'contract verification unavailable'}</div>
        ${(lotEvidence.reasons || []).length ? `<div class="ia-warning">Lot evidence: ${esc(lotEvidence.reasons.join(', '))}</div>` : ''}
        <div class="ia-admission ${cand.entryEligible === true ? 'ia-admission-ok' : 'ia-admission-blocked'}">${cand.entryEligible === true ? 'Construction checks passed; admission still requires current checks and your choice.' : 'Entry blocked: ' + esc(why.join(', ') || cand.constructionReason || 'checks unavailable')}</div>
        ${managedGate && !managedGate.admit ? `<div class="ia-warning">Managed admission blocked: ${esc((managedGate.reasons || []).join(', ') || 'current checks not passed')}</div>` : ''}
        ${!auth.allowed ? `<div class="ia-warning">Manual Paper unavailable: ${esc(auth.reason)}</div>` : ''}
        ${auth.allowed ? `<div class="ia-action-note">Manual Paper ${auth.analysis_only ? 'analysis' : 'test'} · ${capacity.count}/${capacity.limit} open</div>` : ''}
        ${choose ? `<div class="ia-card-actions ia-details-actions">${paperButton}</div>` : ''}
        <div class="ia-card-details">
            <div>Broker margin: unavailable in this candidate</div>
            <div>Bid/ask snapshot for analysis. Costs are estimates; fills and profit are not guaranteed.</div>
            ${auth.allowed ? '<div>Manual Paper records simulated bid/ask entry prices; it does not authorize managed or broker execution.</div>' : ''}
        </div>
        </div>
    </div>`;
}

/** Compact authority card expand state (presentation only; survives re-render within the session). */
const iaExpandedCards = new Set();
function toggleIaCardDetails(btn) {
    const id = btn?.getAttribute?.('aria-controls');
    const panel = id ? document.getElementById(id) : null;
    if (!panel) return false;
    const open = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) { panel.removeAttribute('hidden'); iaExpandedCards.add(id); } else { panel.setAttribute('hidden', ''); iaExpandedCards.delete(id); }
    btn.textContent = open ? '⌃' : '⌄';
    btn.setAttribute('aria-label', open ? 'Hide details' : 'Show details');
    return open;
}

function renderCandidateCard(cand, atm, rank) {
    if (cand.authorityPolicyVersion === 'index_direction_v1') return renderAuthorityCandidateCard(cand);
    const forces = cand.forces || { f1: 0, f2: 0, f3: 0, aligned: 0 };
    const dots = alignmentDots(forces.aligned);
    const backendBlocked = cand.directionSafe === false || cand.entryAction === 'BLOCKED' || cand.blocked === true;
    const is4Leg = candidateLegCount(cand) === 4;
    const otmDist = Math.abs(cand.sellStrike - atm);
    const otmLabel = otmDist < 50 ? 'ATM' : 'OTM';
    const premLabel = cand.isCredit ? 'Net Credit' : 'Net Debit';
    const execReady = cand.executionReadiness || {};
    const execGate = execReady.gate || cand.executionGate || 'WAIT';
    const backendExecOk = execReady.ready === true || cand.executionReady === true;
    const entryEligible = cand.entryEligible === true;
    const finalAuthorization = finalEntryAuthorization(cand);
    const finalEntryAllowed = finalAuthorization.allowed;
    const paperAuthorization = paperObservationAuthorization(cand);
    const paperAnalysisAuth = paperAnalysisAuthorization(cand);
    const paperAnalysisNote = (!finalEntryAllowed)
        ? (paperAnalysisAuth.reason
            ? `PAPER ANALYSIS (brain): ${paperAnalysisAuth.reason}`
            : 'PAPER ANALYSIS — experimental lane; Real remains blocked')
        : '';
    const paperCapacity = paperTradeCapacity(cand.index);
    const paperVetoes = paperTestVetoes(cand, finalAuthorization);
    const paperVetoTitle = paperVetoes.current_veto_reasons.length
        ? paperVetoes.current_veto_reasons.join(' | ')
        : 'No current final-entry veto. Paper TEST still records its provenance.';
    const entryEligibility = cand.entryEligibility || {};
    const entryReasons = Array.isArray(entryEligibility.reasons) ? entryEligibility.reasons : [];
    const researchRank = Number.isFinite(Number(cand.pc2PaperResearchRank))
        ? Number(cand.pc2PaperResearchRank) : null;
    const entryRank = Number.isFinite(Number(cand.pc2PaperRank))
        ? Number(cand.pc2PaperRank) : null;
    const familyTier = cand.varsityTier === 'PRIMARY' ? 'Family fit: PRIMARY' : 'Family fit: ALLOWED';
    const execOk = backendExecOk && entryEligible && finalEntryAllowed;
    const execReasons = [
        ...(Array.isArray(execReady.reasons) ? execReady.reasons : []),
        ...entryReasons,
        ...(!finalEntryAllowed ? [finalAuthorization.reason] : []),
    ];
    const execMode = execReady.mode || 'paper';
    const rrValue = (typeof cand.maxProfit === 'number' && typeof cand.maxLoss === 'number' && cand.maxLoss > 0)
        ? cand.maxProfit / cand.maxLoss
        : null;
    const premiumEdge = Number.isFinite(Number(cand.premiumEdge)) ? Number(cand.premiumEdge)
        : (Number.isFinite(Number(cand.ev)) ? Number(cand.ev) : null);
    const weakEconomicsReasons = [];
    if (cand.isCredit && premiumEdge != null && premiumEdge <= 0) weakEconomicsReasons.push('premium edge <= 0');
    if (cand.isCredit && rrValue != null && rrValue < 0.10) weakEconomicsReasons.push(`R:R ${rrValue.toFixed(2)} < 0.10`);
    const weakEconomics = cand.isCredit && weakEconomicsReasons.length > 0;
    const economicallyStrong = !weakEconomics;
    const marginInfo = marginDisplay(cand);
    const evCapitalBase = marginInfo.source === 'UPSTOX' ? marginInfo.value : peakCash(cand);
    const alignLabel = backendBlocked ? '⛔ BLOCKED BY BRAIN' :
        !finalEntryAllowed ? '🟡 MONITOR — FINAL VERDICT' :
        !entryEligible ? '🟡 MONITOR — NO ENTRY EDGE' :
        forces.aligned === 3 && economicallyStrong ? '🟢 ALIGNED — Entry Ready' :
        forces.aligned === 3 ? '🟡 STRUCTURE OK — Review Edge' :
        forces.aligned === 2 ? '🟡 CONDITIONAL' : '⚫ WATCHING';
    const alignClass = backendBlocked ? 'align-1' :
        forces.aligned === 3 && economicallyStrong ? 'align-3' :
        forces.aligned >= 2 ? 'align-2' : 'align-1';
    const execBadgeBg = execOk && economicallyStrong ? '#2E7D32' : '#6B7280';
    const execBadgeText = execOk && economicallyStrong ? 'READY' : 'MONITOR';
    const execDisplayGate = execOk && economicallyStrong ? execGate : 'MONITOR';

    // Legs — execution order: BUY protection first, then SELL credit (Indian margin rule)
    let legsText = '';
    if (is4Leg) {
        // IC/IB: numbered execution order — BUY before SELL on each side
        legsText = `<span style="opacity:0.5">①</span> BUY ${cand.buyStrike} ${cand.buyType} @₹${cand.buyLTP?.toFixed(1)} <span style="opacity:0.5">(protection)</span><br>` +
            `<span style="opacity:0.5">②</span> SELL ${cand.sellStrike} ${cand.sellType} (${otmLabel}) @₹${cand.sellLTP?.toFixed(1)} <span style="opacity:0.5">(credit)</span><br>` +
            `<span style="opacity:0.5">③</span> BUY ${cand.buyStrike2} ${cand.buyType2} @₹${cand.buyLTP2?.toFixed(1)} <span style="opacity:0.5">(protection)</span><br>` +
            `<span style="opacity:0.5">④</span> SELL ${cand.sellStrike2} ${cand.sellType2} @₹${cand.sellLTP2?.toFixed(1)} <span style="opacity:0.5">(credit)</span>`;
    } else if (cand.isCredit) {
        // Credit 2-leg: BUY protection first, then SELL credit
        legsText = `<span style="opacity:0.5">①</span> BUY ${cand.buyStrike} ${cand.buyType} (${otmLabel}) @₹${cand.buyLTP?.toFixed(1)} <span style="opacity:0.5">(protection)</span><br>` +
            `<span style="opacity:0.5">②</span> SELL ${cand.sellStrike} ${cand.sellType} (${otmLabel}) @₹${cand.sellLTP?.toFixed(1)} <span style="opacity:0.5">(credit)</span>`;
    } else {
        // Debit 2-leg: BUY main leg first, SELL hedge
        legsText = `<span style="opacity:0.5">①</span> BUY ${cand.buyStrike} ${cand.buyType} (${otmLabel}) @₹${cand.buyLTP?.toFixed(1)}<br>` +
            `<span style="opacity:0.5">②</span> SELL ${cand.sellStrike} ${cand.sellType} (${otmLabel}) @₹${cand.sellLTP?.toFixed(1)}`;
    }

    // VIX trend badge for IC/IB candidates
    let vixTrendBadge = '';
    if ((cand.type === 'IRON_BUTTERFLY' || cand.type === 'IRON_CONDOR') && STATE.pollHistory?.length >= 3) {
        const recentPolls = STATE.pollHistory.slice(-3);
        const vixTrend = (recentPolls[recentPolls.length-1]?.vix || 0) - (recentPolls[0]?.vix || 0);
        if (vixTrend >= 0.5) {
            vixTrendBadge = `<span style="background:var(--warn);color:#000;font-size:9px;padding:1px 4px;border-radius:3px;margin-left:4px">🌡️ VIX↑${vixTrend.toFixed(1)}</span>`;
        }
    }

    return `
    <div class="v1-card ${alignClass}" data-id="${cand.id}">
        <div class="v1-header">
            <div>
                <span class="v1-type">${friendlyType(cand.type)}</span>
                <span class="v1-tier">${dots}</span>
                ${cand.wallTag ? `<span class="v1-wall-tag">${cand.wallTag}</span>` : ''}
                ${cand.gammaTag ? `<span class="v1-gamma-tag">${cand.gammaTag}</span>` : ''}
                ${(cand.type === 'IRON_BUTTERFLY' || cand.type === 'IRON_CONDOR') && cand.tDTE <= 1 ? `<span style="background:#D32F2F;color:#fff;font-size:9px;padding:1px 4px;border-radius:3px;margin-left:4px">⏱ EXIT TODAY</span>` : ''}
                ${vixTrendBadge}
            </div>
            <span class="v1-rank">${cand._posMatch ? '<span style="background:#7B2FC4;color:#fff;font-size:8px;padding:1px 4px;border-radius:3px;margin-right:4px">📌+⚡</span>' : cand._posOnly ? '<span style="background:#7B2FC4;color:#fff;font-size:8px;padding:1px 4px;border-radius:3px;margin-right:4px">⚡ TMR</span>' : ''}${rank === 1 && cand.brainScore > 0 ? '🧠 ' : ''}#${rank || ''}</span>
        </div>
        <div class="v1-sub">${cand.index} · ${cand.expiry || '--'} · DTE ${cand.tDTE == null || cand.tDTE === '' ? '--' : cand.tDTE}T${researchRank != null ? ` · Research #${researchRank}` : ''}${entryEligible && entryRank != null ? ` · Entry #${entryRank}` : ''}${cand.brainScore ? ` · <span style="color:${cand.brainScore > 0 ? 'var(--green)' : cand.brainScore < 0 ? 'var(--danger)' : 'var(--text-muted)'};font-weight:600">🧠${cand.brainScore > 0 ? '+' : ''}${cand.brainScore.toFixed(2)}</span>` : ''}</div>
        <div class="v1-legs">${legsText}</div>
        <div class="v1-prem">${premLabel} ₹${cand.netPremium}/share · W:${cand.width}</div>
        ${(() => {
            if (cand.beUpper && cand.beLower) {
                const lp = latestPollData();
                const spot = cand.index === 'BNF' ? lp?.bnfSpot : lp?.nfSpot;
                const upperCush = spot ? Math.round(cand.beUpper - spot) : null;
                const lowerCush = spot ? Math.round(spot - cand.beLower) : null;
                const cushStr = (upperCush != null && lowerCush != null)
                    ? ` <span style="color:var(--text-muted);font-size:9px">(↑${upperCush}pts / ↓${lowerCush}pts)</span>` : '';
                return `<div style="font-size:10px;color:var(--text-muted);margin-top:2px">BE: <span style="color:var(--accent);font-weight:600">${localeNumberOrFallback(cand.beLower)} ↔ ${localeNumberOrFallback(cand.beUpper)}</span>${cushStr}</div>`;
            } else if (cand.beUpper) {
                const lp = latestPollData();
                const spot = cand.index === 'BNF' ? lp?.bnfSpot : lp?.nfSpot;
                const cush = spot ? Math.round(cand.beUpper - spot) : null;
                return `<div style="font-size:10px;color:var(--text-muted);margin-top:2px">BE: <span style="color:var(--accent);font-weight:600">${localeNumberOrFallback(cand.beUpper)}</span>${cush != null ? ` <span style="color:var(--text-muted);font-size:9px">(${cush}pts buffer)</span>` : ''}</div>`;
            } else if (cand.beLower) {
                const lp = latestPollData();
                const spot = cand.index === 'BNF' ? lp?.bnfSpot : lp?.nfSpot;
                const cush = spot ? Math.round(spot - cand.beLower) : null;
                return `<div style="font-size:10px;color:var(--text-muted);margin-top:2px">BE: <span style="color:var(--accent);font-weight:600">${localeNumberOrFallback(cand.beLower)}</span>${cush != null ? ` <span style="color:var(--text-muted);font-size:9px">(${cush}pts buffer)</span>` : ''}</div>`;
            }
            return '';
        })()}
        ${cand.sigmaOTM ? `<div style="font-size:10px;padding:2px 8px;color:${cand.sigmaOTM >= 0.5 && cand.sigmaOTM <= 0.8 ? (economicallyStrong ? 'var(--green)' : 'var(--warn)') : cand.sigmaOTM < 0.5 ? 'var(--danger)' : 'var(--warn)'}">Strike: ${cand.sigmaOTM}σ OTM ${cand.sigmaOTM >= 0.5 && cand.sigmaOTM <= 0.8 ? (economicallyStrong ? '● SWEET SPOT' : '● structure ok, edge weak') : cand.sigmaOTM > 0.8 ? '● thin credit zone' : '● too close'}</div>` : ''}
        ${renderBrainForCandidate(cand.id)}
        ${experimentalKellyAdvisoryReadout(cand)}

        <div class="v1-metrics">
            <div class="v1-metric"><span class="v1-label">Max Profit</span><span class="v1-val green">₹${localeNumberOrFallback(cand.maxProfit)}${cand.realisticMaxProfit ? ` <span style="font-size:9px;color:var(--text-muted)">(actual ~₹${localeNumberOrFallback(cand.realisticMaxProfit)})</span>` : cand.intradayTheta && cand.tDTE > 2 ? ` <span style="font-size:9px;color:var(--text-muted)">(Θ ₹${localeNumberOrFallback(cand.intradayTheta)}/day)</span>` : ''}</span></div>
            <div class="v1-metric"><span class="v1-label">Max Loss</span><span class="v1-val red">₹${localeNumberOrFallback(cand.maxLoss)}</span></div>
            <div class="v1-metric"><span class="v1-label">R:R</span><span class="v1-val">${cand.riskReward || '--'}</span></div>
            ${cand.rawProbProfit && cand.rawProbProfit !== cand.probProfit ? `<div class="v1-metric"><span class="v1-label">P(Range)</span><span class="v1-val">${(cand.rawProbProfit * 100).toFixed(1)}%</span></div>` : ''}
            <div class="v1-metric"><span class="v1-label">P(Profit)</span><span class="v1-val${cand.upstoxPop && Math.abs(cand.probProfit * 100 - cand.upstoxPop) > 20 ? '" style="color:var(--danger)' : ''}">${(cand.probProfit * 100).toFixed(1)}%${cand.upstoxPop ? ` <span style="font-size:9px;color:var(--text-muted)">(UPX:${cand.upstoxPop.toFixed(0)}%)</span>` : ''}</span></div>
            ${CALIBRATION.win_rates[cand.type] && CALIBRATION.win_rates[cand.type].total > 0 ? `<div class="v1-metric"><span class="v1-label">Track Record</span><span class="v1-val" style="color:${CALIBRATION.win_rates[cand.type].rate >= 0.7 ? 'var(--green)' : CALIBRATION.win_rates[cand.type].rate >= 0.4 ? 'var(--warn)' : 'var(--danger)'}">${CALIBRATION.win_rates[cand.type].verdict} ${CALIBRATION.win_rates[cand.type].wins}/${CALIBRATION.win_rates[cand.type].total} (${(CALIBRATION.win_rates[cand.type].rate * 100).toFixed(0)}%)</span></div>` : ''}
        </div>

        <div class="v1-target">🎯 Target: ₹${localeNumberOrFallback(cand.targetProfit)} | 🔴 SL: ₹${localeNumberOrFallback(cand.stopLoss)}${cand.intradayTheta && (cand.type === 'IRON_CONDOR' || cand.type === 'IRON_BUTTERFLY') ? ' <span style="font-size:9px;color:var(--text-muted)">(intraday Θ)</span>' : ''}</div>
        ${cand.estCost ? `<div class="v1-cost" style="font-size:10px;color:${cand.costWarning ? 'var(--danger)' : 'var(--text-muted)'};padding:2px 0">${cand.costWarning ? '⚠️' : '💸'} Est. cost: ₹${localeNumberOrFallback(cand.estCost)} (${cand.estCostPct}% of max) · Net after costs: ₹${localeNumberOrFallback(cand.netMaxProfitAfterFriction ?? cand.spreadNetMaxProfit ?? 0)}</div>` : ''}

        <div class="v1-forces">
            ${forceIcon(forces.f1)}Δ ${forceIcon(forces.f2)}Θ ${forceIcon(forces.f3)}IV · <span style="color:var(--text-muted)">${familyTier}</span>${cand.wallTag ? ' 🛡️' : ''}${cand.gammaTag ? ` <span style="color:var(--danger)">${cand.gammaTag}</span>` : ''}
        </div>
        <div class="v1-footer">
            💰 BUY first ₹${localeNumberOrFallback(peakCash(cand))} → Margin: ₹${localeNumberOrFallback(marginInfo.value)}${marginInfo.label}
            · EV/₹1K ${marginInfo.source === 'UPSTOX' ? 'margin' : 'cash'}: ₹${(cand.ev / (evCapitalBase / 1000 || 1)).toFixed(0)}
        </div>
        ${weakEconomics ? `<div style="font-size:10px;color:var(--warn);margin-top:4px">⚠️ Economics weak: ${weakEconomicsReasons.join(' · ')}</div>` : ''}
        <div style="font-size:10px;margin-top:4px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span style="background:${execBadgeBg};color:#fff;border-radius:4px;padding:2px 7px;font-weight:600">EXEC ${execBadgeText}</span>
            <span style="color:var(--text-muted)">Mode: ${String(execMode).toUpperCase()} · Gate: ${execDisplayGate}</span>
            ${execReasons.length ? `<span style="color:var(--warn)">(${execReasons.join(' | ')})</span>` : ''}
        </div>

        <div class="v1-align ${alignClass}">${alignLabel}</div>
        <div class="v1-trade-btns">
            ${forces.aligned >= 2 ? (() => {
                // b116: ML badge + REAL TRADE button (only when forces aligned >= 2)
                const mlAction = cand.mlAction || '';
                const mlColor = mlAction === 'TAKE' ? '#388E3C'
                    : mlAction === 'WATCH' ? '#F57C00'
                    : mlAction === 'BLOCKED' ? '#7B2FC4'
                    : mlAction === 'UNSURE' ? '#607D8B'
                    : '#D32F2F';
                const decisionSource = cand.decisionSource || cand.decision_source || '';
                const sourceLabel = decisionSource === 'ML_UNSURE_FALLBACK' ? 'Source: brain fallback'
                    : decisionSource === 'ML_ADVISORY' ? 'Source: brain + ML advisory'
                    : decisionSource ? `Source: ${decisionSource}` : '';
                const mlBadge = cand.p_ml != null
                    ? `<div style="font-size:10px;margin-bottom:4px;display:flex;align-items:center;gap:6px">
                           <span style="background:${mlColor};color:#fff;border-radius:4px;padding:2px 7px;font-weight:600">
                               ML ${Math.round((cand.p_ml||0)*100)}% ${mlAction}${cand.mlOodFlag ? ' ⚠️' : (cand.mlOod ? ' ⚠️' : '')}
                           </span>
                           ${cand.mlRegime ? `<span style="font-size:9px;color:var(--text-muted)">${cand.mlRegime}</span>` : ''}
                           ${cand.mlEdge != null ? `<span style="font-size:9px;color:${cand.mlEdge>=0?'var(--green)':'var(--danger)'}">${cand.mlEdge>=0?'+':''}${(cand.mlEdge*100).toFixed(0)}% edge</span>` : ''}
                       </div>
                       ${sourceLabel ? `<div style="font-size:9px;color:var(--text-muted);margin-bottom:4px">${sourceLabel}</div>` : ''}
                       ${cand.mlUnsureReason?.length ? `<div style="font-size:9px;color:var(--warn);margin-bottom:4px">ML unsure: ${cand.mlUnsureReason[0]}</div>` : ''}
                       ${cand.mlOodWarn?.length ? `<div style="font-size:9px;color:var(--danger);margin-bottom:4px">⚠️ ${cand.mlOodWarn[0]}</div>` : ''}`
                    : '';
                const execModeLower = String(execMode || 'paper').toLowerCase();
                const execGateRequired = execModeLower === 'sandbox' || execModeLower === 'live';
                const execBlocked = execGateRequired && !execOk;
                const execReasonText = execReasons.length ? execReasons.join(' | ') : 'Execution readiness checks not passed';
                const oodWarnText = (cand.mlOodWarn || []).join(' | ') || 'ML warning: low confidence / out-of-distribution scenario';
                const oodTitle = cand.mlOodBlocked === true || cand.mlOodFlag === true || cand.mlOod === true
                    ? ` title="${oodWarnText}"`
                    : '';
                const weakEconomicsText = weakEconomicsReasons.length ? weakEconomicsReasons.join(' | ') : 'Economics weak';
                const entryBlockedText = entryReasons.length ? entryReasons.join(' | ') : 'Candidate did not pass backend entry eligibility';
                const finalBlockedText = finalAuthorization.reason || 'Final brain verdict does not authorize this candidate';
                const realBtn = execModeLower === 'paper'
                    ? `<button class="btn-take" disabled style="opacity:0.55;cursor:not-allowed;background:#6B7280" title="Paper mode is active. Real and broker trading are disabled.">🔒 REAL TRADE DISABLED</button>`
                    : !finalEntryAllowed
                    ? `<button class="btn-take" disabled style="opacity:0.55;cursor:not-allowed;background:#6B7280" title="${finalBlockedText}">⛔ VERDICT WAIT</button>`
                    : execBlocked
                    ? `<button class="btn-take" disabled style="opacity:0.45;cursor:not-allowed;background:#B45309" title="${execReasonText}">⏳ EXEC WAIT</button>`
                    : !entryEligible
                    ? `<button class="btn-take" disabled style="opacity:0.55;cursor:not-allowed;background:#6B7280" title="${entryBlockedText}">⚠️ MONITOR ONLY</button>`
                    : weakEconomics
                    ? `<button class="btn-take" disabled style="opacity:0.55;cursor:not-allowed;background:#6B7280" title="${weakEconomicsText}">⚠️ REVIEW EDGE</button>`
                    : execModeLower === 'sandbox'
                    ? `<button class="btn-take" onclick="previewSandboxOrder('${cand.id}')"${oodTitle}>🧪 SANDBOX BUILD${cand.costWarning ? ' ⚠️' : ''}${cand.mlOodBlocked || cand.mlOodFlag || cand.mlOod ? ' ⚠️' : ''}</button>`
                    : `<button class="btn-take" onclick="takeTrade('${cand.id}', false)"${oodTitle}>📌 REAL TRADE${cand.costWarning ? ' ⚠️' : ''}${cand.mlOodBlocked || cand.mlOodFlag || cand.mlOod ? ' ⚠️' : ''}</button>`;
                return mlBadge + realBtn;
            })() : `<button disabled style="opacity:0.4;cursor:not-allowed;flex:1;padding:8px;border:none;border-radius:6px;background:var(--surface);color:var(--text-muted);font-size:12px">⚫ WATCHING</button>`}
            ${(!finalEntryAllowed
                ? (!paperAuthorization.allowed
                    ? `<button class="btn-paper" disabled style="opacity:0.45;cursor:not-allowed" title="${paperAuthorization.reason}">📋 PAPER UNAVAILABLE</button>`
                    : !paperCapacity.available
                    ? `<button class="btn-paper" disabled style="opacity:0.55;cursor:not-allowed" title="Paper capacity is ${paperCapacity.count}/${paperCapacity.limit}. Close one active paper position first.">📋 PAPER FULL (${paperCapacity.count}/${paperCapacity.limit})</button>`
                    : `<button class="btn-paper" onclick="takeTrade('${cand.id}', true)" title="${paperVetoTitle}${paperAnalysisNote ? ' | ' + paperAnalysisNote : ''}">📋 PAPER ANALYSIS (${paperCapacity.count}/${paperCapacity.limit})</button>`)
                : (!paperAuthorization.allowed
                ? `<button class="btn-paper" disabled style="opacity:0.45;cursor:not-allowed" title="${paperAuthorization.reason}">📋 PAPER UNAVAILABLE</button>`
                : !paperCapacity.available
                ? `<button class="btn-paper" disabled style="opacity:0.55;cursor:not-allowed" title="Paper TEST capacity is ${paperCapacity.count}/${paperCapacity.limit}. Close one active paper position first.">📋 PAPER FULL (${paperCapacity.count}/${paperCapacity.limit})</button>`
                : `<button class="btn-paper" onclick="takeTrade('${cand.id}', true)" title="${paperVetoTitle}">📋 ${paperAuthorization.analysis_only ? 'PAPER ANALYSIS' : 'PAPER TEST'} (${paperCapacity.count}/${paperCapacity.limit})</button>`))}
        </div>
    </div>`;
}

// ═══ TRADE CARD — shared renderer for real + paper positions ═══
function renderTradeCard(t, isPaper) {
    if (isPaper) t = withValidatedExtrema(t, readValidatedExtrema([t])[String(t.id)]);
    rememberRenderedOpenTrade(t);
    const forces = t.forces || {
        f1: t.force_f1 || 0, f2: t.force_f2 || 0, f3: t.force_f3 || 0,
        aligned: t.force_alignment || 0
    };
    const paperPnl = isPaper ? buildPaperPnlBreakdown(t) : null;
    const headlinePnl = isPaper ? paperPnl.netIfClosedNow : currentPnlValue(t);
    const headlinePnlNum = asFiniteNumber(headlinePnl);
    const pnlClass = headlinePnlNum === null ? '' : (headlinePnlNum >= 0 ? 'pnl-pos' : 'pnl-neg');
    const dots = alignmentDots(forces.aligned);

    const ci = t.controlIndex;
    const livePosition = bd.position_live?.[String(t.id)] || {};
    const valuationQuality = t.valuation_quality || t.valuationQuality || livePosition.valuation_quality || 'unknown';
    const positionMarkState = String(t.position_mark_state || '').toUpperCase();
    const positionMarkTime = formatPositionMarkTime(t.position_mark_timestamp);
    const positionMarkSource = t.position_mark_source || '';
    const legsRequired = t.legs_required ?? livePosition.legs_required ?? null;
    const legsQuoted = t.legs_quoted ?? livePosition.legs_quoted ?? null;
    const fallbackLegs = t.legs_intrinsic_fallback ?? livePosition.legs_intrinsic_fallback ?? null;
    const lotAssumed = t.lot_size_assumed ?? livePosition.lot_size_assumed ?? false;
    const controlMeta = t.controlIndexMeta || t.control_index_meta || bd.positions?.[String(t.id)]?.controlIndexMeta || {};
    const signalPct = controlMeta.signal_completeness_pct ?? null;
    const dataDegraded = valuationQuality !== 'unknown' && valuationQuality !== 'full';
    const markLabel = positionMarkState === 'LIVE_FULL'
        ? 'P1 VALIDATED'
        : positionMarkState === 'STALE_LAST_VALID'
        ? 'STALE LAST VALID'
        : String(valuationQuality).toUpperCase();
    const markTrustUntrusted = String(t.position_mark_trust_state || '').toUpperCase() === 'UNTRUSTED';
    const markTrustNote = markTrustUntrusted
        ? ` · MARK UNTRUSTED${t.position_mark_trust_cause ? ` (${t.position_mark_trust_cause})` : ''} · stop/target unavailable — review position`
        : '';
    const markSourceLine = (positionMarkState
        ? ` · ${positionMarkState === 'STALE_LAST_VALID' ? 'last validated' : 'validated'} ${positionMarkTime}${positionMarkSource ? ` · ${positionMarkSource}` : ''}${positionMarkState === 'STALE_LAST_VALID' ? ' · display only; fresh quote required to close' : ''}`
        : '') + markTrustNote;
    let ciColor = 'var(--text-muted)', ciLabel = 'Calculating...';
    if (ci !== null && ci !== undefined) {
        ciColor = ci > 20 ? 'var(--green)' : ci < -20 ? 'var(--danger)' : 'var(--warn)';
        ciLabel = ci > 30 ? 'You in control' : ci > 0 ? 'Slight advantage' : ci > -30 ? 'Opponent gaining' : 'Opponent in control';
    }
    const ciPct = ci !== null && ci !== undefined ? Math.max(0, Math.min(100, (ci + 100) / 2)) : 50;
    const cardBorderColor = ci !== null && ci !== undefined ? (ci > 20 ? 'var(--green)' : ci < -20 ? 'var(--danger)' : 'var(--warn)') : 'var(--border)';

    const icon = isPaper ? '📋' : '📌';
    const paperClass = isPaper ? ' paper-card' : '';
    const tradeIdArg = jsArg(t.id);
    const closeHandler = (reason) => `closeTrade(${tradeIdArg}, ${jsArg(reason)})`;
    const closeBusy = isPaper && String(STATE._paperCloseQuoteBusyTradeId || '') === String(t.id);
    const holdingMeta = deriveHoldingHorizon(t);
    const modeTag = isEvRuleBTrade(t)
        ? `<span class="mode-tag mode-swing">EXPERIMENT · ${ev12Escape(ev12PlannedExitLabel(t))}</span>`
        : (t.trade_mode ? `<span class="mode-tag mode-${t.trade_mode}">${t.trade_mode.toUpperCase()}</span>` : '');
    const horizonTag = holdingMeta.holding_horizon ? `<span class="mode-tag mode-horizon" title="${holdingMeta.data_quality_note || 'Analytical holding horizon (IST)'}">${holdingMeta.holding_horizon}</span>` : '';
    // No Paper-vs-teacher pooling path is active here. Show horizon and warning,
    // but do not claim a comparison filter was applied.
    const horizonNote = holdingMeta.intraday_carried_beyond_session ? `<div style="color:var(--warn);font-size:12px;margin-top:4px;">Data-quality warning: intraday mode but held beyond entry session (${holdingMeta.holding_horizon}). No Paper-vs-teacher pooling path is active.</div>` : '';
    const savedMargin = realMarginValue(t);
    const savedMarginLine = savedMargin
        ? `<div style="font-size:10px;color:var(--text-muted);margin-top:-2px;margin-bottom:4px">Upstox margin: ₹${localeNumberOrFallback(savedMargin, 'unavailable', { round: true })} <span style="color:var(--green)">(final)</span></div>`
        : '';
    // Entry time + elapsed
    const entryTime = t.entry_date ? new Date(t.entry_date).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true }) : '--';
    const entryDateShort = t.entry_date ? new Date(t.entry_date).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' }) : '';
    let elapsed = '';
    if (t.entry_date) {
        const mins = Math.floor((Date.now() - new Date(t.entry_date).getTime()) / 60000);
        if (mins < 60) elapsed = `${mins}m`;
        else if (mins < 1440) elapsed = `${Math.floor(mins / 60)}h ${mins % 60}m`;
        else elapsed = `${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`;
    }

    return `
    <div class="position-card${paperClass}" style="border-left:4px solid ${cardBorderColor}">
        <div class="pos-header">
            <span class="pos-title">${icon} ${t.index_key} ${friendlyType(t.strategy_type)} ${modeTag}${horizonTag}${horizonNote}</span>
            <span class="pos-strikes">${t.sell_strike}/${t.buy_strike} W:${t.width}</span>
        </div>
        <div class="pos-timing">${t.entry_date ? `⏱ ${entryDateShort} ${entryTime} · ${elapsed} ago` : ''}</div>
        <div class="pos-pnl ${pnlClass}">
            ${isPaper ? 'Net If Closed Now' : 'P&L'}: ${moneyOrUnavailable(headlinePnl)}
            ${asFiniteNumber(t.peak_pnl) > 0 ? `<span class="pos-peak">(gross peak ₹${localeNumberOrFallback(t.peak_pnl)})</span>` : ''}
        </div>
        ${isPaper
            ? `<div style="font-size:10px;color:var(--text-muted);margin-top:-4px;margin-bottom:4px">Gross MTM: ${moneyOrUnavailable(paperPnl.grossMtm)} <span style="color:var(--text-dimmed)">· Est. round-trip cost: ${moneyOrUnavailable(paperPnl.estimatedRoundTripCost)}</span></div>`
            : ''
        }
        ${savedMarginLine}
        <div class="control-section">
            ${t.max_profit || t.max_loss ? `<div style="display:flex;justify-content:space-between;font-size:11px;padding:4px 0;border-bottom:1px solid var(--border)">
                <span style="color:var(--green)">🎯 Max: ₹${localeNumberOrFallback(t.max_profit, '0')}</span>
                <span style="color:var(--text-muted)">${isPaper ? 'Net' : 'P&L'}: ${t.max_profit > 0 && headlinePnlNum !== null ? `${Math.round(headlinePnlNum / t.max_profit * 100)}%` : '--'} of max</span>
                <span style="color:var(--danger)">🛑 Loss: ₹${localeNumberOrFallback(t.max_loss, '0')}</span>
            </div>` : ''}
            <div class="env-row">
                <span class="env-row-label" style="color:${ciColor};font-weight:600">${ciLabel}</span>
                <span class="env-row-value" style="color:${ciColor}">${ci !== null && ci !== undefined ? ci : '--'}</span>
            </div>
            <div class="control-bar">
                <div class="control-fill" style="width:${ciPct}%; background:${ciColor}"></div>
            </div>
            ${t.wallDrift ? `<div style="font-size:10px;padding:2px 8px;margin-top:2px;color:${t.wallDrift.severity >= 2 ? 'var(--danger)' : 'var(--warn)'}">
                ${t.wallDrift.warning}
            </div>` : ''}
            ${(dataDegraded || lotAssumed || signalPct !== null || positionMarkState) ? `<div style="font-size:10px;padding:3px 8px;margin-top:2px;color:${dataDegraded || lotAssumed ? 'var(--warn)' : 'var(--text-muted)'};border-top:1px solid var(--border)">
                🧪 Mark quality: <b>${markLabel}</b>${markSourceLine}${legsRequired !== null ? ` · quotes ${legsQuoted ?? 0}/${legsRequired}` : ''}${fallbackLegs ? ` · intrinsic fallback ${fallbackLegs}` : ''}${lotAssumed ? ' · lot assumed' : ''}${signalPct !== null ? ` · CI signals ${signalPct}%` : ''}
            </div>` : ''}
            ${isPaper && isPaperHistoryCaptureIncomplete(t) ? `<div style="font-size:10px;padding:3px 8px;margin-top:2px;color:var(--warn);border-top:1px solid var(--border)">
                ⚠️ History capture incomplete (tracking_complete=false) — some Paper position ticks were refused under queue overflow; mark may still show but history is not complete.
            </div>` : ''}
            ${isPaper && positionMarkState === 'LIVE_FULL' ? `<div style="font-size:10px;padding:3px 8px;margin-top:2px;color:var(--text-muted);border-top:1px solid var(--border)">
                ${formatPaperValuationBrainStatusLine(t)}
            </div>` : ''}
            ${t.vixSpike && t.vixSpike.change >= 0.5 ? `<div style="font-size:10px;padding:2px 8px;margin-top:2px;color:${t.vixSpike.change >= 2.0 ? 'var(--danger)' : t.vixSpike.change >= 1.0 ? 'var(--warn)' : 'var(--text-muted)'}">
                🌡️ VIX ${t.vixSpike.entryVix.toFixed(1)}→${t.vixSpike.currentVix.toFixed(1)} (${t.vixSpike.change > 0 ? '+' : ''}${t.vixSpike.change}${t.vixSpike.change >= 2.0 ? ' ⚠️ SPIKE — EXIT' : t.vixSpike.change >= 1.0 ? ' — rising' : ''})
            </div>` : ''}
            ${(() => {
                const beU = t.be_upper ?? t.beUpper ?? null;
                const beL = t.be_lower ?? t.beLower ?? null;
                const lp = latestPollData();
                const curSpot = t.index_key === 'BNF' ? lp?.bnfSpot : lp?.nfSpot;
                if (!curSpot || (!beU && !beL)) return '';
                let beText = '', cushionPts = null, danger = false;
                if (beU && beL) {
                    const uCush = Math.round(beU - curSpot);
                    const lCush = Math.round(curSpot - beL);
                    cushionPts = Math.min(uCush, lCush);
                    danger = cushionPts < 0;
                    beText = `BE: ${localeNumberOrFallback(beL)} ↔ ${localeNumberOrFallback(beU)} | ↑${uCush}pts / ↓${lCush}pts`;
                } else if (beU) {
                    cushionPts = Math.round(beU - curSpot);
                    danger = cushionPts < 0;
                    beText = `BE: ${localeNumberOrFallback(beU)} | ${Math.abs(cushionPts)}pts ${cushionPts < 0 ? '⚠️ BREACHED' : 'buffer'}`;
                } else {
                    cushionPts = Math.round(curSpot - beL);
                    danger = cushionPts < 0;
                    beText = `BE: ${localeNumberOrFallback(beL)} | ${Math.abs(cushionPts)}pts ${cushionPts < 0 ? '⚠️ BREACHED' : 'buffer'}`;
                }
                const color = danger ? 'var(--danger)' : cushionPts < 50 ? 'var(--warn)' : 'var(--text-muted)';
                return `<div style="font-size:10px;padding:3px 8px;margin-top:2px;color:${color};border-top:1px solid var(--border)">📍 ${beText}</div>`;
            })()}
        </div>
        ${renderBrainForTrade(t.id)}
        <div class="pos-actions">
            <button class="btn-close-profit" ${closeBusy ? 'disabled' : ''} onclick='${closeHandler('manual_book_profit_button')/* provenance≠Brain BOOK */}'>${closeBusy ? '⏳ Getting fresh exit quote…' : '💰 Book Profit'}</button>
            <button class="btn-close-loss" ${closeBusy ? 'disabled' : ''} onclick='${closeHandler(defaultExitReasonForTrade(t))}'>${closeBusy ? '⏳ Getting fresh exit quote…' : '🛑 Exit'}</button>
        </div>
        <details class="exit-reasons" style="margin-top:4px">
            <summary style="cursor:pointer;font-size:10px;color:var(--text-muted);user-select:none">More exit reasons ▸</summary>
            <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px">
                <button style="font-size:10px;padding:3px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg-card);cursor:pointer" onclick='${closeHandler('Target hit')}'>🎯 Target</button>
                <button style="font-size:10px;padding:3px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg-card);cursor:pointer" onclick='${closeHandler('Thesis broke')}'>📉 Thesis broke</button>
                <button style="font-size:10px;padding:3px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg-card);cursor:pointer" onclick='${closeHandler('Expiry exit')}'>⏱️ Expiry</button>
                <button style="font-size:10px;padding:3px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg-card);cursor:pointer" onclick='${closeHandler('Wall drift')}'>🛡️ Wall drift</button>
                <button style="font-size:10px;padding:3px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg-card);cursor:pointer" onclick='${closeHandler('Panic')}'>😰 Panic</button>
                <button style="font-size:10px;padding:3px 8px;border:1px solid var(--border);border-radius:4px;background:var(--bg-card);cursor:pointer" onclick='${closeHandler('Manual')}'>✋ Manual</button>
            </div>
        </details>
        <details style="margin-top:6px">
            <summary style="cursor:pointer;font-size:11px;color:var(--text-muted);user-select:none">Trade details ▸</summary>
            <div class="pos-detail">
                Entry: ₹${t.entry_premium} ${t.is_credit ? 'credit' : 'debit'}
                · Now: ₹${t.current_premium || '--'}
                · Spot: ${t.current_spot?.toFixed(0) || '--'}
            </div>
            ${isPaper ? `<div class="pos-detail">Gross MTM: ₹${localeNumberOrFallback(paperPnl.grossMtm, 'unavailable')} · Est. cost: ${moneyOrUnavailable(paperPnl.estimatedRoundTripCost)} · Net now: ${moneyOrUnavailable(paperPnl.netIfClosedNow)}</div>` : ''}
            <div class="pos-forces">
                ${dots} ${forceIcon(forces.f1)} Direction ${forceIcon(forces.f2)} Time ${forceIcon(forces.f3)} Vol
            </div>
            <div class="pos-detail">
                Entry VIX: ${t.entry_vix?.toFixed(1) || '--'} · Bias: ${t.entry_bias || '--'} · Forces: ${t.force_alignment}/3
                ${t.trade_mode ? ` · Mode: ${t.trade_mode}` : ''}
            </div>
        </details>
    </div>`;
}

function renderPosition(snapshot = null) {
    const el = document.getElementById('position');
    if (!el) return;

    let html = '';
    const snap = renderSnapshot(snapshot);
    const serviceStatus = snap?.serviceStatus || readNativeJson('getServiceStatus', {});
    const openTrades = Array.isArray(snap?.openTrades) ? snap.openTrades : readNativeJson('getOpenTrades', []);
    const lastUpdate = formatServiceLastPoll(serviceStatus.lastPoll);

    // Signal accuracy / yesterday-signal validation UI retired (2.6.66)

    // ═══ OPEN TRADES — split real vs paper ═══
    const realTrades = openTrades.filter(t => !t.paper);
    const paperTrades = openTrades.filter(t => t.paper);
    const brainFreshness = brainFreshnessStatus();
    const trackedPositions = brainFreshness.fresh && bd && typeof bd === 'object' && bd.positions && typeof bd.positions === 'object' ? bd.positions : {};
    const trackedPositionIds = Object.keys(trackedPositions);

    if (realTrades.length === 0 && paperTrades.length === 0) {
        html += openPositionsEmptyHtml(snap?.openTradesState !== undefined ? snap.openTradesState : readNativeJson('getOpenTradesState', null));
    }

    if (realTrades.length > 0 || paperTrades.length > 0) {
        const allOpenTrades = [...realTrades, ...paperTrades];
        const trackedHitCount = trackedPositionIds.filter(id => allOpenTrades.some(t => String(t.id || '') === String(id))).length;
        const waitingForBrainCount = Math.max(0, allOpenTrades.length - trackedHitCount);
        const trackingDetail = brainFreshness.fresh && waitingForBrainCount > 0
            ? `<br>Awaiting first post-entry brain poll: <b>${waitingForBrainCount}</b>. New trades can show here locally before the background service has processed them.`
            : '';
        const freshnessDetail = !brainFreshness.fresh
            ? `<br><b style="color:var(--danger)">${brainFreshness.reason}.</b> Saved position verdicts are display-only until a successful poll completes.`
            : '';
        html += `
            <div class="brain-card" style="margin-bottom:10px;border-left-color:var(--accent)">
                <div class="brain-card-header">
                    <span class="brain-icon">🧭</span>
                    <span class="brain-label">Position Monitor</span>
                    <span class="brain-strength" style="color:var(--accent)">${trackedHitCount}/${allOpenTrades.length} tracked</span>
                </div>
                <div class="brain-detail">
                    Real positions: <b>${realTrades.length}</b> · Paper positions: <b>${paperTrades.length}</b> · Brain tracked: <b>${trackedHitCount}</b><br>
                    Setup WAIT does not notify. Open positions show exit / book / risk alerts after the brain processes them and state changes.${trackingDetail}${freshnessDetail}
                    ${paperTrades.length > 0 ? paperHistoryCaptureBannerHtml(serviceStatus) : ''}
                </div>
            </div>
        `;
    }

    // ═══ REAL TRADES ═══
    if (realTrades.length > 0) {
        if (realTrades.length > 1) {
            const real = pnlSummary(realTrades);
            const totalPnL = real.total;
            const totalClass = totalPnL >= 0 ? 'pnl-pos' : 'pnl-neg';
            html += `<div class="total-pnl-bar ${totalClass}">📌 Real P&L: ₹${localeNumberOrFallback(totalPnL, '0')} (${real.valued}/${realTrades.length} valued${pnlSummarySuffix(real)})</div>`;
        }
        html += `<div class="section-timestamp">Last updated: ${lastUpdate || API.istNow()}</div>`;
        for (const t of realTrades) {
            html += renderTradeCard(t, false);
        }
    }

    // ═══ PAPER TRADES ═══
    if (paperTrades.length > 0) {
        const paper = pnlSummary(paperTrades);
        const paperPnL = paper.total;
        const paperCostValues = paperTrades.map(t => estimateTeacherRoundTripCost(t));
        const costUnavailable = paperCostValues.some(v => v === null) || paper.unvalued > 0;
        const totalEstCost = paperCostValues.reduce((s, v) => s + (v ?? 0), 0);
        const netPaperPnL = costUnavailable ? null : paperPnL - totalEstCost;
        const paperClass = netPaperPnL === null ? '' : (netPaperPnL >= 0 ? 'pnl-pos' : 'pnl-neg');
        const nfPapers = paperTrades.filter(t => t.index_key === 'NF').length;
        const bnfPapers = paperTrades.filter(t => t.index_key === 'BNF').length;
        html += `<div class="paper-header">📋 BNF Paper Trades (${bnfPapers})${nfPapers ? ` · Legacy NF close-only (${nfPapers})` : ''}</div>`;
        html += `<div class="total-pnl-bar paper-pnl ${paperClass}">Paper Net If Closed Now: ${moneyOrUnavailable(netPaperPnL)}</div>`;
        html += `<div style="text-align:center;font-size:10px;color:var(--text-muted);margin:-8px 0 8px">Gross MTM: ₹${localeNumberOrFallback(paperPnL, '0')} (${paper.valued}/${paperTrades.length} valued${pnlSummarySuffix(paper)}) · Est. round-trip costs: ${costUnavailable ? 'unavailable' : `₹${localeNumberOrFallback(totalEstCost, '0')}`}</div>`;

        // Cross-test comparison: group by index to show side-by-side performance
        for (const idx of ['NF', 'BNF']) {
            const idxTrades = paperTrades.filter(t => t.index_key === idx);
            const valuedIdxTrades = idxTrades.filter(t => currentPnlValue(t) !== null);
            if (valuedIdxTrades.length > 1) {
                const sorted = [...valuedIdxTrades].sort((a, b) => currentPnlValue(b) - currentPnlValue(a));
                const best = sorted[0];
                const worst = sorted[sorted.length - 1];
                const diff = Math.abs(currentPnlValue(best) - currentPnlValue(worst));
                if (diff > 0) {
                    const modeMatch = best.trade_mode !== worst.trade_mode;
                    const typeMatch = best.strategy_type !== worst.strategy_type;
                    let insight = '';
                    if (modeMatch) insight = `${best.trade_mode} beating ${worst.trade_mode}`;
                    else if (typeMatch) insight = `${friendlyType(best.strategy_type)} beating ${friendlyType(worst.strategy_type)}`;
                    if (insight) {
                        html += `<div class="cross-test-insight">${idx}: ${insight} by ₹${diff.toLocaleString()}</div>`;
                    }
                }
            }
        }

        if (realTrades.length === 0) {
            html += `<div class="section-timestamp">Last updated: ${lastUpdate || API.istNow()}</div>`;
        }
        for (const t of paperTrades) {
            html += renderTradeCard(t, true);
        }
    }

    // ═══ MANUAL TRADE FORM — collapsible ═══
    html += `
    <details style="margin-top:12px">
        <summary class="env-section-title" style="cursor:pointer;user-select:none;">📝 Log Manual Trade ▸</summary>
        <div class="input-grid">
            <div class="input-group">
                <label>Type</label>
                <select id="mt-type" class="input-field">
                    <option value="BEAR_CALL">Bear Call</option>
                    <option value="BULL_PUT">Bull Put</option>
                    <option value="BEAR_PUT">Bear Put</option>
                    <option value="BULL_CALL">Bull Call</option>
                    <option value="IRON_CONDOR">Iron Condor</option>
                </select>
            </div>
            <div class="input-group">
                <label>Index</label>
                <select id="mt-index" class="input-field">
                    <option value="BNF">Bank Nifty</option>

                </select>
            </div>
            <div class="input-group">
                <label>Mode</label>
                <select id="mt-mode" class="input-field">
                    <option value="swing"${STATE.tradeMode === 'swing' ? ' selected' : ''}>Swing</option>
                    <option value="intraday"${STATE.tradeMode === 'intraday' ? ' selected' : ''}>Intraday</option>
                </select>
            </div>
            <div class="input-group">
                <label style="display:flex;align-items:center;gap:6px">
                    <input type="checkbox" id="mt-paper" checked> 📋 Paper Trade
                </label>
            </div>
            <div class="input-group">
                <label style="display:flex;align-items:center;gap:6px">
                    <input type="checkbox" id="mt-event"> 🎲 Event-driven (luck)
                </label>
            </div>
            <div class="input-group">
                <label>Sell Strike</label>
                <input type="text" inputmode="numeric" id="mt-sell" class="input-field" placeholder="55500">
            </div>
            <div class="input-group">
                <label>Buy Strike</label>
                <input type="text" inputmode="numeric" id="mt-buy" class="input-field" placeholder="55800">
            </div>
            <div class="input-group">
                <label>Sell LTP (₹)</label>
                <input type="text" inputmode="decimal" id="mt-sell-ltp" class="input-field" placeholder="429.3">
            </div>
            <div class="input-group">
                <label>Buy LTP (₹)</label>
                <input type="text" inputmode="decimal" id="mt-buy-ltp" class="input-field" placeholder="334.85">
            </div>
        </div>
        <button class="btn-primary" onclick="logManualTrade()" style="margin-top:8px">📌 Log Trade</button>
    </details>`;

    el.innerHTML = html;
}

// b508: terminal attempt failures stay visible even when retry flags have not synced yet.
function mlEvaluationAttemptState(service) {
    const phase = String(service.evaluationPhase || '').toUpperCase();
    const failed = phase.startsWith('FAILED') || phase === 'STALLED';
    return { phase, failed,
        retryable: failed || service.evaluationRetryable === true || service.evaluationRetryRecommended === true,
        error: String(service.evaluationLastError || service.lastEvaluationMessage || '') };
}

// b513: a session that already made an evaluation attempt (failed verification, failed save, stalled, incomplete
// input) must not be shown as generic "waiting for post-close evaluation" as though nothing ran.
const B513_ATTEMPT_RECORDED_PHASES = ['FAILED', 'FAILED_SAVE', 'FAILED_RESEARCH', 'STALLED', 'INCOMPLETE_IDENTITY',
    'FAILED_IDENTITY_COVERAGE', 'INCOMPLETE_H2_MARKET_DATA', 'INCOMPLETE_SESSION'];
function mlEvaluationAttemptRecorded(service) {
    const phase = String((service && service.evaluationPhase) || '').toUpperCase();
    return B513_ATTEMPT_RECORDED_PHASES.includes(phase) || phase.startsWith('FAILED');
}

// b513: "rows written" (upload acknowledged) is not "identities verified / labels certified".
function mlOutcomeCountLabel(service) {
    const phase = String((service && service.evaluationPhase) || '').toUpperCase();
    const unverified = phase === 'FAILED_IDENTITY_COVERAGE' || phase === 'INCOMPLETE_IDENTITY' || service.identityReadbackFailed === true;
    return unverified ? 'Result rows written (not verified)' : 'Outcomes persisted';
}

function mlIdentityCoverageState(service) {
    const phase = String(service.evaluationPhase || '').toUpperCase();
    const readbackFailed = service.identityReadbackFailed === true || phase === 'FAILED_IDENTITY_COVERAGE';
    const count = Math.max(0, Number(service.missingIdentityCount) || 0);
    const preview = readbackFailed ? '' : String(service.missingIdentityPreview || '');
    const error = readbackFailed ? String(service.identityReadbackError || service.evaluationLastError || '') : '';
    const description = readbackFailed
        ? `Server identity verification failed${count > 0 ? `: ${count} identities unverified` : ''}. This is a verification failure, not an absence result; saved rows may still be present.`
        : `Identity coverage incomplete${count > 0 ? `: ${count} missing` : ''}${preview ? ` (preview: ${preview})` : ''}.`;
    return { readbackFailed, count, preview, error, description };
}

// ═══ B510 X1 PAPER BUYING RESEARCH STATUS ═══
// Read-only display of the native X1 v2 journal status. Quote simulation only: no buy button,
// no candidate, no recommendation. The collection session is NOT the ML evaluation date.
const B510_X1_STATUS_TEXT = {
    NOT_STARTED: 'Not started (waits for a live Paper poll)',
    OK: 'Collecting',
    NOT_A_SESSION: 'Not a trading session',
    BLOCK_COMPLETE_REVIEW_REQUIRED: 'Endpoint reached — offline review required',
    JOURNAL_FULL_REVIEW_REQUIRED: 'Journal full — review required',
    JOURNAL_SIZE_LIMIT: 'Journal size limit — review required',
    JOURNAL_CORRUPT: 'Journal unreadable — stopped (export for review)',
    UNKNOWN_SCHEMA_VERSION: 'Unknown journal version — stopped',
    PROTOCOL_DIGEST_MISMATCH: 'Protocol mismatch — stopped',
    BLOCK_CONTRACT_MISMATCH: 'Contract mismatch — stopped',
    STALE_CONTEXT: 'Stale poll — skipped',
    LOCK_UNAVAILABLE: 'Journal busy — skipped',
    WRITE_FAILED: 'Write failed — skipped',
    CALENDAR_UNSUPPORTED: 'Calendar unsupported — stopped',
    STATUS_UNREADABLE: 'Status unreadable',
    STATUS_SIZE_LIMIT: 'Status too large',
};

function b510X1Count(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function b510X1StatusModel(status) {
    const s = status && typeof status === 'object' && !Array.isArray(status) ? status : {};
    const code = typeof s.status === 'string' && s.status ? s.status : 'UNAVAILABLE';
    const target = b510X1Count(s.target_resolved_per_index) || 60;
    const counts = s.counts && typeof s.counts === 'object' ? s.counts : {};
    const indices = ['BNF'].map(ix => {
        const c = counts[ix] && typeof counts[ix] === 'object' ? counts[ix] : {};
        const delayed = c.delayed && typeof c.delayed === 'object' ? c.delayed : {};
        return {
            index: ix, resolved: b510X1Count(c.resolved), target,
            unresolved: b510X1Count(c.unresolved), skipped: b510X1Count(c.skip), open: b510X1Count(c.open),
            delayedResolved: b510X1Count(delayed.resolved),
        };
    });
    const session = typeof s.session_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.session_date) ? s.session_date : '';
    const today = (Array.isArray(s.today) ? s.today : []).slice(0, 4).map(r => ({
        index: String(r?.index || ''), arm: String(r?.arm || ''), status: String(r?.status || ''),
        reason: String(r?.reason || ''), side: String(r?.side || ''), strike: r?.strike ?? '',
    }));
    return {
        code, label: B510_X1_STATUS_TEXT[code] || code, session, indices, today,
        recordCount: b510X1Count(s.record_count), maxRecords: b510X1Count(s.max_records),
        protocolId: String(s.protocol_id || ''),
    };
}

function b510X1StatusHtml(status, esc) {
    const m = b510X1StatusModel(status);
    const rows = m.indices.map(i => `<div class="brain-detail"><b>${esc(i.index)}</b> primary resolved ${i.resolved}/${i.target} · unresolved ${i.unresolved} · skipped ${i.skipped}${i.open ? ` · open ${i.open}` : ''} · delayed control resolved ${i.delayedResolved}</div>`).join('');
    const today = m.today.length ? `<div class="brain-detail">Collection session rows: ${m.today.map(r => esc(`${r.index} ${r.arm} ${r.status}${r.side ? ` ${r.side} ${r.strike}` : ''}${r.reason ? ` (${r.reason})` : ''}`)).join(' · ')}</div>` : '';
    return `
        <section class="section" id="x1-research-card">
            <h2>🧪 Paper X1 buying research</h2>
            <div class="brain-card">
                <div class="brain-detail"><b>Quote simulation only; no trade recommendation.</b> Phone fetch times, ask entry / bid exit; not fills.</div>
                <div class="brain-detail">Collection session: ${esc(m.session || '—')} · Status: ${esc(m.label)}</div>
                ${rows}
                ${today}
                <div class="brain-detail">Records ${m.recordCount}${m.maxRecords ? `/${m.maxRecords}` : ''}${m.protocolId ? ` · ${esc(m.protocolId)}` : ''}</div>
                <div class="v1-trade-btns" style="margin-top:8px">
                    <button onclick="exportX1ResearchJournal()" class="btn-paper" style="flex:1;padding:7px 10px;font-size:11px">⬇ Export research journal</button>
                </div>
            </div>
        </section>
    `;
}
// ═══ END B510 X1 STATUS ═══

function exportX1ResearchJournal() {
    const res = readNativeJson('exportPaperBuyingResearchJournal', null);
    if (!res) { alert('Native bridge not available. Use APK version.'); return; }
    alert(res.ok ? `Research journal exported to Downloads: ${res.file || ''}` : `Export not completed: ${res.status || 'UNKNOWN'}`);
}
window.exportX1ResearchJournal = exportX1ResearchJournal;

// ML eval count correction (2 Nov 2026). Single consumer of the native
// training_label_progress contract (chosen_primary_training_labels_v1). No fallback:
// missing contract, RESEARCH_ONLY, labels_saved=false or zero eligible labels => 0 labels
// and an UNKNOWN win rate. Never emits "READY FOR RETRAIN GATE" from a count.
function mlTrainingLabelProgressView(contract, ctx = {}) {
    const c = contract && typeof contract === 'object' ? contract : null;
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const valid = !!c && c.contract_version === 'chosen_primary_training_labels_v1';
    // R2: a cached contract must belong to the displayed evaluation session, and the
    // displayed status must not be RESEARCH_ONLY; otherwise no eligible count is shown.
    const displayed = String(ctx.displayedSessionDate || '');
    const sessionMismatch = valid && (!displayed || String(c.session_date || '') !== displayed);
    const displayedResearchOnly = String(ctx.evaluationPhaseRaw || '').toUpperCase() === 'RESEARCH_ONLY';
    // R3: the displayed status itself must report labelsSaved === true.
    const displayedLabelsNotSaved = valid && ctx.displayedLabelsSaved !== true;
    const eligible = valid && c.eligible === true && !sessionMismatch && !displayedResearchOnly && !displayedLabelsNotSaved;
    const labeledCount = eligible ? num(c.verified_training_labels) : 0;
    const winCount = eligible ? num(c.verified_training_wins) : 0;
    const winRateText = labeledCount > 0 ? `${((winCount / labeledCount) * 100).toFixed(1)}%` : 'UNKNOWN (no eligible labels)';
    const reason = !valid ? 'CONTRACT_UNAVAILABLE'
        : sessionMismatch ? 'CACHED_SESSION_MISMATCH'
        : displayedResearchOnly ? 'RESEARCH_ONLY'
        : displayedLabelsNotSaved ? 'DISPLAYED_STATUS_LABELS_NOT_SAVED'
        : (eligible ? null : String(c.ineligible_reason || (String(ctx.evaluationPhaseRaw || '').toUpperCase() === 'RESEARCH_ONLY' ? 'RESEARCH_ONLY' : 'NOT_ELIGIBLE')));
    let statusText;
    if (reason === 'RESEARCH_ONLY') statusText = 'RESEARCH ONLY · 0 new training labels';
    else if (reason) statusText = `NO VERIFIED TRAINING LABELS · ${reason}`;
    else statusText = 'THIS SESSION ONLY · not a cumulative retrain count';
    const idx = valid && c.index_totals && typeof c.index_totals === 'object' ? c.index_totals : {};
    const laneLine = (k) => {
        const v = idx[k] || {};
        const n = eligible ? num(v.verified_training_labels) : 0;
        const w = eligible ? num(v.verified_training_wins) : 0;
        return `${k}: <b>${n}</b> labels · win rate <b>${n > 0 ? `${((w / n) * 100).toFixed(1)}%` : 'UNKNOWN'}</b>`;
    };
    const perIndexHtml = `${laneLine('NF')} · ${laneLine('BNF')} (separate, not pooled)<br>`;
    const research = [];
    if (valid) {
        research.push(`Secondary/alternative research rows: <b>${num(c.secondary_research_rows)}</b> (${num(c.secondary_research_labeled)} with outcomes; not training labels)`);
        research.push(`Rejected-role rows in recommendation/evaluation outcome tables: <b>${num(c.rejected_research_rows)}</b> (narrow scope: legacy rejected research lives in ml_rejected_candidate_outcomes, which this count does not read)`);
        if (num(c.primary_labeled_unverified) > 0) research.push(`Primary rows with outcomes not verified: <b>${num(c.primary_labeled_unverified)}</b>`);
        if (num(c.primary_outcome_unknown) > 0) research.push(`Primary outcome unknown: <b>${num(c.primary_outcome_unknown)}</b>`);
        research.push(`Attribution pending: <b>${num(c.attribution_pending_rows)}</b>`);
        if (num(c.duplicate_rows) > 0) research.push(`Duplicates excluded: <b>${num(c.duplicate_rows)}</b>`);
        if (num(c.other_session_rows) > 0) research.push(`Other-session rows excluded: <b>${num(c.other_session_rows)}</b>`);
    }
    if (num(ctx.persistedOutcomeRows) > 0) research.push(`Last evaluation persisted-outcome counter (research, not labels): <b>${num(ctx.persistedOutcomeRows)}</b> · run date: <b>${escapeHtml(ctx.persistedOutcomeRunDate || 'UNKNOWN')}</b>${ctx.persistedOutcomeRunDate && ctx.persistedOutcomeRunDate === displayed ? '' : ' (may belong to a prior run)'}`);
    const researchHtml = research.length ? `${research.join(' · ')}<br>` : '';
    const sourceText = !valid
        ? 'training label contract unavailable on this app build · no training progress claimed'
        : `verified chosen primary labels (run-proven identities) · session ${c.session_date || '--'}${c.ledger_run_id ? ` · run ${c.ledger_run_id}` : ''} · ${c.source_scope || '--'}${reason ? ` · ${reason}` : ''}`;
    return {
        valid, eligible, reason, labeledCount, winCount, winRateText,
        winCountText: labeledCount > 0 ? String(winCount) : 'UNKNOWN',
        statusText, perIndexHtml, researchHtml, sourceText,
        scopeText: 'chosen_primary_training_labels_v1 (canonical_won/outcome_h2 unchanged)'
    };
}

// G3/R1: proof that the research report's no-baseline assurance belongs to the selected session and the
// current evaluation run. Returns VERIFIED / UNVERIFIED (proof missing) / FAILED (evidence contradicts).
function mlClassANoBaselineProof(service = {}, report = {}) {
    const reasons = [];
    let failed = false;
    const target = String(service?.evaluationTargetDate || '').slice(0, 10);
    const reportDate = String(report?.session_date || '').slice(0, 10);
    if (!target) reasons.push('selected evaluation session unknown');
    else if (!reportDate) reasons.push('report has no session date');
    else if (reportDate !== target) reasons.push(`report session ${reportDate} is not the selected session ${target}`);
    const stages = safeParseNB(service?.evaluationStages, service?.evaluationStages || {});
    const persistence = stages && typeof stages === 'object' ? (stages.outcome_persistence || null) : null;
    const pState = String(persistence?.state || '').toLowerCase();
    const verifiedCount = Number(persistence?.verified_count || 0);
    if (!persistence || !pState) reasons.push('current-run outcome persistence proof unavailable');
    else if (pState === 'failed') { failed = true; reasons.push(`current-run outcome persistence FAILED${persistence.reason_code ? ` (${persistence.reason_code})` : ''}`); }
    else if (pState !== 'verified') reasons.push(`current-run outcome persistence is ${pState}, not verified`);
    else if (!(verifiedCount > 0)) reasons.push('current-run outcome persistence verified 0 rows');
    const serviceRun = String(service?.evaluationRunId || '').trim();
    const reportRun = String(report?.evaluation_run_id || report?.run_id || report?.ledger_run_id || '').trim();
    const runTied = Boolean(serviceRun && reportRun);
    if (runTied && serviceRun !== reportRun) { failed = true; reasons.push(`report run ${reportRun} conflicts with current run ${serviceRun}`); }
    // Scope reconciliation only (never a gate): report rows = primary+menu teacher rows; the persisted counter
    // (and persistence verified_count) also include rejected-research outcomes.
    const menuRows = Number(report?.outcome_count || 0);
    const rejectedRows = Number(report?.rejected_research_outcome_count || 0);
    const counter = Number.isFinite(Number(service?.lastEvaluationOutcomeCount)) ? Number(service.lastEvaluationOutcomeCount) : null;
    const scopeNote = (menuRows > 0 && counter != null && counter !== menuRows)
        ? `Scopes differ: report teacher rows ${menuRows} (chosen + menu)${rejectedRows ? ` + ${rejectedRows} rejected-research rows` : ''}; persisted outcome counter ${counter} also counts rejected-research outcomes.`
        : '';
    const state = failed ? 'FAILED' : (reasons.length ? 'UNVERIFIED' : 'VERIFIED');
    return { state, reasons, sessionDate: target, runId: serviceRun, runTied, scopeNote, verifiedCount };
}

function renderML(snapshot = null) {
    if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.getMLDisplaySnapshot === 'function') {
        STATE.approvedBranchProposals = readMLDisplaySnapshot('proposals', 50, STATE.approvedBranchProposals || []);
    }
    const el = document.getElementById('ml-content');
    if (!el) return;

    const snap = renderSnapshot(snapshot);
    const service = snap?.serviceStatus || readNativeJson('getServiceStatus', {});
    maybeAutoRefreshMlStatus(service);
    const status = getMLModelStatusCached();
    const brain = snap?.brainResult || readNativeJson('getBrainResult', {});
    const infra = snap?.executionInfraStatus || readNativeJson('getExecutionInfraStatus', {});
    const pollHistory = Array.isArray(snap?.pollHistory) ? snap.pollHistory : readNativeJson('getPollHistory', []);
    const decisions = getMLDecisionsCached();
    const proxyUrl = snap?.orderProxyUrl || readNativeValue('getOrderProxyUrl', '');
    const evaluationTargetDate = String(service.evaluationTargetDate || '');
    const evaluationTargetIsToday = service.evaluationTargetIsToday !== false;
    const evaluationTargetLabel = evaluationTargetDate ? formatSessionDateLabel(evaluationTargetDate) : '';
    const evaluationDone = service.evaluationDoneForTarget === true || service.evaluationDoneToday === true;
    // C3 corrective: labels-saved is a durable ledger fact only. Never infer it
    // from done date, phase, or aggregate counts. Absent/stale ledger is UNKNOWN.
    const labelsSaved = service.labelsSaved === true;
    const labelsSavedKnown = service.labelsSavedKnown === true || typeof service.labelsSaved === 'boolean';
    const labelsSavedText = labelsSaved ? 'YES' : (labelsSavedKnown ? 'NO' : 'UNKNOWN/PENDING');
    const evaluationPhaseRaw = String(service.evaluationPhase || '').toUpperCase();
    const researchOnlyEvaluation = evaluationPhaseRaw === 'RESEARCH_ONLY';
    const incompleteIdentity = evaluationPhaseRaw === 'INCOMPLETE_IDENTITY' || evaluationPhaseRaw === 'FAILED_IDENTITY_COVERAGE';
    const incompleteH2MarketData = evaluationPhaseRaw === 'INCOMPLETE_H2_MARKET_DATA';
    const identityCoverage = mlIdentityCoverageState(service);
    const c3Phase = String(service.c3FinalizationPhase || '');
    const c3SessionDate = String(service.c3FinalizationSessionDate || service.c3FinalizationDate || '');
    const c3ReasonCode = String(service.c3FinalizationReasonCode || '');
    const c3Reason = String(service.c3FinalizationReason || service.c3FinalizationMessage || '');
    // Batch B: failure is determined ONLY by explicit phase FAILED — not by a nonempty reason/error string.
    const c3Failed = c3Phase === 'FAILED';
    const c3Ineligible = c3Phase === 'INELIGIBLE' || c3Phase === 'SKIPPED_NO_FRAMES';
    const c3Pending = c3Phase === 'PENDING' || c3Phase === 'RUNNING' || c3Phase === 'QUEUED' || c3Phase === 'PREPARING' || c3Phase === 'BUILDING' || c3Phase === 'UPLOADING' || c3Phase === '';
    // Stale C3 from another session must not be reused for the selected evaluation target.
    const c3SessionMatchesTarget = !evaluationTargetDate || !c3SessionDate || c3SessionDate === evaluationTargetDate;
    const c3StaleForTarget = Boolean(c3Phase) && !c3SessionMatchesTarget;
    const c3Verified = c3Phase === 'DONE' && c3SessionMatchesTarget;
    const evidenceReady = service.evidenceReady === true && !c3Failed && !c3StaleForTarget;
    const modelTrained = service.modelTrained === true;
    const modelValidated = service.modelValidated === true;
    const paperModelActive = service.paperModelActive === true;

    const evaluationRunning = service.evaluationRunning === true;
    const evaluationAttempt = mlEvaluationAttemptState(service);
    const evaluationRetryable = evaluationAttempt.retryable;
    const evaluationAlarmFiredForTarget = evaluationTargetDate && String(service.evaluationAlarmFiredDate || '') === evaluationTargetDate;
    const evaluationAutoStartForTarget = evaluationTargetDate && String(service.evaluationAutoStartDate || '') === evaluationTargetDate;
    const evaluationAutoStartStatus = String(service.evaluationAutoStartStatus || '');
    const evaluationAutoStartError = String(service.evaluationAutoStartError || '');
    const evaluationAutoStartFailed = evaluationAutoStartForTarget && evaluationAutoStartStatus.toUpperCase() === 'FAILED';
    const evaluationAutoStartPending = evaluationAlarmFiredForTarget && !evaluationAutoStartForTarget && !evaluationDone && !evaluationRunning;
    const evaluationReady = service.evaluationReady !== false;
    const teacherResearchStatus = String(service.teacherResearchStatus || '').toUpperCase();
    const teacherResearchError = String(service.teacherResearchError || '');
    const liveSessionPendingEvaluation = evaluationTargetIsToday && !evaluationDone && !evaluationRunning && !mlEvaluationAttemptRecorded(service);
    const postCloseArtifactsPending = liveSessionPendingEvaluation || (evaluationRunning && evaluationTargetIsToday);
    const evaluationOutcomes = evaluationRunning
        ? (Array.isArray(STATE.mlEvaluationOutcomes) ? STATE.mlEvaluationOutcomes : [])
        : getMLEvaluationOutcomesCached();
    const evaluationLaneSummary = evaluationRunning
        ? (STATE.mlEvaluationLaneSummary && typeof STATE.mlEvaluationLaneSummary === 'object' ? STATE.mlEvaluationLaneSummary : {})
        : getMLEvaluationLaneSummaryCached();
    const teacherResearchReport = evaluationRunning
        ? (STATE.mlTeacherResearchReport && typeof STATE.mlTeacherResearchReport === 'object' ? STATE.mlTeacherResearchReport : {})
        : getMLTeacherResearchReportCached();
    const brainSnapshots = evaluationRunning
        ? (Array.isArray(STATE.mlBrainSnapshots) ? STATE.mlBrainSnapshots : [])
        : getMLBrainSnapshotsCached();
    const evaluationBlockedReason = service.evaluationBlockedReason || '';
    const evaluationPhase = String(service.evaluationPhase || '');
    const coverageIntegrity = String(service.coverageIntegrity || '');
    const coverageIntegrityIssue = String(service.coverageIntegrityIssue || '');
    const evaluationPromotionEligible = service.evaluationPromotionEligible === true;
    const evaluationForceAllowed = service.evaluationForceAllowed === true;
    const sessionIsLiveMarket = service?.marketReason === 'OPEN';
    const incompleteSession = !sessionIsLiveMarket && (evaluationPhase === 'INCOMPLETE_SESSION' || coverageIntegrity === 'INTEGRITY_BROKEN');
    const evaluationProgressCurrent = Number(service.evaluationProgressCurrent || 0);
    const evaluationProgressTotal = Number(service.evaluationProgressTotal || 0);
    const evaluationPhaseLabel = evaluationPhase ? evaluationPhase.replace(/_/g, ' ') : '';
    const evaluationProgressText = evaluationProgressTotal > 0
        ? `${evaluationProgressCurrent}/${evaluationProgressTotal} snapshots`
        : '--';
    const evaluationScopeLabel = evaluationTargetDate
        ? (evaluationTargetIsToday ? 'today' : `${evaluationTargetLabel || evaluationTargetDate}`)
        : 'latest session';
    const evaluationMessage = service.lastEvaluationMessage || (evaluationDone ? `Evaluation done for ${evaluationScopeLabel}.` : '');
    const evaluationFailureDetails = evaluationRetryable && !evaluationRunning
        ? `<br><span style="color:var(--warn)">Last attempt: ${escapeHtml(evaluationPhaseLabel || 'STOPPED')} · ${escapeHtml(evaluationProgressText)}<br>${escapeHtml(service.evaluationLastError || evaluationMessage || 'Open Logs for failure details.')}</span>`
        : '';
    const evaluationOutcomeCount = (!postCloseArtifactsPending && Number.isFinite(service.lastEvaluationOutcomeCount)) ? service.lastEvaluationOutcomeCount : null;
    const evaluationProducedCount = (!postCloseArtifactsPending && Number.isFinite(service.lastEvaluationProducedCount)) ? service.lastEvaluationProducedCount : null;
    const evaluationButtonText = incompleteSession && evaluationForceAllowed
        ? '⚠ Force Eval'
        : (evaluationDone && !evaluationRetryable)
        ? (researchOnlyEvaluation ? '🔬 Research Done' : `✅ ${evaluationTargetIsToday ? 'Today' : 'Session'} Done`)
        : (evaluationRunning
            ? `⏳ ${evaluationPhaseLabel || 'Evaluating'}`
            : (evaluationRetryable
                ? '↻ Retry Eval'
            : (!evaluationReady
                ? (evaluationBlockedReason === 'WAIT_FOR_POST_CLOSE_HANDOFF'
                    ? '⏳ Auto After Close'
                    : evaluationBlockedReason === 'SESSION_PARTIAL'
                        ? '⏳ Await Full Close Data'
                        : evaluationBlockedReason === 'INCOMPLETE_SESSION'
                            ? '⛔ Incomplete Session'
                        : '⛔ Not Ready')
                : `📋 Evaluate ${evaluationTargetIsToday ? 'Today' : (evaluationTargetLabel || 'Session')}`)));
    const evaluationButtonDisabled = evaluationRunning || (incompleteSession ? !evaluationForceAllowed : ((evaluationDone && !evaluationRetryable) || !evaluationReady));
    const evaluationButtonAction = incompleteSession && evaluationForceAllowed ? 'triggerDayEvaluationForce()' : 'triggerDayEvaluation()';
    const mlStatusRefreshText = STATE.mlStatusRefreshAt > 0
        ? new Date(STATE.mlStatusRefreshAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })
        : '';
    const evaluatorJob = STATE.evaluatorJob || null;
    const evaluatorStatus = evaluatorStatusLabel(evaluatorJob?.status);
    const evaluatorProposalCount = Array.isArray(STATE.evaluatorProposals) ? STATE.evaluatorProposals.length : 0;
    const approvedBranchCount = Array.isArray(STATE.approvedBranchProposals) ? STATE.approvedBranchProposals.length : 0;
    const evaluatorWindow = evaluatorJob?.request_payload ? `${evaluatorJob.request_payload.date_from} → ${evaluatorJob.request_payload.date_to}` : '--';
    const evaluatorLastCheck = formatCompactTs(evaluatorJob?.updated_at || evaluatorJob?.started_at);

    const verdict = brain?.verdict || {};
    const liveWindow = isLiveRecommendationWindow(service);
    const action = liveWindow ? (verdict.action || brain.action || 'WAIT') : 'WAIT';
    const strategy = liveWindow ? (verdict.strategy || brain.strategy || '--') : '--';
    const confidence = liveWindow ? (Number.isFinite(verdict.confidence) ? verdict.confidence : (Number.isFinite(brain.confidence) ? brain.confidence : 0)) : 0;
    const decisionSource = liveWindow
        ? (brain.decisionSource || brain.decision_source || verdict.decisionSource || verdict.decision_source || 'DEFAULT_BRAIN_MATH')
        : 'MARKET_CLOSED';
    const decisionReason = brain.decisionReason || brain.decision_reason || verdict.decisionReason || verdict.decision_reason || '';
    const brainNotification = brain?.brain_notification || {};
    const brainNotificationMeta = brain?.brain_notification_meta || {};
    const notificationMode = String(snap?.notificationTransportMode || brainNotificationMeta.mode || 'live');
    const stage2aMode = String(snap?.stage2aGuardMode || 'paper');
    const stage2a = safeParseNB(brain?.stage2a, brain?.stage2a || {});
    const notificationDispatched = brainNotificationMeta.dispatched === true;
    const notificationNotify = brainNotification.notify_user === true;
    const notificationDecisionType = String(brainNotification.decision_type || 'WAIT');
    const notificationReason = String(brainNotification.reason_code || 'NO_CONTRACT');
    const notificationCandidate = String(brainNotification.candidate_id || '--');
    const notificationLane = String(brainNotification.lane || '--');
    const watchlistCount = Array.isArray(brain.watchlist) ? brain.watchlist.length : 0;
    const candidateCount = Array.isArray(brain.generated_candidates) ? brain.generated_candidates.length : 0;
    const pollsToday = Array.isArray(pollHistory) ? pollHistory.length : 0;
    const accuracyPct = 'retired';
    const recent = decisions.slice(0, 5);
    const labeledRows = decisions.filter(d => {
        const won = resolveDecisionWon(d);
        return won === 0 || won === 1;
    });
    const fallbackLabeledCount = labeledRows.length;
    const fallbackWinCount = labeledRows.filter(d => resolveDecisionWon(d) === 1).length;
    const summaryLanes = safeParseNB(evaluationLaneSummary?.lanes, evaluationLaneSummary?.lanes || {});
    const summaryTeacherLanes = safeParseNB(evaluationLaneSummary?.teacher_lanes, evaluationLaneSummary?.teacher_lanes || {});
    const summaryTeacher = safeParseNB(evaluationLaneSummary?.teacher_summary, evaluationLaneSummary?.teacher_summary || {});
    const summaryComparison = safeParseNB(evaluationLaneSummary?.comparison_summary, evaluationLaneSummary?.comparison_summary || {});
    const summaryComparisonLanes = safeParseNB(evaluationLaneSummary?.comparison_lanes, evaluationLaneSummary?.comparison_lanes || {});
    const summaryRecommendationMix = safeParseNB(evaluationLaneSummary?.recommendation_mix_lanes, evaluationLaneSummary?.recommendation_mix_lanes || {});
    const summaryRowsToday = Number(evaluationLaneSummary?.rowsToday || 0);
    const summaryAttributedRows = Number(evaluationLaneSummary?.attributedRows || 0);
    const hasNativeLaneSummary = summaryLanes && typeof summaryLanes === 'object' && Object.keys(summaryLanes).length > 0;
    const hasNativeTeacherSummary = summaryTeacherLanes && typeof summaryTeacherLanes === 'object' && Object.keys(summaryTeacherLanes).length > 0;
    const outcomeLaneStats = hasNativeLaneSummary ? {
        NF_intraday: { index: 'NF', mode: 'intraday', rows: Number(summaryLanes.NF_intraday?.rows || 0), labeled: Number(summaryLanes.NF_intraday?.labeled || 0), wins: Number(summaryLanes.NF_intraday?.wins || 0) },
        NF_swing: { index: 'NF', mode: 'swing', rows: Number(summaryLanes.NF_swing?.rows || 0), labeled: Number(summaryLanes.NF_swing?.labeled || 0), wins: Number(summaryLanes.NF_swing?.wins || 0) },
        BNF_intraday: { index: 'BNF', mode: 'intraday', rows: Number(summaryLanes.BNF_intraday?.rows || 0), labeled: Number(summaryLanes.BNF_intraday?.labeled || 0), wins: Number(summaryLanes.BNF_intraday?.wins || 0) },
        BNF_swing: { index: 'BNF', mode: 'swing', rows: Number(summaryLanes.BNF_swing?.rows || 0), labeled: Number(summaryLanes.BNF_swing?.labeled || 0), wins: Number(summaryLanes.BNF_swing?.wins || 0) }
    } : buildMlLaneStatsFromOutcomes(evaluationOutcomes, brainSnapshots);
    for (const lane of Object.values(outcomeLaneStats)) {
        lane.winRate = lane.labeled > 0 ? ((lane.wins / lane.labeled) * 100) : null;
    }
    const fallbackLaneStats = buildMlLaneStats(decisions);
    const teacherLaneStats = hasNativeTeacherSummary ? {
        NF_intraday: { rows: Number(summaryTeacherLanes.NF_intraday?.rows || 0), successes: Number(summaryTeacherLanes.NF_intraday?.successes || 0), successRatePct: Number(summaryTeacherLanes.NF_intraday?.successRatePct || 0), expectancyR: Number(summaryTeacherLanes.NF_intraday?.expectancyR || 0), avgCapturedPct: Number(summaryTeacherLanes.NF_intraday?.avgCapturedPct || 0), breakEvenWinRatePct: Number(summaryTeacherLanes.NF_intraday?.breakEvenWinRatePct || 0), worthTrading: summaryTeacherLanes.NF_intraday?.worthTrading === true, sampleUncertain: summaryTeacherLanes.NF_intraday?.sampleUncertain === true || summaryTeacherLanes.NF_intraday?.sample_uncertain === true, distinctSessionCount: Number(summaryTeacherLanes.NF_intraday?.distinctSessionCount ?? summaryTeacherLanes.NF_intraday?.distinct_session_count ?? 0) },
        NF_swing: { rows: Number(summaryTeacherLanes.NF_swing?.rows || 0), successes: Number(summaryTeacherLanes.NF_swing?.successes || 0), successRatePct: Number(summaryTeacherLanes.NF_swing?.successRatePct || 0), expectancyR: Number(summaryTeacherLanes.NF_swing?.expectancyR || 0), avgCapturedPct: Number(summaryTeacherLanes.NF_swing?.avgCapturedPct || 0), breakEvenWinRatePct: Number(summaryTeacherLanes.NF_swing?.breakEvenWinRatePct || 0), worthTrading: summaryTeacherLanes.NF_swing?.worthTrading === true, sampleUncertain: summaryTeacherLanes.NF_swing?.sampleUncertain === true || summaryTeacherLanes.NF_swing?.sample_uncertain === true, distinctSessionCount: Number(summaryTeacherLanes.NF_swing?.distinctSessionCount ?? summaryTeacherLanes.NF_swing?.distinct_session_count ?? 0) },
        BNF_intraday: { rows: Number(summaryTeacherLanes.BNF_intraday?.rows || 0), successes: Number(summaryTeacherLanes.BNF_intraday?.successes || 0), successRatePct: Number(summaryTeacherLanes.BNF_intraday?.successRatePct || 0), expectancyR: Number(summaryTeacherLanes.BNF_intraday?.expectancyR || 0), avgCapturedPct: Number(summaryTeacherLanes.BNF_intraday?.avgCapturedPct || 0), breakEvenWinRatePct: Number(summaryTeacherLanes.BNF_intraday?.breakEvenWinRatePct || 0), worthTrading: summaryTeacherLanes.BNF_intraday?.worthTrading === true, sampleUncertain: summaryTeacherLanes.BNF_intraday?.sampleUncertain === true || summaryTeacherLanes.BNF_intraday?.sample_uncertain === true, distinctSessionCount: Number(summaryTeacherLanes.BNF_intraday?.distinctSessionCount ?? summaryTeacherLanes.BNF_intraday?.distinct_session_count ?? 0) },
        BNF_swing: { rows: Number(summaryTeacherLanes.BNF_swing?.rows || 0), successes: Number(summaryTeacherLanes.BNF_swing?.successes || 0), successRatePct: Number(summaryTeacherLanes.BNF_swing?.successRatePct || 0), expectancyR: Number(summaryTeacherLanes.BNF_swing?.expectancyR || 0), avgCapturedPct: Number(summaryTeacherLanes.BNF_swing?.avgCapturedPct || 0), breakEvenWinRatePct: Number(summaryTeacherLanes.BNF_swing?.breakEvenWinRatePct || 0), worthTrading: summaryTeacherLanes.BNF_swing?.worthTrading === true, sampleUncertain: summaryTeacherLanes.BNF_swing?.sampleUncertain === true || summaryTeacherLanes.BNF_swing?.sample_uncertain === true, distinctSessionCount: Number(summaryTeacherLanes.BNF_swing?.distinctSessionCount ?? summaryTeacherLanes.BNF_swing?.distinct_session_count ?? 0) }
    } : {
        NF_intraday: { rows: 0, successes: 0 }, NF_swing: { rows: 0, successes: 0 },
        BNF_intraday: { rows: 0, successes: 0 }, BNF_swing: { rows: 0, successes: 0 }
    };
    const outcomeLaneTotal = Object.values(outcomeLaneStats).reduce((sum, lane) => sum + (lane.labeled || 0), 0);
    const teacherLaneTotal = Object.values(teacherLaneStats).reduce((sum, lane) => sum + (lane.rows || 0), 0);
    const persistedOutcomeRows = Number.isFinite(evaluationOutcomeCount) ? evaluationOutcomeCount : 0;
    // ML eval count correction (2 Nov 2026): training progress comes ONLY from the native
    // chosen-primary contract (training_label_progress). Persisted/un-attributed outcome
    // counts and secondary/alternative rows are research quantities and never labels.
    const trainingProgress = mlTrainingLabelProgressView(evaluationLaneSummary?.training_label_progress, {
        evaluationPhaseRaw, persistedOutcomeRows, summaryRowsToday, summaryAttributedRows,
        displayedSessionDate: evaluationTargetDate,
        displayedLabelsSaved: labelsSaved,
        persistedOutcomeRunDate: String(service.evaluationDoneDate || '')
    });
    const labeledCount = trainingProgress.labeledCount;
    const winCount = trainingProgress.winCount;
    const labeledWinRate = trainingProgress.winRateText;
    const teacherSuccessCount = hasNativeTeacherSummary
        ? Number(summaryTeacher?.successes || 0)
        : Object.values(teacherLaneStats).reduce((sum, lane) => sum + (lane.successes || 0), 0);
    const teacherSuccessRatePct = hasNativeTeacherSummary
        ? Number(summaryTeacher?.successRatePct || 0)
        : (teacherLaneTotal > 0 ? (teacherSuccessCount / teacherLaneTotal) * 100 : 0);
    // Batch D corrective: chosen reporting comes only from native teacher_summary,
    // whose row/session/rate metrics share one primary teacher_v1 gradeable population.
    const teacherDistinctSessions = hasNativeTeacherSummary ? Number(
        summaryTeacher?.distinctSessionCount ?? summaryTeacher?.distinct_session_count ?? 0
    ) : null;
    const teacherNetProfitableRate = hasNativeTeacherSummary ? (
        summaryTeacher?.netProfitableRatePct ?? summaryTeacher?.net_profitable_rate ?? null
    ) : null;
    const teacherSampleUncertain = hasNativeTeacherSummary
        ? (summaryTeacher?.sampleUncertain === true || summaryTeacher?.sample_uncertain === true)
        : true;
    const teacherProfitabilityVerdict = teacherSampleUncertain
        ? null
        : (summaryTeacher?.profitabilityVerdict ?? summaryTeacher?.profitability_verdict ?? null);
    const teacherExpectancyR = hasNativeTeacherSummary
        ? Number(summaryTeacher?.expectancyR || 0)
        : (teacherLaneTotal > 0 ? Object.values(teacherLaneStats).reduce((sum, lane) => sum + ((lane.expectancyR || 0) * (lane.rows || 0)), 0) / teacherLaneTotal : 0);
    const teacherBreakEvenPct = hasNativeTeacherSummary
        ? Number(summaryTeacher?.breakEvenWinRatePct || 0)
        : 0;
    const teacherAvgCapturedPct = hasNativeTeacherSummary
        ? Number(summaryTeacher?.avgCapturedPct || 0)
        : (teacherLaneTotal > 0 ? Object.values(teacherLaneStats).reduce((sum, lane) => sum + ((lane.avgCapturedPct || 0) * (lane.rows || 0)), 0) / teacherLaneTotal : 0);
    const teacherTradeableBucketCount = Number(summaryTeacher?.tradeableBucketCount || 0);
    const teacherBucketCount = Number(summaryTeacher?.bucketCount || 0);
    const teacherWorthTrading = summaryTeacher?.worthTrading === true;
    const recommendationMixTotal = Object.values(summaryRecommendationMix || {}).reduce((sum, lane) => sum + (Number(lane?.rows || 0)), 0);
    const comparisonLegacyWinRatePct = Number(summaryComparison?.legacyWinRatePct || 0);
    const comparisonTeacherSuccessRatePct = Number(summaryComparison?.teacherSuccessRatePct || 0);
    const comparisonTeacherExpectancyR = Number(summaryComparison?.teacherExpectancyR || 0);
    const comparisonTeacherBreakEvenPct = Number(summaryComparison?.teacherBreakEvenWinRatePct || 0);
    const comparisonTeacherRows = Number(summaryComparison?.teacherPrimaryRows || 0);
    const comparisonLegacyRows = Number(summaryComparison?.legacyPrimaryLabeled || 0);
    const comparisonWinRateDeltaPts = Number(summaryComparison?.winRateDeltaPts || 0);
    const evaluationEmptySession = Boolean(
        evaluationDone &&
        !postCloseArtifactsPending &&
        Number(evaluationProducedCount || 0) === 0 &&
        Number(evaluationOutcomeCount || 0) === 0
    );
    const evaluationIncompleteMessage = incompleteSession
        ? `Session integrity is broken${coverageIntegrityIssue ? ` (${coverageIntegrityIssue})` : ''}. Normal teacher evaluation is blocked for this session.`
        : '';
    const researchOk = teacherResearchReport?.ok === true;
    const researchArtifactMissing = evaluationDone && !postCloseArtifactsPending && Number(evaluationProducedCount || 0) > 0 && !researchOk;
    const researchPendingMessage = postCloseArtifactsPending
        ? 'Session research report is pending for today. It is produced only after the post-close day evaluation completes.'
        : (incompleteSession
            ? 'No teacher research report was generated because this session failed integrity checks before normal post-close evaluation.'
        : (researchArtifactMissing
            ? 'Teacher research artifact is unavailable for this completed evaluation. Outcome summaries are present, but the session research report could not be loaded.'
        : (evaluationEmptySession
            ? 'No teacher research report was generated because this session ended with no evaluable candidate legs and zero teacher outcome rows.'
            : 'Session research report is not available yet. It is produced after a completed day evaluation and compares the chosen candidate against the full generated candidate menu.')));
    const teacherReportPendingNotFailed = postCloseArtifactsPending && teacherResearchStatus === 'FAILED' && teacherResearchError === 'LOCAL_REPORT_NOT_AVAILABLE';
    const researchPvb = safeParseNB(teacherResearchReport?.primary_vs_best, teacherResearchReport?.primary_vs_best || {});
    const researchMarket = safeParseNB(teacherResearchReport?.market, teacherResearchReport?.market || {});
    const researchBrain = safeParseNB(teacherResearchReport?.brain_behavior, teacherResearchReport?.brain_behavior || {});
    const researchTeacher = safeParseNB(teacherResearchReport?.teacher_outcomes, teacherResearchReport?.teacher_outcomes || {});
    const researchIntegrity = safeParseNB(teacherResearchReport?.integrity_summary, teacherResearchReport?.integrity_summary || {});
    const researchStage2A = safeParseNB(teacherResearchReport?.stage2a_shadow, teacherResearchReport?.stage2a_shadow || {});
    const researchPrimary = safeParseNB(researchTeacher?.primary, researchTeacher?.primary || {});
    const researchByStrategy = safeParseNB(researchTeacher?.by_strategy, researchTeacher?.by_strategy || {});
    const researchVix = safeParseNB(researchMarket?.vix, researchMarket?.vix || {});
    const researchBnf = safeParseNB(researchMarket?.bnf, researchMarket?.bnf || {});
    const researchNf = safeParseNB(researchMarket?.nf, researchMarket?.nf || {});
    const researchGeneratedCounts = safeParseNB(researchBrain?.generated_type_counts, researchBrain?.generated_type_counts || {});
    const researchPrimaryCounts = safeParseNB(researchBrain?.primary_type_counts, researchBrain?.primary_type_counts || {});
    const researchBestCounts = safeParseNB(researchPvb?.best_type_counts, researchPvb?.best_type_counts || {});
    const researchFmt = (value, digits = 1, suffix = '') => Number.isFinite(Number(value)) ? `${Number(value).toFixed(digits)}${suffix}` : '--';
    const researchCountPairs = (obj) => Object.entries(obj || {})
        .sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0))
        .slice(0, 4)
        .map(([key, count]) => `${key} ${count}`)
        .join(' · ') || '--';
    const researchStrategyLine = Object.entries(researchByStrategy || {})
        .filter(([, row]) => Number(row?.rows || 0) > 0)
        .sort((a, b) => Number(b[1]?.rows || 0) - Number(a[1]?.rows || 0))
        .slice(0, 3)
        .map(([key, row]) => `${key} ${Number(row?.rows || 0)} @ ${researchFmt(row?.avg_r, 2, 'R')}`)
        .join(' · ') || '--';
    const researchIntegrityCounts = safeParseNB(researchIntegrity?.counts, researchIntegrity?.counts || {});
    const researchGradeableTeacherRows = Number(researchIntegrity?.gradeable_teacher_rows || 0);
    const researchGradeablePrimaryRows = Number(researchIntegrity?.gradeable_primary_rows || 0);
    const researchFailIntegrityRows = Number(researchIntegrityCounts?.FAIL || 0);
    const researchNoGradeableTeacherOutcomes = researchOk && Number(teacherResearchReport?.outcome_count || 0) > 0 && researchGradeableTeacherRows === 0;
    const researchStage2AModeCounts = safeParseNB(researchStage2A?.mode_counts, researchStage2A?.mode_counts || {});
    const researchStage2AChosenCoverage = safeParseNB(researchStage2A?.chosen_coverage_counts, researchStage2A?.chosen_coverage_counts || {});
    const researchStage2AModeLine = Object.entries(researchStage2AModeCounts || {})
        .sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0))
        .map(([key, count]) => `${key} ${count}`)
        .join(' · ') || '--';
    const researchStage2ACoverageLine = Object.entries(researchStage2AChosenCoverage || {})
        .sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0))
        .map(([key, count]) => `${key} ${count}`)
        .join(' · ') || '--';
    const stage2aAuditReady = researchOk && Number(researchStage2A.snapshot_count || 0) > 0;
    const stage2aAuditChangeRateText = researchStage2A.shadow_change_rate_pct != null
        ? researchFmt(researchStage2A.shadow_change_rate_pct, 1, '%')
        : '--';
    const stage2aAuditAvgBucketText = researchStage2A.chosen_avg_teacher_bucket_n != null
        ? researchFmt(researchStage2A.chosen_avg_teacher_bucket_n, 1)
        : '--';
    const stage2aAuditAvgTeacherRText = researchStage2A.chosen_avg_teacher_r != null
        ? researchFmt(researchStage2A.chosen_avg_teacher_r, 3, 'R')
        : '--';
    const stage2aAuditStatus = String(researchStage2A.audit_status || (stage2aAuditReady ? 'COLLECT_MORE_SHADOW' : 'NO_EVIDENCE')).toUpperCase();
    const stage2aAuditColor = stage2aAuditStatus === 'READY_FOR_MANUAL_REVIEW'
        ? 'var(--green)'
        : (stage2aAuditStatus === 'NO_EVIDENCE' ? 'var(--warn)' : 'var(--accent)');
    const stage2aAuditBlocked = Array.isArray(researchStage2A?.blocked_reasons) ? researchStage2A.blocked_reasons : [];
    const stage2aAuditPendingMessage = postCloseArtifactsPending
        ? 'Stage 2A shadow audit is pending until the post-close teacher research artifact is generated.'
        : (incompleteSession
            ? 'Stage 2A shadow audit is not applicable because this session failed integrity checks before normal post-close evaluation.'
        : (researchArtifactMissing
            ? 'Stage 2A shadow audit is unavailable because the teacher research artifact could not be loaded for this completed evaluation.'
        : (researchOk
            ? 'No Stage 2A snapshot evidence was found in the current research artifact.'
            : 'Stage 2A shadow audit becomes available from the daily teacher research artifact after evaluation completes.')));
    const classAGate = safeParseNB(teacherResearchReport?.class_a_gate, teacherResearchReport?.class_a_gate || {});
    const classAGateHasData = Boolean(classAGate?.status) && !postCloseArtifactsPending;
    const classAGateStatus = String(
        postCloseArtifactsPending ? 'PENDING' : (classAGateHasData ? classAGate.status : (incompleteSession ? 'N/A' : (researchArtifactMissing ? 'UNAVAILABLE' : (evaluationEmptySession ? 'N/A' : 'FAIL'))))
    ).toUpperCase();
    // G3/R1: zero chosen primaries is "no baseline", a COMPARISON status (not profitability or training
    // success). The readback/integrity assurance is shown only when it is bound to verified evidence:
    // (a) the research report's session equals the selected evaluation session, (b) the CURRENT run's
    // outcome_persistence stage is verified (a positive counter alone is not readback proof), and (c) when
    // both the report and the service carry a run identity, they agree. Missing proof -> UNVERIFIED wording;
    // a real failure (integrity FAIL rows, failed persistence stage, conflicting run identity) keeps FAIL.
    // Scopes differ on purpose: report outcome_count covers primary+menu teacher rows; the persisted counter
    // also includes rejected-research outcomes. They are reconciled for display, never required to be equal.
    const classAGateBlockedRaw = Array.isArray(classAGate?.blocked_reasons) ? classAGate.blocked_reasons : [];
    const classAProof = mlClassANoBaselineProof(service, teacherResearchReport);
    const classANoPrimaryShape = classAGateHasData && classAGateStatus === 'FAIL'
        && classAGateBlockedRaw.length === 1 && classAGateBlockedRaw[0] === 'no_primary_teacher_rows_were_available'
        && Number(classAGate?.primary_snapshot_count || 0) === 0 && Number(classAGate?.primary_outcome_count || 0) === 0
        && Number(classAGate?.outcome_count || 0) > 0
        && evaluationDone && !evaluationRunning && !incompleteSession && !incompleteIdentity && !incompleteH2MarketData
        && researchOk && !researchNoGradeableTeacherOutcomes && researchFailIntegrityRows === 0;
    const classANoBaseline = classANoPrimaryShape && classAProof.state === 'VERIFIED';
    const classANoBaselineUnverified = classANoPrimaryShape && classAProof.state === 'UNVERIFIED';
    const classAGateDisplay = classANoBaseline ? 'NO_BASELINE · comparison unavailable' : (classANoBaselineUnverified ? 'NO_BASELINE · readback UNVERIFIED' : classAGateStatus);
    const classAGateColor = classANoBaseline ? 'var(--accent)' : classANoBaselineUnverified ? 'var(--warn)' :
        classAGateStatus === 'PASS'
            ? 'var(--green)'
            : ((classAGateStatus === 'PENDING' || classAGateStatus === 'N/A' || classAGateStatus === 'UNAVAILABLE') ? 'var(--accent)' : 'var(--warn)');
    const classAGateBlocked = Array.isArray(classAGate?.blocked_reasons) ? classAGate.blocked_reasons : [];
    const classAGateReady = classAGateHasData && classAGateStatus === 'PASS' && classAGateBlocked.length === 0;
    const candidateDiagnostics = buildCandidatePipelineDiagnostics(brain, brainSnapshots);
    const evaluatedSessionView = evaluationDone && !evaluationRunning;
    const historicalMlView = Boolean(evaluationTargetDate) && !evaluationTargetIsToday;
    const diagnosticStageText = candidateDiagnostics.stageEntries.length > 0
        ? candidateDiagnostics.stageEntries.map(([stage, count]) => `${stage} ${count}`).join(' · ')
        : '--';
    const diagnosticReasonText = candidateDiagnostics.reasonEntries.length > 0
        ? candidateDiagnostics.reasonEntries.map(([reason, count]) => `${reason} ${count}`).join(' · ')
        : '--';
    const diagnosticIndexText = candidateDiagnostics.indexSummaries.length > 0
        ? candidateDiagnostics.indexSummaries.map(row => `${row.index} accepted ${row.accepted}/${row.total}`).join(' · ')
        : '--';
    const stage2aTableReady = stage2a.table_ready === true;
    const stage2aShadowTop = String(stage2a.shadow_top_candidate_id || '--');
    const stage2aDetTop = String(stage2a.deterministic_top_candidate_id || '--');
    const stage2aCoverageText = stage2aTableReady
        ? `covered ${Number(stage2a.covered_count || 0)} · positive ${Number(stage2a.positive_count || 0)} · thin ${Number(stage2a.thin_count || 0)} · unseen ${Number(stage2a.unseen_count || 0)}`
        : (stage2a.table_error ? `table unavailable: ${escapeHtml(String(stage2a.table_error))}` : 'table not loaded yet');

    let html = '';
    html += `
        <section class="section">
            <h2>🧠 ML Stack</h2>
            <div class="brain-card" style="border-left-color:${status.ok ? 'var(--green)' : 'var(--warn)'}">
                <div class="brain-card-header">
                    <span class="brain-icon">●</span>
                    <span class="brain-label">${status.ok ? (modelTrained ? 'Model READY' : 'Existing model READY') : 'Model NOT READY'}</span>
                    <span class="brain-strength" style="color:${status.ok ? 'var(--green)' : 'var(--warn)'}">${status.version || 'unknown'}</span>
                </div>
                <div class="brain-detail">
                    Train rows: <b>${status.nTrain || 0}</b> · Thresholds: <b>${((status.thrTake || 0) * 100).toFixed(0)} / ${((status.thrWatch || 0) * 100).toFixed(0)}</b><br>
                    Base win rate: <b>${((status.baseWr || 0) * 100).toFixed(1)}%</b> · Sample probability: <b>${((status.sampleP || 0) * 100).toFixed(1)}%</b>
                    ${status.ok && !modelTrained ? `<br><span style="color:var(--accent)">READY refers to the existing model already on the device. Model trained this run: NO. It does not mean new labels were saved, C3 is ready, or a new model was trained.</span>` : ''}
                    ${status.error ? `<br><span style="color:var(--danger)">Error: ${status.error}</span>` : ''}
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--accent)">
                <div class="brain-card-header">
                    <span class="brain-icon">📡</span>
                    <span class="brain-label">Live Brain Output</span>
                </div>
                <div class="brain-detail">
                    Action: <b>${action}</b> · Strategy: <b>${strategy}</b> · Confidence: <b>${confidence.toFixed(0)}%</b><br>
                    Watchlist: <b>${watchlistCount}</b> · Candidates: <b>${candidateCount}</b> · Polls today: <b>${pollsToday}</b><br>
                    Decision source: <b>${decisionSource}</b>${decisionReason ? ` · ${decisionReason}` : ''}
                </div>
            </div>
            <div class="brain-card" style="border-left-color:${notificationNotify ? (notificationDispatched ? 'var(--green)' : 'var(--warn)') : 'var(--accent)'}">
                <div class="brain-card-header">
                    <span class="brain-icon">🔔</span>
                    <span class="brain-label">Brain Notification Contract</span>
                </div>
                <div class="brain-detail">
                    Decision: <b>${escapeHtml(notificationDecisionType)}</b> · Notify user: <b>${notificationNotify ? 'YES' : 'NO'}</b> · Transport: <b>${escapeHtml(notificationMode.toUpperCase())}</b>${notificationNotify ? ` · Dispatched: <b>${notificationDispatched ? 'YES' : 'NO'}</b>` : ''}<br>
                    Candidate: <b>${escapeHtml(notificationCandidate)}</b> · Lane: <b>${escapeHtml(notificationLane)}</b><br>
                    Reason: <b>${escapeHtml(notificationReason)}</b>${brainNotification.reason_text ? ` · ${escapeHtml(String(brainNotification.reason_text))}` : ''}
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--warn)">
                <div class="brain-card-header">
                    <span class="brain-icon">📈</span>
                    <span class="brain-label">Evaluation Signals</span>
                </div>
                <div class="brain-detail">
                    Decision rows: <b>${decisions.length}</b> · Afternoon signal accuracy: <b>${accuracyPct}</b><br>
                    Service: <b>${service.running ? 'RUNNING' : 'STOPPED'}</b>${service.polls != null ? ` · Poll #${service.polls}` : ''}${service.lastPoll ? ` · Last poll ${service.lastPoll}` : ''}<br>
                    Day evaluation: <b style="color:${(incompleteSession || incompleteH2MarketData) ? 'var(--warn)' : (evaluationDone ? 'var(--green)' : (evaluationRunning ? 'var(--warn)' : (evaluationRetryable ? 'var(--warn)' : 'var(--text)')))}">${incompleteSession ? 'INCOMPLETE_SESSION' : ((incompleteIdentity || incompleteH2MarketData) ? evaluationPhaseRaw : (evaluationDone ? (researchOnlyEvaluation ? 'RESEARCH EVALUATION COMPLETE · 0 training labels' : 'EVALUATION_DATE_RECORDED') : (evaluationRunning ? (evaluationPhaseLabel || 'RUNNING') : (evaluationAttempt.failed ? evaluationAttempt.phase : (evaluationRetryable ? 'RETRYABLE' : 'PENDING')))))}</b> · Labels saved: <b style="color:${labelsSaved ? 'var(--green)' : (labelsSavedKnown ? 'var(--warn)' : 'var(--text)')}">${labelsSavedText}</b> · Evidence ready: <b style="color:${evidenceReady ? 'var(--green)' : 'var(--warn)'}">${evidenceReady ? 'YES' : 'NO'}</b> · Model trained this run: <b>${modelTrained ? 'YES' : 'NO'}</b> · Model validated: <b>${modelValidated ? 'YES' : 'NO'}</b> · New Paper model active: <b>${paperModelActive ? 'YES' : 'NO'}</b> · C3: <b style="color:${c3StaleForTarget ? 'var(--warn)' : (c3Verified ? 'var(--green)' : (c3Failed ? 'var(--danger)' : (c3Ineligible ? 'var(--warn)' : 'var(--text)')))}">${c3StaleForTarget ? 'STALE/UNAVAILABLE' : (c3Verified ? 'VERIFIED' : (c3Failed ? 'FAILED' : (c3Ineligible ? (c3Phase === 'SKIPPED_NO_FRAMES' ? 'SKIPPED_NO_FRAMES' : 'INELIGIBLE') : (c3Pending ? (c3Phase || 'PENDING') : (c3Phase || 'PENDING')))))}</b>${evaluationTargetDate ? ` · Session: <b>${evaluationTargetLabel || evaluationTargetDate}</b>` : ''}${evaluationOutcomeCount != null ? ` · ${mlOutcomeCountLabel(service)}: <b>${evaluationOutcomeCount}</b>` : ''}${evaluationProducedCount != null ? ` · Produced: <b>${evaluationProducedCount}</b>` : ''}${evaluationProgressTotal > 0 && !postCloseArtifactsPending ? ` · Progress: <b>${evaluationProgressText}</b>` : ''}${evaluationMessage ? `<br>${postCloseArtifactsPending ? `Waiting for post-close evaluation for ${evaluationTargetLabel || evaluationTargetDate || 'today'}.` : evaluationMessage}` : ''}${evaluationAlarmFiredForTarget ? `<br><span style="color:var(--accent)">Evaluation alarm fired for this session${evaluationAutoStartForTarget ? ` · Auto-start: ${escapeHtml(evaluationAutoStartStatus || 'UNKNOWN')}` : ''}</span>` : ''}${evaluationAutoStartPending ? `<br><span style="color:var(--warn)">Evaluation alarm fired, but no auto-start state was recorded. Treat this as scheduler evidence, not a completed evaluation.</span>` : ''}${evaluationAutoStartFailed ? `<br><span style="color:var(--warn)">Evaluation auto-start failed: ${escapeHtml(evaluationAutoStartError || 'unknown error')}</span>` : ''}${incompleteSession ? `<br><span style="color:var(--warn)">${escapeHtml(evaluationIncompleteMessage)}</span>${evaluationForceAllowed ? `<br><span style="color:var(--accent)">Force evaluation is available for advisory-only analysis. This session is excluded from promotion gates.</span>` : ''}` : ''}${teacherReportPendingNotFailed ? `<br><span style="color:var(--accent)">Teacher research artifact pending until post-close evaluation completes.</span>` : (teacherResearchStatus === 'FAILED' ? `<br><span style="color:var(--warn)">Teacher research artifact failed: ${escapeHtml(teacherResearchError || 'unknown error')}. Retry evaluation to rebuild teacher evidence.</span>` : '')}${evaluationRetryable ? `<br><span style="color:var(--warn)">Recovery is available. Retry will resume from the last completed batch or replay the final save step.</span>` : ''}${incompleteIdentity ? `<br><span style="color:var(--danger)">${escapeHtml(identityCoverage.description)}${identityCoverage.error ? ` ${escapeHtml(identityCoverage.error)}` : ''} Labels are not saved. Retry is available and will preserve the selected session.</span>` : ''}${evaluationDone && researchOnlyEvaluation ? `<br><span style="color:var(--accent)">Research evaluation complete: research outcomes were persisted, but no chosen trade decisions were labelable, so 0 training labels were saved and no model was trained. Green here refers to research persistence only, not training readiness.</span>` : ''}${incompleteH2MarketData ? `<br><span style="color:var(--danger)">Closing-window option marks are incomplete. Labels are not saved, C3 is not started, and no price is fabricated.</span>` : ''}${evaluationDone && evaluationOutcomeCount === 0 && (evaluationProducedCount || 0) > 0 ? `<br><span style="color:var(--warn)">Evaluation produced rows, but none were persisted to Supabase.</span>` : ''}${evaluationDone && (evaluationProducedCount || 0) === 0 && !incompleteSession ? `<br><span style="color:var(--warn)">No evaluable shadow teacher labels were produced from the saved recommendations for this session.</span>` : ''}${labelsSaved && c3Failed ? `<br><span style="color:var(--warn)">Labels saved, but C3 percentile finalization FAILED — evidence preparation is incomplete.</span>` : ''}${labelsSaved && c3Ineligible ? `<br><span style="color:var(--accent)">Labels saved; C3 marked ineligible from original evidence (no fabricated rows). Evidence ready only if every applicable stage is verified or explicitly ineligible. This does not mean the model trained.</span>` : ''}${c3Ineligible && c3Reason ? `<br><span style="color:var(--warn)">C3 ineligible reason: ${escapeHtml(c3ReasonCode ? `${c3ReasonCode}: ${c3Reason}` : c3Reason)}</span>` : ''}${c3Failed && (service.c3FinalizationError || c3Reason) ? `<br><span style="color:var(--danger)">C3 failed: ${escapeHtml(String(service.c3FinalizationError || c3Reason))}</span>` : ''}${c3StaleForTarget ? `<br><span style="color:var(--warn)">C3 status belongs to session ${escapeHtml(c3SessionDate)}, not the selected evaluation target ${escapeHtml(evaluationTargetDate)}. Treating C3 as unavailable for this target.</span>` : ''}${researchNoGradeableTeacherOutcomes ? `<br><span style="color:var(--warn)">Persisted rows exist, but 0 gradeable teacher outcomes passed integrity checks. Expectancy-style summaries are blocked for this session.</span>` : ''}
                    ${researchOnlyEvaluation ? '<br><span style="color:var(--warn)">Research outcomes were verified, but no trade decisions were labelable. No training labels were saved.</span>' : ''}
                    ${evaluationFailureDetails}
                </div>
            </div>
            <div class="brain-card" style="border-left-color:${researchOk ? 'var(--accent)' : 'var(--warn)'}">
                <div class="brain-card-header">
                    <span class="brain-icon">🔬</span>
                    <span class="brain-label">Daily Teacher Research</span>
                </div>
                <div class="brain-detail">
                    ${researchOk ? `
                        Session: <b>${formatSessionDateLabel(teacherResearchReport.session_date) || teacherResearchReport.session_date || '--'}</b> · Snapshots: <b>${Number(teacherResearchReport.snapshot_count || 0)}</b> · Outcomes: <b>${Number(teacherResearchReport.outcome_count || 0)}</b><br>
                        Market: VIX <b>${researchFmt(researchVix.avg, 2)}</b> (${researchFmt(researchVix.min, 2)}-${researchFmt(researchVix.max, 2)}) · BNF Δ <b>${researchFmt(researchBnf.change, 1)}</b> <br>
                        Chosen: <b>${researchCountPairs(researchPrimaryCounts)}</b> · Full menu: <b>${researchCountPairs(researchGeneratedCounts)}</b><br>
                        Chosen teacher: <b>${Number(researchPrimary.rows || 0)}</b> rows · <b>${researchFmt(researchPrimary.avg_r, 2, 'R')}</b> avg · Teacher target hit <b>${researchFmt(researchPrimary.success_rate_pct, 1, '%')}</b><br>
                        Best available: chosen best <b>${Number(researchPvb.primary_was_best || 0)}/${Number(researchPvb.snapshots_compared || 0)}</b> · Better candidate <b>${Number(researchPvb.better_candidate_available || 0)}</b> · Uplift <b>${researchFmt(researchPvb.avg_best_minus_primary_r, 3, 'R')}</b><br>
                        Stage 2A shadow: compared <b>${Number(researchStage2A.shadow_compared || 0)}</b> · top changed <b>${Number(researchStage2A.shadow_top_changed || 0)}</b>${researchStage2A.shadow_change_rate_pct != null ? ` (${researchFmt(researchStage2A.shadow_change_rate_pct, 1, '%')})` : ''} · covered snapshots <b>${Number(researchStage2A.covered_snapshot_count || 0)}</b><br>
                        Stage 2A chosen coverage: <b>${researchStage2ACoverageLine}</b> · modes <b>${researchStage2AModeLine}</b><br>
                        Best family: <b>${researchCountPairs(researchBestCounts)}</b><br>
                        Strategy outcomes: <b>${researchStrategyLine}</b>${researchNoGradeableTeacherOutcomes ? `<br><span style="color:var(--warn)">No gradeable teacher outcomes were available in this session.${researchFailIntegrityRows > 0 ? ` ${researchFailIntegrityRows} rows failed integrity.` : ''}</span>` : ''}${researchGradeableTeacherRows > 0 && researchGradeablePrimaryRows === 0 ? `<br><span style="color:var(--warn)">Teacher outcomes exist, but none belong to chosen primary rows yet.</span>` : ''}
                    ` : `
                        ${researchPendingMessage}
                    `}
                </div>
            </div>
            <div class="brain-card" style="border-left-color:${classAGateColor}">
                <div class="brain-card-header">
                    <span class="brain-icon">🧪</span>
                    <span class="brain-label">Class A Correctness Gate</span>
                </div>
                <div class="brain-detail">
                    Session: <b>${teacherResearchReport?.session_date || evaluationTargetLabel || evaluationTargetDate || '--'}</b> · Status: <b style="color:${classAGateColor}">${classAGateDisplay}</b><br>
                    Chosen snapshots: <b>${Number(classAGate?.primary_snapshot_count || 0)}</b> · Generated-ready: <b>${Number(classAGate?.generated_menu_ready_count || 0)}</b> · Rejected-ready: <b>${Number(classAGate?.rejected_menu_ready_count || 0)}</b><br>
                    Context-ready: <b>${Number(classAGate?.context_ready_count || 0)}</b> · Comparison-ready: <b>${Number(classAGate?.comparison_ready_count || 0)}</b><br>
                    Outcome rows: <b>${Number(classAGate?.outcome_count || 0)}</b> · Chosen rows: <b>${Number(classAGate?.primary_outcome_count || 0)}</b>${classANoBaseline ? `<br><span style="color:var(--accent)">No chosen (primary) recommendation existed in this session, so there is no chosen baseline to compare against the menu. Outcome readback and integrity checks passed for session ${escapeHtml(classAProof.sessionDate)}${classAProof.runId ? ` · run ${escapeHtml(classAProof.runId)}` : ''}${classAProof.runTied ? '' : ' (report carries no run identity; bound by session date and verified current-run persistence)'}. This is a comparison status only: not a profitability result and not a training success.</span>${classAProof.scopeNote ? `<br><span style="color:var(--text)">${escapeHtml(classAProof.scopeNote)}</span>` : ''}` : (classANoBaselineUnverified ? `<br><span style="color:var(--warn)">No chosen (primary) recommendation existed in this session, so there is no chosen baseline. Outcome readback is UNVERIFIED for this report: ${escapeHtml(classAProof.reasons.join('; '))}. No readback assurance is claimed; this is not a profitability or training result.</span>` : (String(classAGateStatus || '').toUpperCase() === 'FAIL' && Number(classAGate?.primary_outcome_count || 0) === 0 && Number(classAGate?.outcome_count || 0) > 0 ? `<br><span style="color:var(--warn)">Comparison blocked: no chosen (primary) recommendation existed in this session${researchFailIntegrityRows > 0 ? `, and ${researchFailIntegrityRows} outcome rows failed integrity` : ''}${(!researchOk || Number(evaluationOutcomeCount || 0) === 0) ? ', and outcome readback is not verified' : ''}${classAProof.state === 'FAILED' ? `, and ${escapeHtml(classAProof.reasons.join('; '))}` : ''}. FAIL is kept; this is not a training or profitability result.</span>` : ''))}${postCloseArtifactsPending ? `<br><span style="color:var(--accent)">This gate is evaluated only after post-close teacher research is generated for today's session.</span>` : ''}${incompleteSession ? `<br><span style="color:var(--accent)">No class-A comparison applies because this session failed integrity checks before normal evaluation.</span>` : ''}${evaluationEmptySession || classAGate?.no_class_a_session ? `<br><span style="color:var(--accent)">No class-A comparison applies for this session because the brain produced no evaluable candidate legs.</span>` : ''}${classAGateHasData && classAGateStatus !== 'N/A' ? `<br><span style="color:${classAGateReady ? 'var(--green)' : 'var(--warn)'}">${classAGateReady ? 'Baseline is complete enough for tomorrow comparison.' : 'Baseline is not complete for tomorrow comparison yet.'}</span>` : ''}${classAGateBlocked.length > 0 ? `<br><span style="color:var(--warn)">Blocked: ${classAGateBlocked.join(' · ')}</span>` : ''}
                </div>
            </div>
            <div class="brain-card" style="border-left-color:${stage2aAuditColor}">
                <div class="brain-card-header">
                    <span class="brain-icon">🧭</span>
                    <span class="brain-label">Stage 2A Shadow Audit</span>
                </div>
                <div class="brain-detail">
                    ${stage2aAuditReady ? `
                        Session: <b>${formatSessionDateLabel(teacherResearchReport.session_date) || teacherResearchReport.session_date || '--'}</b> · Status: <b style="color:${stage2aAuditColor}">${escapeHtml(stage2aAuditStatus)}</b><br>
                        Snapshots: <b>${Number(researchStage2A.snapshot_count || 0)}</b> · Table-ready: <b>${Number(researchStage2A.table_ready_count || 0)}</b><br>
                        Shadow compared: <b>${Number(researchStage2A.shadow_compared || 0)}</b> · Top changed: <b>${Number(researchStage2A.shadow_top_changed || 0)}</b> · Change rate: <b>${stage2aAuditChangeRateText}</b><br>
                        Covered snapshots: <b>${Number(researchStage2A.covered_snapshot_count || 0)}</b> · Positive snapshots: <b>${Number(researchStage2A.positive_snapshot_count || 0)}</b> · Hard WAITs: <b>${Number(researchStage2A.hard_wait_count || 0)}</b><br>
                        Chosen coverage: <b>${researchStage2ACoverageLine}</b><br>
                        Avg chosen teacher bucket n: <b>${stage2aAuditAvgBucketText}</b> · Avg chosen teacher R: <b>${stage2aAuditAvgTeacherRText}</b><br>
                        Modes seen: <b>${researchStage2AModeLine}</b>${stage2aAuditBlocked.length > 0 ? `<br><span style="color:var(--warn)">Blocked: ${stage2aAuditBlocked.map(x => escapeHtml(String(x))).join(' · ')}</span>` : ''}
                    ` : `
                        ${stage2aAuditPendingMessage}
                    `}
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--warn)">
                <div class="brain-card-header">
                    <span class="brain-icon">🧭</span>
                    <span class="brain-label">${historicalMlView ? 'Historical Snapshot Diagnostics' : 'Candidate Pipeline Diagnostics'}</span>
                </div>
                <div class="brain-detail">
                    ${incompleteSession ? `
                        Session: <b>${evaluationTargetLabel || evaluationTargetDate}</b><br>
                        Candidate diagnostics are advisory only because this session failed integrity checks before normal evaluation.
                    ` : ((historicalMlView || evaluatedSessionView) && candidateDiagnostics.source === 'live_brain_result') ? `
                        Session: <b>${evaluationTargetLabel || evaluationTargetDate}</b><br>
                        Saved snapshot diagnostics were not available for this evaluated session.<br>
                        Current live candidate diagnostics are hidden here to avoid mixing closed-market live state with evaluated-session evidence.
                    ` : `
                        Source: <b>${candidateDiagnostics.source}</b>${candidateDiagnostics.latestPollTime ? ` · Snapshot ${candidateDiagnostics.latestPollTime}` : ''} (all counters below are from this source)<br>
                        ${candidateDiagnostics.liveDiagnostics && (historicalMlView || evaluatedSessionView) ? `<span style="color:var(--accent)">Current live brain diagnostics exist but are hidden here so they are not mixed with this saved-session evidence.</span><br>` : ''}${candidateDiagnostics.liveDiagnostics && !(historicalMlView || evaluatedSessionView) ? `<span style="color:var(--accent)">Live brain now (separate, not part of the saved snapshot): authority ${candidateDiagnostics.liveDiagnostics.authorityActive ? 'ACTIVE' : 'inactive'} · BNF <b>${candidateDiagnostics.liveDiagnostics.menu.BNF}</b> · watchlist <b>${candidateDiagnostics.liveDiagnostics.watchlistCount}</b></span><br>` : ''}
                        ${candidateDiagnostics.authorityActive ? `
                        Index authority menu (decides admission) · latest: BNF <b>${candidateDiagnostics.authorityLatest.BNF}</b> · day (${candidateDiagnostics.loadedSnapshotCount} loaded saved snapshot${candidateDiagnostics.loadedSnapshotCount === 1 ? '' : 's'}): BNF <b>${candidateDiagnostics.authorityDay.BNF}</b> (BNF only)<br>
                        <span style="color:var(--accent)">New entries stop after 15:15 IST: a snapshot taken after the cutoff shows 0 authority candidates by design, not a day-wide result.</span><br>
                        Authority watchlist (the constructed authority candidates, not legacy): <b>${candidateDiagnostics.watchlistCount}</b><br>
                        Legacy generator · <b>evidence only</b> (retired; it neither builds nor blocks the authority menu): retained rejection stats <b>${candidateDiagnostics.legacyEvidence.rejected}</b><br>
                        Legacy trace accepted: <b>${candidateDiagnostics.acceptedTrace}</b> · Legacy trace rejected: <b>${candidateDiagnostics.rejectedTrace}</b><br>
                        ${candidateDiagnostics.skipReason ? `Legacy skip reason: <b>${candidateDiagnostics.skipReason}</b>${candidateDiagnostics.skipReasonCode ? ` (${candidateDiagnostics.skipReasonCode})` : ''}<br>` : ''}
                        Legacy by index: <b>${diagnosticIndexText}</b><br>
                        Legacy rejection stages (evidence only): <b>${diagnosticStageText}</b><br>
                        Legacy rejection reasons (evidence only): <b>${diagnosticReasonText}</b>
                        ` : `
                        Generated: <b>${candidateDiagnostics.generatedCount}</b> · Watchlist: <b>${candidateDiagnostics.watchlistCount}</b> · Rejected: <b>${candidateDiagnostics.rejectedCount}</b><br>
                        Trace accepted: <b>${candidateDiagnostics.acceptedTrace}</b> · Trace rejected: <b>${candidateDiagnostics.rejectedTrace}</b><br>
                        ${candidateDiagnostics.skipReason ? `Skip reason: <b>${candidateDiagnostics.skipReason}</b>${candidateDiagnostics.skipReasonCode ? ` (${candidateDiagnostics.skipReasonCode})` : ''}<br>` : ''}
                        By index: <b>${diagnosticIndexText}</b><br>
                        Top rejection stages: <b>${diagnosticStageText}</b><br>
                        Top rejection reasons: <b>${diagnosticReasonText}</b>
                        ${candidateDiagnostics.generatedCount === 0 && candidateDiagnostics.rejectedCount > 0 ? `<br><span style="color:var(--warn)">The brain saw candidate attempts, but none survived the gate waterfall into generated/watchlist payloads.</span>` : ''}
                        ${candidateDiagnostics.generatedCount === 0 && candidateDiagnostics.rejectedCount === 0 && candidateDiagnostics.skipReason ? `<br><span style="color:var(--warn)">Generation was skipped before the gate waterfall. Fix the upstream contract named in the skip reason.</span>` : ''}
                        `}
                    `}
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--accent)">
                <div class="brain-card-header">
                    <span class="brain-icon">🧪</span>
                    <span class="brain-label">Teacher v1 Shadow Review</span>
                </div>
                <div class="brain-detail">
                    Chosen rows: <b>${teacherLaneTotal}</b> · Distinct sessions: <b>${teacherDistinctSessions != null ? teacherDistinctSessions : '--'}</b> · Teacher target hit: <b>${teacherLaneTotal > 0 ? `${teacherSuccessRatePct.toFixed(1)}%` : '--'}</b> · Net profitable: <b>${teacherNetProfitableRate != null && teacherLaneTotal > 0 ? `${Number(teacherNetProfitableRate).toFixed(1)}%` : '--'}</b> · Sample: <b>${teacherSampleUncertain ? 'UNCERTAIN' : 'MULTI-SESSION'}</b>${teacherProfitabilityVerdict ? ` · Profitability verdict: <b>${escapeHtml(String(teacherProfitabilityVerdict))}</b>` : ''}<br>
                    Expectancy: <b>${teacherLaneTotal > 0 ? `${teacherExpectancyR.toFixed(2)}R` : '--'}</b> · Break-even win rate: <b>${teacherLaneTotal > 0 ? `${teacherBreakEvenPct.toFixed(1)}%` : '--'}</b><br>
                    Avg captured: <b>${teacherLaneTotal > 0 ? `${teacherAvgCapturedPct.toFixed(1)}%` : '--'}</b> · Bucket gate: <b>${teacherBucketCount > 0 ? `${teacherTradeableBucketCount}/${teacherBucketCount}` : '--'}</b>${teacherBucketCount > 0 && !teacherSampleUncertain ? ` · Verdict: <b style="color:${teacherWorthTrading ? 'var(--green)' : 'var(--warn)'}">${teacherWorthTrading ? 'POSITIVE EXPECTANCY' : 'NOT WORTH RISK YET'}</b>` : (teacherBucketCount > 0 ? ' · Verdict withheld: <b>INSUFFICIENT SESSIONS</b>' : '')}<br>
                    Label version: <b>${summaryTeacher?.labelVersion || 'teacher_v1'}</b> · Scope: <b>managed exit, chosen-candidate view</b>
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--warn)">
                <div class="brain-card-header">
                    <span class="brain-icon">⚖️</span>
                    <span class="brain-label">Old vs Honest Teacher</span>
                </div>
                <div class="brain-detail">
                    Legacy chosen win rate: <b>${comparisonLegacyRows > 0 ? `${comparisonLegacyWinRatePct.toFixed(1)}%` : '--'}</b> · Teacher target hit: <b>${comparisonTeacherRows > 0 ? `${comparisonTeacherSuccessRatePct.toFixed(1)}%` : '--'}</b><br>
                    Honest expectancy: <b>${comparisonTeacherRows > 0 ? `${comparisonTeacherExpectancyR.toFixed(2)}R` : '--'}</b> · Honest BE win rate: <b>${comparisonTeacherRows > 0 ? `${comparisonTeacherBreakEvenPct.toFixed(1)}%` : '--'}</b><br>
                    Delta: <b style="color:${comparisonWinRateDeltaPts >= 0 ? 'var(--green)' : 'var(--warn)'}">${comparisonTeacherRows > 0 ? `${comparisonWinRateDeltaPts.toFixed(1)} pts` : '--'}</b> · Scope: <b>${summaryComparison?.scope || 'primary_only_old_vs_teacher_shadow'}</b>
                </div>
                <div style="overflow-x:auto;margin-top:8px">
                    <table style="width:100%;border-collapse:collapse;font-size:12px">
                        <thead>
                            <tr>
                                <th style="text-align:left;padding:6px 4px;color:var(--text-muted)">Lane</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">Old WR</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">Teacher SR</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">Exp R</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">BE win</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${[
                                ['BNF_intraday', 'BNF intraday'],
                                ['BNF_swing', 'BNF swing']
                            ].map(([key, label]) => {
                                const row = summaryComparisonLanes[key] || {};
                                const oldWr = Number(row.legacyLabeled || 0) > 0 ? `${Number(row.legacyWinRatePct || 0).toFixed(1)}%` : '--';
                                const newSr = Number(row.teacherRows || 0) > 0 ? `${Number(row.teacherSuccessRatePct || 0).toFixed(1)}%` : '--';
                                const expR = Number(row.teacherRows || 0) > 0 ? `${Number(row.teacherExpectancyR || 0).toFixed(2)}R` : '--';
                                const beWr = Number(row.teacherRows || 0) > 0 ? `${Number(row.teacherBreakEvenWinRatePct || 0).toFixed(1)}%` : '--';
                                return `
                                    <tr>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border)"><b>${label}</b></td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${oldWr}</td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${newSr}</td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${expR}</td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${beWr}</td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--green)">
                <div class="brain-card-header">
                    <span class="brain-icon">🎯</span>
                    <span class="brain-label">Paper Training Progress</span>
                </div>
                <div class="brain-detail">
                    Verified chosen training labels (this session): <b>${labeledCount}</b> · Win rate: <b>${labeledWinRate}</b><br>
                    Verified chosen wins (this session): <b>${trainingProgress.winCountText}</b><br>
                    Status: <b>${trainingProgress.statusText}</b><br>
                    ${trainingProgress.perIndexHtml}
                    ${trainingProgress.researchHtml}
                    Scope: <b>${escapeHtml(trainingProgress.scopeText)}</b> · Source: <b>${escapeHtml(trainingProgress.sourceText)}</b>
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--accent)">
                <div class="brain-card-header">
                    <span class="brain-icon">🧭</span>
                    <span class="brain-label">4-Lane Teacher Matrix</span>
                </div>
                <div class="brain-detail">
                    Teacher metrics are expectancy-first. Teacher target hit means the managed exit actually captured the target; net profitability is reported separately.
                    ${teacherLaneTotal === 0 ? `<br><span style="color:var(--warn)">No teacher_v1 chosen rows are available yet for lane-level reporting.</span>` : ''}
                </div>
                <div style="overflow-x:auto;margin-top:8px">
                    <table style="width:100%;border-collapse:collapse;font-size:12px">
                        <thead>
                            <tr>
                                <th style="text-align:left;padding:6px 4px;color:var(--text-muted)">Lane</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">Rows</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">Teacher target hit</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">Exp R</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">BE win</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">Worth</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${[
                                ['BNF_intraday', 'BNF intraday'],
                                ['BNF_swing', 'BNF swing']
                            ].map(([key, label]) => {
                                const lane = teacherLaneStats[key] || {};
                                const successRate = Number.isFinite(lane.successRatePct) && lane.rows > 0 ? `${lane.successRatePct.toFixed(1)}%` : '--';
                                const expectancy = Number.isFinite(lane.expectancyR) && lane.rows > 0 ? `${lane.expectancyR.toFixed(2)}R` : '--';
                                const breakEven = Number.isFinite(lane.breakEvenWinRatePct) && lane.rows > 0 ? `${lane.breakEvenWinRatePct.toFixed(1)}%` : '--';
                                const worth = lane.rows > 0 ? (lane.sampleUncertain ? 'UNCERTAIN' : (lane.worthTrading ? 'YES' : 'NO')) : '--';
                                return `
                                    <tr>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border)"><b>${label}</b></td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${lane.rows || 0}</td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${successRate}</td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${expectancy}</td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${breakEven}</td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right;color:${lane.worthTrading && !lane.sampleUncertain ? 'var(--green)' : 'var(--warn)'}">${worth}</td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--accent)">
                <div class="brain-card-header">
                    <span class="brain-icon">🧩</span>
                    <span class="brain-label">Chosen vs Candidate Menu</span>
                </div>
                <div class="brain-detail">
                    This view shows the chosen candidate and the remaining evaluated alternatives for the same session. Both are important evidence: chosen rows show what the brain selected, while alternatives show what else was available.
                    <br>
                    Session rows: <b>${recommendationMixTotal}</b>
                </div>
                <div style="overflow-x:auto;margin-top:8px">
                    <table style="width:100%;border-collapse:collapse;font-size:12px">
                        <thead>
                            <tr>
                                <th style="text-align:left;padding:6px 4px;color:var(--text-muted)">Lane</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">Rows</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">Chosen</th>
                                <th style="text-align:right;padding:6px 4px;color:var(--text-muted)">Alternatives</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${[
                                ['BNF_intraday', 'BNF intraday'],
                                ['BNF_swing', 'BNF swing']
                            ].map(([key, label]) => {
                                const lane = summaryRecommendationMix[key] || {};
                                const rows = Number(lane.rows || 0);
                                const primaryRows = Number(lane.primaryRows || 0);
                                const secondaryRows = Number(lane.secondaryRows || 0);
                                return `
                                    <tr>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border)"><b>${label}</b></td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${rows}</td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${primaryRows}</td>
                                        <td style="padding:6px 4px;border-top:1px solid var(--border);text-align:right">${secondaryRows}</td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--accent)">
                <div class="brain-card-header">
                    <span class="brain-icon">🧩</span>
                    <span class="brain-label">Execution Infra State</span>
                </div>
                <div class="brain-detail">
                    Instrument keys: <b>${infra.instrumentKeyPresentRows || 0}/${infra.instrumentKeyRows || 0}</b> · Flow: <b>${infra.instrumentKeyFlowOk ? 'OK' : 'MISSING'}</b><br>
                    Token: <b>${infra.tokenReady ? 'READY' : 'MISSING'}</b> · Sandbox: <b>${infra.sandboxEnabled ? 'ON' : 'OFF'}</b> · Proxy: <b>${infra.proxyConfigured ? 'CONFIGURED' : 'NOT SET'}</b><br>
                    Readiness: Paper <b>${infra.paperReady ? 'READY' : 'WAIT'}</b> · Sandbox <b>${infra.sandboxReady ? 'READY' : 'WAIT'}</b> · Live <b>${infra.liveReady ? 'READY' : 'WAIT'}</b>
                    ${infra.error ? `<br><span style="color:var(--danger)">Error: ${infra.error}</span>` : ''}
                </div>
            </div>
        </section>
    `;

    html += `
        <section class="section">
            <h2>⚙️ ML Controls</h2>
            <div class="v1-trade-btns" style="margin-top:0">
                <button onclick="triggerRefreshMLStatus()" class="btn-primary" style="flex:1;padding:8px 10px;font-size:12px">↻ Refresh Status</button>
                <button onclick="triggerMLRetrain()" class="btn-paper" style="flex:1;padding:8px 10px">📊 ML Status</button>
                <button onclick="${evaluationButtonAction}" class="btn-paper" style="flex:1;padding:8px 10px;font-size:12px;${evaluationButtonDisabled ? 'opacity:.55;pointer-events:none' : ''}" ${evaluationButtonDisabled ? 'disabled' : ''}>${evaluationButtonText}</button>
            </div>
            ${mlStatusRefreshText ? `<div class="brain-detail" style="margin-top:6px;color:var(--text-muted)">Status refreshed: ${mlStatusRefreshText}</div>` : ''}
            <div class="brain-card" style="border-left-color:var(--accent);margin-top:8px">
                <div class="brain-card-header">
                    <span class="brain-icon">🛠</span>
                    <span class="brain-label">Execution Settings</span>
                </div>
                <div class="brain-detail">
                    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
                        <button onclick="setExecutionSandboxFromUI(true)" class="btn-primary" style="padding:7px 10px;font-size:11px;${infra.sandboxEnabled ? '' : 'opacity:.75'}">Sandbox ON</button>
                        <button onclick="setExecutionSandboxFromUI(false)" class="btn-paper" style="padding:7px 10px;font-size:11px;${infra.sandboxEnabled ? 'opacity:.75' : ''}">Sandbox OFF</button>
                    </div>
                    <div style="margin-top:8px">
                        <input id="execution-proxy-url" type="text" class="input-field" placeholder="https://your-relay-host:8443" value="${String(proxyUrl).replace(/"/g, '&quot;')}">
                        <div class="v1-trade-btns" style="margin-top:6px">
                            <button onclick="saveOrderProxyUrlFromUI()" class="btn-primary" style="padding:7px 10px;font-size:11px">Save Proxy URL</button>
                        </div>
                    </div>
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--accent);margin-top:8px">
                <div class="brain-card-header">
                    <span class="brain-icon">🔔</span>
                    <span class="brain-label">Notification Routing</span>
                </div>
                <div class="brain-detail">
                    Trading notification transport is controlled here. Shadow records the brain contract without dispatching a user alert.
                    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
                        <button onclick="setNotificationTransportModeFromUI('live')" class="btn-primary" style="padding:7px 10px;font-size:11px;${notificationMode === 'live' ? '' : 'opacity:.75'}">Live ON</button>
                        <button onclick="setNotificationTransportModeFromUI('shadow')" class="btn-paper" style="padding:7px 10px;font-size:11px;${notificationMode === 'shadow' ? '' : 'opacity:.75'}">Shadow ONLY</button>
                    </div>
                    <div style="margin-top:6px;color:var(--text-muted)">
                        Current mode: <b>${escapeHtml(notificationMode.toUpperCase())}</b>${notificationNotify ? ` · Last contract dispatched: <b>${notificationDispatched ? 'YES' : 'NO'}</b>` : ''}
                    </div>
                </div>
            </div>
            <div class="brain-card" style="border-left-color:var(--accent);margin-top:8px">
                <div class="brain-card-header">
                    <span class="brain-icon">🧭</span>
                    <span class="brain-label">Stage 2A Teacher Guard</span>
                </div>
                <div class="brain-detail">
                    Paper mode applies covered teacher expectancy as a bounded ranking modifier. It never creates a hard WAIT; unseen, thin, and low-confidence buckets remain neutral.
                    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
                        <button onclick="setStage2AGuardModeFromUI('off')" class="btn-paper" style="padding:7px 10px;font-size:11px;${stage2aMode === 'off' ? '' : 'opacity:.75'}">Off</button>
                        <button onclick="setStage2AGuardModeFromUI('paper')" class="btn-primary" style="padding:7px 10px;font-size:11px;${stage2aMode === 'paper' ? '' : 'opacity:.75'}">Paper active</button>
                        <button onclick="setStage2AGuardModeFromUI('shadow')" class="btn-paper" style="padding:7px 10px;font-size:11px;${stage2aMode === 'shadow' ? '' : 'opacity:.75'}">Shadow</button>
                        <button onclick="setStage2AGuardModeFromUI('live')" class="btn-paper" style="padding:7px 10px;font-size:11px;${stage2aMode === 'live' ? '' : 'opacity:.75'}">Live</button>
                    </div>
                    <div style="margin-top:6px;color:var(--text-muted)">
                        Current mode: <b>${escapeHtml(stage2aMode.toUpperCase())}</b> · Table: <b>${stage2aTableReady ? 'READY' : 'WAIT'}</b> · ${stage2aCoverageText}
                        ${stage2a.shadow_changes_top === true ? `<br>Shadow top changed: <b>${escapeHtml(stage2aDetTop)}</b> → <b>${escapeHtml(stage2aShadowTop)}</b>` : ''}
                        ${stage2a.hard_wait_triggered === true ? `<br><span style="color:var(--warn)">Teacher guard forced WAIT: ${escapeHtml(String(stage2a.hard_wait_reason || 'no_positive_teacher_bucket'))}</span>` : ''}
                    </div>
                </div>
            </div>
            <div class="brain-detail" style="margin-top:8px;color:var(--text-muted)">
                Paper is the default. Live retains the legacy hard-WAIT experiment and is not required for paper trading.
            </div>
        </section>
    `;

    html += `
        <section class="section">
            <h2>🤖 Gemini Evaluator</h2>
            <div class="brain-card" style="border-left-color:${STATE.evaluatorError ? 'var(--danger)' : 'var(--accent)'}">
                <div class="brain-card-header">
                    <span class="brain-icon">◉</span>
                    <span class="brain-label">Oracle Job State</span>
                    <span class="brain-strength" style="color:${STATE.evaluatorBusy ? 'var(--warn)' : (STATE.evaluatorError ? 'var(--danger)' : 'var(--accent)')}">${evaluatorStatus}</span>
                </div>
                <div class="brain-detail">
                    Job: <b>${evaluatorJob?.job_id || '--'}</b> · Proposals: <b>${evaluatorJob?.proposal_count ?? evaluatorProposalCount}</b> · Approved live branches: <b>${approvedBranchCount}</b><br>
                    Window: <b>${escapeHtml(evaluatorWindow)}</b> · Last check: <b>${escapeHtml(evaluatorLastCheck)}</b>
                    ${STATE.evaluatorError ? `<br><span style="color:var(--danger)">Error: ${escapeHtml(STATE.evaluatorError)}</span>` : ''}
                    ${evaluatorJob?.error ? `<br><span style="color:var(--danger)">Oracle: ${escapeHtml(evaluatorJob.error)}</span>` : ''}
                </div>
            </div>
            <div class="v1-trade-btns" style="margin-top:8px">
                <button onclick="triggerGeminiEvaluation(['BNF'])" class="btn-primary" style="flex:1;padding:8px 10px;font-size:12px;${STATE.evaluatorBusy ? 'opacity:.55;pointer-events:none' : ''}" ${STATE.evaluatorBusy ? 'disabled' : ''}>🚀 Run 30D Review</button>
                <button onclick="STATE.evaluatorJob?.job_id && refreshEvaluatorJobStatus(STATE.evaluatorJob.job_id)" class="btn-paper" style="flex:1;padding:8px 10px;font-size:12px;${evaluatorJob?.job_id ? '' : 'opacity:.55;pointer-events:none'}" ${evaluatorJob?.job_id ? '' : 'disabled'}>🔄 Refresh Oracle</button>
                <button onclick="loadApprovedBranchProposals(true).then(() => renderAll())" class="btn-paper" style="flex:1;padding:8px 10px;font-size:12px">📥 Reload Approved</button>
            </div>
            <div class="brain-detail" style="margin-top:8px;color:var(--text-muted)">
                Gemini remains offline and advisory. Oracle output never auto-activates. Only approved proposals are synced into the live brain.
            </div>
            <div style="margin-top:10px">
                ${(STATE.evaluatorProposals || []).length ? STATE.evaluatorProposals.map(row => {
                    const p = normalizeProposalRow(row);
                    const reviewLocked = String(p.status || '').toLowerCase() === 'approved';
                    const rejected = String(p.status || '').toLowerCase() === 'rejected';
                    return `
                        <div class="brain-card" style="border-left-color:${reviewLocked ? 'var(--green)' : 'var(--warn)'};margin-bottom:8px">
                            <div class="brain-card-header">
                                <span class="brain-icon">•</span>
                                <span class="brain-label">${escapeHtml(p.proposalId || p.rowId || 'proposal')}</span>
                                <span class="brain-strength">${escapeHtml(`${p.indexKey} · ${p.priority || 'priority?'}`)}${reviewLocked ? ' · LIVE' : (rejected ? ' · REJECTED' : '')}</span>
                            </div>
                            <div class="brain-detail">
                                <b>${escapeHtml(p.category || 'proposal')}</b>${p.hypothesis ? ` · ${escapeHtml(p.hypothesis)}` : ''}<br>
                                ${escapeHtml(proposalSummaryText(row) || 'No structured summary provided.')}
                                ${p.explanation ? `<br>${escapeHtml(p.explanation)}` : ''}
                                ${p.validationNotes ? `<br>Notes: ${escapeHtml(p.validationNotes)}` : ''}
                                ${p.approvedAt ? `<br>Approved: ${escapeHtml(p.approvedAt)}` : ''}
                            </div>
                            <div class="v1-trade-btns" style="margin-top:8px">
                                <button onclick="reviewBranchProposal(${JSON.stringify(String(p.rowId))}, 'approved')" class="btn-primary" style="flex:1;padding:7px 10px;font-size:11px;${reviewLocked ? 'opacity:.55;pointer-events:none' : ''}" ${reviewLocked ? 'disabled' : ''}>✅ Approve Live</button>
                                <button onclick="reviewBranchProposal(${JSON.stringify(String(p.rowId))}, 'rejected')" class="btn-paper" style="flex:1;padding:7px 10px;font-size:11px">${reviewLocked ? '⏸ Deactivate' : '🛑 Reject'}</button>
                            </div>
                        </div>
                    `;
                }).join('') : `<div class="empty-state">${String(evaluatorJob?.status || '').toLowerCase() === 'completed' ? 'Job completed. No proposals returned.' : 'No evaluator proposals loaded yet'}</div>`}
            </div>
        </section>
    `;

    html += b510X1StatusHtml(readNativeJson('getPaperBuyingResearchStatus', { status: 'UNAVAILABLE' }), escapeHtml);

    html += `
        <section class="section">
            <h2>🗂 Recent ML Decisions</h2>
            ${recent.length ? recent.map(row => {
                const rowAction = row.action || row.recommendation_action || row.verdict_action || '--';
                const rowStrategy = row.strategy || row.recommendation_strategy || '--';
                const rowOutcome = row.outcome || row.result || row.label_quality || '--';
                const rowTs = row.created_at || row.updated_at || row.poll_ts || '--';
                const rowIndex = normalizeDecisionIndex(row);
                const rowMode = normalizeDecisionMode(row);
                const rowLane = rowIndex !== 'UNK' && rowMode !== 'unknown' ? `${rowIndex} · ${rowMode}` : (rowIndex !== 'UNK' ? rowIndex : '--');
                return `
                    <div class="brain-card">
                        <div class="brain-card-header">
                            <span class="brain-icon">•</span>
                            <span class="brain-label">${rowAction} · ${rowStrategy}</span>
                            <span class="brain-strength">${rowOutcome}</span>
                        </div>
                        <div class="brain-detail">${escapeHtml(rowLane)} · ${escapeHtml(rowTs)}</div>
                    </div>
                `;
            }).join('') : '<div class="empty-state">No ML decisions loaded yet</div>'}
        </section>
    `;

    const pendingDisplays = Object.entries(STATE.mlDisplayStates || {})
        .filter(([, snapshot]) => snapshot.state !== 'FRESH');
    const displayNotice = pendingDisplays.length
        ? '<div class="empty-state">ML data ' + pendingDisplays.map(([key, snapshot]) =>
            escapeHtml(key + ' ' + String(snapshot.state || 'UNKNOWN').toLowerCase())).join(' · ') +
            '. Available cached results are shown below.</div>'
        : '';
    el.innerHTML = displayNotice + html;
}

function renderFooter(snapshot = null) {
    const el = document.getElementById('footer-status');
    if (!el) return;
    const time = API.istNow();
    const snap = renderSnapshot(snapshot);
    const serviceStatus = snap?.serviceStatus || readNativeJson('getServiceStatus', {});
    const watching = serviceStatus.running ? '🟢' : '⏹';
    const nativePolls = Number.isFinite(serviceStatus.polls) ? serviceStatus.polls : 0;
    const polls = Math.max(nativePolls, STATE.pollCount || 0);
    const bi = bd || {};
    const verdict = bi.verdict;
    const liveWindow = isLiveRecommendationWindow(serviceStatus);
    const freshness = brainFreshnessStatus(bi);
    const brain = !liveWindow ? '🧠 closed' : (
        !freshness.fresh ? `🧠 stale` : STATE.brainReady ?
            (verdict?.action ? `🧠 ${verdict.action}${verdict.confidence ? ' ' + verdict.confidence + '%' : ''}` : '🧠 ready') :
            (STATE.brainError ? '🧠✗' : '🧠…')
    );
    const riskAlert = freshness.fresh && (bi.risk || []).some(r => r.strength >= 4) ? ' ⚠️' : '';
    el.textContent = `${watching} ${time} · ${brain}${riskAlert} · Polls: ${polls}`;
}


// ═══════════════════════════════════════════════════════════════
// MORNING INPUT & INITIALIZATION
// ═══════════════════════════════════════════════════════════════

function lockMorningData() {
    try {
        initAudio();
        requestNotificationPermission();
        const triggerScan = () => {
            startWatchLoop();
            try {
                if (typeof NativeBridge !== 'undefined' && typeof NativeBridge.requestImmediatePoll === 'function') {
                    NativeBridge.requestImmediatePoll();
                }
            } catch (e) {
                console.warn('[lockMorningData] immediate poll request skipped:', e.message);
            }
        };
        requireFilledInputs([
            { id: 'in-fii-cash', label: 'FII Cash' },
            { id: 'in-fii-short', label: 'FII Short %' },
            { id: 'in-dii-cash', label: 'DII Cash' },
            { id: 'in-fii-idx-fut', label: 'FII Idx Fut' },
            { id: 'in-fii-stk-fut', label: 'FII Stk Fut' },
            { id: 'in-dow-close', label: 'Dow Close' },
            { id: 'in-crude-settle', label: 'Crude Settle' },
            { id: 'in-gift-spot', label: 'GIFT Spot' }
        ]);

        if (!syncUpstoxTokenToNative({ promptIfMissing: true })) {
            throw new Error('Upstox token missing. Paste token to enable auto polling.');
        }

        const parsedInputs = collectStrictNumericInputs(MORNING_NUMERIC_FIELDS);
        if (parsedInputs.errors.length) {
            throw new Error(parsedInputs.errors.join('; '));
        }
        const inputValidation = buildMorningInputValidation(parsedInputs);
        if (!confirm(inputConfirmationText(inputValidation))) {
            throw new Error('Morning lock cancelled. Correct the displayed inputs and lock again.');
        }

        const rawInputs = {
            date: API.todayIST(),
            ...parsedInputs.values,
            upstoxBias: document.getElementById('in-upstox-bias')?.value || '',
            inputValidation,
            rawManualInputs: parsedInputs.raw
        };
        const baseline = collectBaselineFromForm(parsedInputs);
        const morningResult = callNativeJson('setMorningInput', JSON.stringify(baseline));
        if (morningResult && morningResult.error) {
            throw new Error(`Morning input error: ${morningResult.error}`);
        }
        // b507: show locked only after the app confirmed the durable write and returned the stored revision.
        const morningAck = b507CheckedAck(morningResult, 'morning');
        if (!morningAck.ok) throw new Error(`Morning data NOT locked: ${morningAck.error}`);
        b507InvalidateCurrentAuthority();

        localStorage.setItem('mr2_morning_inputs', JSON.stringify(rawInputs));
        localStorage.setItem('mr2_morning', JSON.stringify(rawInputs));

        localStorage.setItem('mr2_morning_baseline', JSON.stringify(baseline));
        // Do not overwrite the richer native baseline after setMorningInput().
        // NativeBridge.setMorningInput() already persisted:
        // - date
        // - fresh live BNF / NF / VIX quotes
        // - discovered expiries
        // Writing the form-collected baseline here can replace that with stale or
        // partial values before the first poll has even completed.

        document.querySelectorAll('.morning-input').forEach(el => el.disabled = true);
        const btnLock = document.getElementById('btn-lock');
        if (btnLock) {
            btnLock.disabled = true;
            btnLock.textContent = 'Scanning...';
        }
        const statusEl = document.getElementById('status');
        if (statusEl) statusEl.textContent = '✅ Morning data locked. Refreshing live scan...';

        STATE.morningExpandedAfterLock = false;
        collapseMorning({ force: true });
        triggerScan();
        renderAll();
    } catch (e) {
        console.error('lockMorningData failed:', e);
        const btnLock = document.getElementById('btn-lock');
        if (btnLock) {
            btnLock.disabled = false;
            btnLock.textContent = '🔒 Lock & Scan';
        }
        expandMorning();
        const statusEl = document.getElementById('status');
        if (statusEl) statusEl.textContent = `Lock failed: ${e.message}`;
    }
}


function restoreMorningData(cloudConfig) {
    // Priority: Supabase → localStorage
    let data = cloudConfig?.morning_inputs || null;
    if (!data && cloudConfig?.morning_baseline) {
        data = cloudConfig.morning_baseline;
    }
    if (!data) {
        const saved = localStorage.getItem('mr2_morning');
        if (!saved) return;
        try { data = JSON.parse(saved); } catch { return; }
    }

    // Only restore if saved today
    const today = API.todayIST();
    if (!data.date || data.date !== today) {
        clearMorningStorage();
        return;
    }

    const firstNonNull = (...vals) => vals.find(v => v !== undefined && v !== null && v !== '');
    const fiiCash = firstNonNull(data.fiiCash, data.fii_cash);
    const fiiShortPct = firstNonNull(data.fiiShortPct, data.fii_short_pct);
    const diiCash = firstNonNull(data.diiCash, data.dii_cash);
    const fiiIdxFut = firstNonNull(data.fiiIdxFut, data.fii_idx_fut);
    const fiiStkFut = firstNonNull(data.fiiStkFut, data.fii_stk_fut);
    const giftSpot = firstNonNull(data.giftSpot, data.gift_spot);
    const dowClose = firstNonNull(data.dowClose, data.dow_close, data.dow);
    const crudeSettle = firstNonNull(data.crudeSettle, data.crude_settle, data.crude);

    if (fiiCash !== undefined) document.getElementById('in-fii-cash').value = fiiCash;
    if (fiiShortPct !== undefined) document.getElementById('in-fii-short').value = fiiShortPct;
    if (diiCash !== undefined) { const el = document.getElementById('in-dii-cash'); if (el) el.value = diiCash; }
    if (fiiIdxFut !== undefined) { const el = document.getElementById('in-fii-idx-fut'); if (el) el.value = fiiIdxFut; }
    if (fiiStkFut !== undefined) { const el = document.getElementById('in-fii-stk-fut'); if (el) el.value = fiiStkFut; }
    if (giftSpot !== undefined) { const el = document.getElementById('in-gift-spot'); if (el) el.value = giftSpot; }
    if (data.upstoxBias) {
        const el = document.getElementById('in-upstox-bias');
        if (el) el.value = data.upstoxBias;
    }
    // Restore Dow/Crude morning reference
    if (dowClose !== undefined) {
        const el = document.getElementById('in-dow-close');
        if (el) el.value = dowClose;
        const gd = (typeof NativeBridge !== 'undefined' && NativeBridge.getGlobalDirection)
            ? safeParseNB(NativeBridge.getGlobalDirection(), {})
            : {};
        // b507: restoring a form value never writes native inputs (the morning record is the authority).
        void gd;
    }
    if (crudeSettle !== undefined) {
        const el = document.getElementById('in-crude-settle');
        if (el) el.value = crudeSettle;
        const gd = (typeof NativeBridge !== 'undefined' && NativeBridge.getGlobalDirection)
            ? safeParseNB(NativeBridge.getGlobalDirection(), {})
            : {};
        // b507: restoring a form value never writes native inputs (the morning record is the authority).
        void gd;
    }
    // Restore morning bias (the plan — survives device change via Supabase)
    const biasCloud = cloudConfig?.morning_bias;
    const biasData = (biasCloud?.date === today) ? biasCloud : data;
    const biasLabel = biasData?.biasLabel || biasData?.label;
    const biasNet = biasData?.biasNet ?? biasData?.net;
    if (biasLabel && biasNet !== undefined && biasNet !== null) {
        // Restore morningBias — field names vary (biasLabel vs label) depending on save path
        const bl = biasLabel;
        const bn = biasNet;
        STATE.morningBias = {
            label: bl,
            net: bn,
            votes: { bull: biasData.biasBull || 0, bear: biasData.biasBear || 0 },
            bias: bn >= 1 ? 'BULL' : bn <= -1 ? 'BEAR' : 'NEUTRAL',
            strength: Math.abs(bn) >= 3 ? 'STRONG' : Math.abs(bn) >= 1 ? 'MILD' : '',
            signals: biasData.signals || []
        };
    }
}

// Token is hardcoded via Analytics Token in api.js — no UI needed

function restoreGlobalContext(cloudConfig) {
    let parsed = cloudConfig?.global_direction || null;
    if (!parsed) {
        try {
            const saved = localStorage.getItem('mr2_global_context');
            if (saved) parsed = JSON.parse(saved);
        } catch { /* ignore */ }
    }
    if (!parsed) return;

    const today = API.todayIST();
    if (parsed._date && parsed._date !== today) {
        localStorage.removeItem('mr2_global_context');
        return;
    }
    const gd = (typeof NativeBridge !== 'undefined' && NativeBridge.getGlobalDirection)
        ? safeParseNB(NativeBridge.getGlobalDirection(), {})
        : {};
    if (parsed.dowNow) gd.dowNow = parsed.dowNow;
    if (parsed.crudeNow) gd.crudeNow = parsed.crudeNow;
    if (parsed.giftNow) gd.giftNow = parsed.giftNow;
    if (parsed._date) gd._date = parsed._date;
    if (typeof NativeBridge !== 'undefined' && NativeBridge.setGlobalDirection) {
        NativeBridge.setGlobalDirection(JSON.stringify(gd));
    }
}

async function loadOpenTrade() {
    let trades = [];
    let source = 'none';
    try {
        if (typeof DB !== 'undefined' && DB.getOpenTrades) {
            trades = await DB.getOpenTrades();
            source = 'db';
        } else if (typeof NativeBridge !== 'undefined' && NativeBridge.getOpenTrades) {
            trades = JSON.parse(NativeBridge.getOpenTrades() || '[]');
            source = 'native';
        }
    } catch (e) {
        console.warn('[boot] loadOpenTrade skipped:', e.message);
        trades = [];
    }
    STATE.openTrades = (trades || []).map(t => {
        // Restore in-memory journey from Supabase journey_stats (survives refresh)
        if (t.journey_stats) {
            t._journey = {
                spot_high: t.journey_stats.spot_high ?? null,
                spot_low: t.journey_stats.spot_low ?? null,
                max_ci: t.journey_stats.max_ci ?? null,
                min_ci: t.journey_stats.min_ci ?? null,
                forces_changed_count: t.journey_stats.forces_changed_count ?? 0,
                _lastAlignment: t.force_alignment ?? null,
                timeline: t.journey_stats.timeline || []
            };
        }
        return t;
    });
    // Codex R3-lite: a boot-time READ of the native list is not an edit, so it is never published back (the old whole-list write
    // here could delete a position recovered natively after this read and leave a close marker behind). Rows from another source
    // are offered as explicit entries; native refuses any id it closed.
    if (source === 'db') STATE.openTrades.forEach(t => publishOpenTradeCommand('upsert', t));
}

function requestNotificationPermission() {
    if ('Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission();
    }
}

// ═══ MORNING COLLAPSE ═══

function morningFieldValue(id, fallback = '--') {
    const el = document.getElementById(id);
    const value = String(el?.value || '').trim();
    return value || fallback;
}

function buildMorningSummaryHtml() {
    // b507 R1 (F5): with a b507 bridge the locked summary is the acknowledged native snapshot; form values that
    // differ are listed as drafts. No native lock means unlocked/draft, never "locked".
    const st = b507NativeState();
    let rows;
    let title = '🔒 Morning data locked';
    let drafts = [];
    if (st) {
        const nativeRows = b507MorningLockedToday(st, API.todayIST()) ? b507MorningSummaryRows(st) : null;
        if (nativeRows) {
            rows = nativeRows.map(([l, v]) => [l, b507Esc(v)]);
            drafts = b507DraftDifferences(st, (id) => document.getElementById(id)?.value ?? null);
        } else {
            title = '✏️ Morning data NOT locked (draft)';
            rows = B507_SUMMARY_FIELDS.map(([label, , id]) => [label, b507Esc(morningFieldValue(id, label === 'Upstox' ? 'Not entered' : '--'))]);
        }
    } else {
        const upstox = morningFieldValue('in-upstox-bias', 'Not entered');
        rows = [
            ['FII Cash', morningFieldValue('in-fii-cash')],
            ['FII Short%', morningFieldValue('in-fii-short')],
            ['DII Cash', morningFieldValue('in-dii-cash')],
            ['Idx Fut', morningFieldValue('in-fii-idx-fut')],
            ['Stk Fut', morningFieldValue('in-fii-stk-fut')],
            ['Dow', morningFieldValue('in-dow-close')],
            ['Crude', morningFieldValue('in-crude-settle')],
            ['GIFT', morningFieldValue('in-gift-spot')],
            ['Upstox', upstox]
        ];
    }
    const draftHtml = drafts.length ? `<div class="b507-drafts" style="font-size:11px; color:var(--text-muted)">Draft (not locked): ${drafts.map(([l, v]) => `${b507Esc(l)} ${b507Esc(v)}`).join(' · ')}</div>` : '';
    return `
        <div class="morning-collapsed-bar" role="button" tabindex="0" aria-label="Show locked morning inputs">
            <div>
                <strong>${title}</strong>
                <span class="morning-summary-hint">Tap to review full inputs</span>
                <div class="morning-summary-grid">
                    ${rows.map(([label, value]) => `
                        <span class="morning-summary-item">
                            <span>${label}</span><b>${value}</b>
                        </span>
                    `).join('')}
                </div>
                ${draftHtml}
            </div>
            <span class="morning-summary-arrow">▾</span>
        </div>
    `;
}

function collapseMorning(options = {}) {
    if (STATE.morningExpandedAfterLock && !options.force) return;
    const section = document.getElementById('morning-section');
    const full = document.getElementById('morning-full');
    const collapsed = document.getElementById('morning-collapsed');
    if (!section || !full || !collapsed) return;

    collapsed.innerHTML = buildMorningSummaryHtml();
    collapsed.onclick = () => expandMorning({ lockedReview: true });
    collapsed.onkeydown = (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            expandMorning({ lockedReview: true });
        }
    };
    full.style.display = 'none';
    collapsed.style.display = 'block';
    section.classList.add('collapsed');
}

function expandMorning(options = {}) {
    const section = document.getElementById('morning-section');
    const full = document.getElementById('morning-full');
    const collapsed = document.getElementById('morning-collapsed');
    if (!section || !full || !collapsed) return;

    if (options.lockedReview) STATE.morningExpandedAfterLock = true;
    full.style.display = 'block';
    collapsed.style.display = 'none';
    section.classList.remove('collapsed');
}

// ═══════════════════════════════════════════════════════════════
// b515: unsaved-input drafts across Activity/WebView re-creation (CDX-GROK-BACKGROUND-RESUME-1).
// Allowlisted, non-secret morning/evening reference fields only. Never tokens, URLs, trade-entry forms, the Paper/Real
// controls or anything that could act. A draft is restored only for the same IST session date, only into an enabled
// field, and only while that field still shows the authoritative value it had when the draft was typed (base) — so a
// saved/locked morning record or a newer evening reference always wins. Restore sets .value only: it dispatches no
// input/change event, calls no bridge method and never saves, locks or scans.
// R1 (Codex b515 review): every draft field carries the IST date (and time) of the genuine user edit that produced it.
// A flush (hidden / pagehide / freeze / native onPause) never redates an edit: on an IST date transition the
// previous day's edits are dropped from tracking before anything is serialised, and only a new input/change event on
// that same field makes it a draft of the new day. Untouched old fields are never carried by another field's edit.
// R2 (Codex b515 review): after an ACKNOWLEDGED save the baseline of the saved fields advances to the stored record
// (exactly what the next boot's authoritative restore will show) and their saved drafts are cleared; other unsaved
// fields keep their drafts. A failed / rejected / cancelled save never reaches the hook.
// ═══════════════════════════════════════════════════════════════
const B515_DRAFT_KEY = 'mr_ui_drafts_v1';
const B515_DRAFT_VERSION = 2;          // v2: per-field origin date/time (R1). v1 records are discarded as malformed.
const B515_DRAFT_MAX_AGE_MS = 12 * 3600 * 1000;
const B515_DRAFT_FIELDS = ['in-fii-cash', 'in-fii-short', 'in-dii-cash', 'in-fii-idx-fut', 'in-fii-stk-fut',
    'in-dow-close', 'in-crude-settle', 'in-upstox-bias', 'in-gift-spot', 'in-eve-dow', 'in-eve-crude', 'in-eve-gift'];
let b515DraftBase = null;      // id -> authoritative value (boot restore, advanced by an acknowledged save); null until armed
let b515DraftOrigin = {};      // id -> { d: IST date, t: ms } of the genuine edit (or restored draft) behind the field value
let b515DraftAcked = {};       // id -> form text that an acknowledged save accepted (stored as b515DraftBase[id])
let b515DraftDate = null;      // IST date the tracking was last reconciled for
let b515LastDraftSummary = { status: 'not_run', applied: 0, skipped: {} };

function b515DraftValueOk(v) {
    return typeof v === 'string' && v.length <= 32 && /^[0-9A-Za-z .,+%\-\u2212\u2013\u2014]*$/.test(v);
}

function b515DraftOriginOk(d) {
    return !!d && typeof d.d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.d) && Number.isFinite(Number(d.t)) && Number(d.t) > 0;
}

// Pure: which drafts may be applied. `fields` maps id -> { value, disabled, options? } as the page shows it NOW.
function b515DraftRestorePlan(raw, todayIst, nowMs, fields) {
    const out = { status: 'none', apply: {}, origin: {}, skipped: {} };
    if (raw === null || raw === undefined || raw === '') return out;
    let st = null;
    try { st = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { out.status = 'malformed'; return out; }
    if (!st || typeof st !== 'object' || st.v !== B515_DRAFT_VERSION || !st.fields || typeof st.fields !== 'object') { out.status = 'malformed'; return out; }
    if (st.date !== todayIst) { out.status = 'stale_date'; return out; }
    const age = nowMs - Number(st.ts);
    if (!Number.isFinite(age) || age < 0 || age > B515_DRAFT_MAX_AGE_MS) { out.status = 'stale_age'; return out; }
    out.status = 'ok';
    for (const id of Object.keys(st.fields)) {
        const d = st.fields[id];
        const f = fields[id];
        if (!B515_DRAFT_FIELDS.includes(id) || !f) { out.skipped[id] = 'not_allowlisted'; continue; }
        if (!d || !b515DraftValueOk(d.v) || !b515DraftValueOk(d.base) || !b515DraftOriginOk(d)) { out.skipped[id] = 'malformed'; continue; }
        // R1: the edit itself must be from today's IST session and recent, whatever date the record was flushed under.
        if (d.d !== todayIst) { out.skipped[id] = 'stale_date'; continue; }
        const fieldAge = nowMs - Number(d.t);
        if (fieldAge < 0 || fieldAge > B515_DRAFT_MAX_AGE_MS) { out.skipped[id] = 'stale_age'; continue; }
        if (f.disabled) { out.skipped[id] = 'locked'; continue; }
        if (String(f.value) !== d.base) { out.skipped[id] = 'authority_changed'; continue; }
        if (Array.isArray(f.options) && !f.options.includes(d.v)) { out.skipped[id] = 'not_an_option'; continue; }
        if (d.v === d.base) continue;
        out.apply[id] = d.v;
        out.origin[id] = { d: d.d, t: Number(d.t) };
    }
    return out;
}

function b515ReadField(id) {
    const el = document.getElementById(id);
    if (!el) return null;
    const options = (el.tagName === 'SELECT' && el.options) ? Array.from(el.options).map(o => o.value) : undefined;
    return { el, value: String(el.value ?? ''), disabled: !!el.disabled, options };
}

// Boot step, AFTER the authoritative restores (restoreMorningData / restoreEveningClose) and the native session lock.
function b515RestoreDrafts() {
    const fields = {}; const base = {};
    let morningLocked = false;
    try { morningLocked = typeof hasLockedMorningForToday === 'function' && !!hasLockedMorningForToday(); } catch (e) { morningLocked = false; }
    for (const id of B515_DRAFT_FIELDS) {
        const f = b515ReadField(id);
        if (!f) continue;
        if (morningLocked && !id.startsWith('in-eve-')) f.disabled = true;   // a locked morning record is the authority
        fields[id] = f; base[id] = f.value;
    }
    let today = null;
    try { today = API.todayIST(); } catch (e) { today = null; }
    let plan = { status: 'storage_error', apply: {}, origin: {}, skipped: {} };
    try { plan = b515DraftRestorePlan(localStorage.getItem(B515_DRAFT_KEY), today, Date.now(), fields); } catch (e) {}
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(B515_DRAFT_KEY) || 'null'); } catch (e) { raw = null; }
    const origin = {};
    // The authoritative base and the edit's origin travel with an applied draft, so a second re-creation can still
    // restore it and a later flush cannot redate it.
    for (const [id, v] of Object.entries(plan.apply)) {
        fields[id].el.value = v;
        if (raw && raw.fields && raw.fields[id]) base[id] = raw.fields[id].base;
        origin[id] = plan.origin[id];
    }
    b515DraftBase = base;
    b515DraftOrigin = origin;
    b515DraftAcked = {};
    b515DraftDate = today;
    b515LastDraftSummary = { status: plan.status, applied: Object.keys(plan.apply).length, skipped: plan.skipped };
    if (plan.status !== 'ok') { try { localStorage.removeItem(B515_DRAFT_KEY); } catch (e) {} }
    b515SaveDrafts('boot');
    return b515LastDraftSummary;
}

// R3 (Codex b515 re-review): the morning form's authority is date-scoped. What restoreMorningData() will show for
// `today` in a fresh document: the stored local morning record's values when that record is dated `today`, otherwise
// nothing (restoreMorningData clears an older record and leaves the fields blank). Same field mapping as that restore.
// A cloud record for `today` that arrives later is newer authority and still wins at restore (authority_changed).
function b515MorningAuthorityFor(today) {
    const out = {};
    for (const id of B515_DRAFT_FIELDS) if (!id.startsWith('in-eve-')) out[id] = '';
    let data = null;
    try { data = JSON.parse(localStorage.getItem('mr2_morning') || 'null'); } catch (e) { data = null; }
    if (!data || typeof data !== 'object' || !data.date || data.date !== today) return out;
    const first = (...vals) => vals.find(v => v !== undefined && v !== null && v !== '');
    const map = {
        'in-fii-cash': first(data.fiiCash, data.fii_cash),
        'in-fii-short': first(data.fiiShortPct, data.fii_short_pct),
        'in-dii-cash': first(data.diiCash, data.dii_cash),
        'in-fii-idx-fut': first(data.fiiIdxFut, data.fii_idx_fut),
        'in-fii-stk-fut': first(data.fiiStkFut, data.fii_stk_fut),
        'in-gift-spot': first(data.giftSpot, data.gift_spot),
        'in-dow-close': first(data.dowClose, data.dow_close, data.dow),
        'in-crude-settle': first(data.crudeSettle, data.crude_settle, data.crude),
        'in-upstox-bias': data.upstoxBias || undefined,
    };
    for (const id of Object.keys(out)) if (map[id] !== undefined) out[id] = String(map[id]);
    return out;
}

// R1: on an IST date transition, edits from an earlier date stop being drafts before any field is serialised.
// R3: the baseline's session identity moves with the date too. Morning fields are rebased to the new day's morning
// authority (b515MorningAuthorityFor), so a genuine new-day edit is compared with today's record, not yesterday's
// (and an entry equal to yesterday's value is still a draft). Evening fields keep their base: restoreEveningClose is
// not date-scoped, so the same stored reference remains their authority on the new day. Nothing is saved, cleared on
// screen, locked or scanned; the restore-time authority_changed / locked guards are unchanged.
function b515ReconcileDraftDate(today) {
    if (b515DraftDate === today) return 0;
    let dropped = 0, rebased = 0;
    for (const id of Object.keys(b515DraftOrigin)) {
        if (!b515DraftOrigin[id] || b515DraftOrigin[id].d !== today) { delete b515DraftOrigin[id]; dropped++; }
    }
    if (b515DraftDate !== null && b515DraftBase) {
        const morning = b515MorningAuthorityFor(today);
        for (const id of Object.keys(morning)) {
            if (!(id in b515DraftBase)) continue;
            b515DraftBase[id] = morning[id];
            delete b515DraftAcked[id];
            rebased++;
        }
    }
    if (b515DraftDate !== null) {
        try { console.info(`[ui-restore] b515 drafts date rollover from=${b515DraftDate} to=${today} dropped=${dropped} rebased=${rebased}`); } catch (e) {}
    }
    b515DraftDate = today;
    return dropped;
}

// A genuine user edit (input/change event on an allowlisted field): stamps that field only.
function b515MarkDraftEdit(id) {
    if (!b515DraftBase || !B515_DRAFT_FIELDS.includes(id)) return;
    const today = API.todayIST();
    b515ReconcileDraftDate(today);
    b515DraftOrigin[id] = { d: today, t: Date.now() };
}

function b515SaveDrafts(reason = 'input') {
    try {
        if (!b515DraftBase || typeof localStorage === 'undefined') return false;   // never before boot restore ran
        const today = API.todayIST();
        b515ReconcileDraftDate(today);                                               // R1: before serialising anything
        const out = {};
        for (const id of B515_DRAFT_FIELDS) {
            const f = b515ReadField(id);
            if (!f || f.disabled || !(id in b515DraftBase)) continue;
            if (f.value === b515DraftBase[id] || (id in b515DraftAcked && f.value === b515DraftAcked[id])) continue;
            const o = b515DraftOrigin[id];
            if (!b515DraftOriginOk(o) || o.d !== today) continue;                    // no genuine edit today: not a draft
            if (!b515DraftValueOk(f.value) || !b515DraftValueOk(b515DraftBase[id])) continue;
            out[id] = { v: f.value, base: b515DraftBase[id], d: o.d, t: o.t };
        }
        if (!Object.keys(out).length) { localStorage.removeItem(B515_DRAFT_KEY); return true; }
        localStorage.setItem(B515_DRAFT_KEY, JSON.stringify({ v: B515_DRAFT_VERSION, date: today, ts: Date.now(), fields: out }));
        return true;
    } catch (e) { return false; }   // storage full / disabled: drafts are best effort
}

// R2: called ONLY after an acknowledged save, with the stored record. `entries` = [{ id, stored, sent }]: `stored` is
// the stored record value (what the next authoritative restore will put in the field), `sent` the form text the save
// accepted. Advances those fields' baselines, clears their saved drafts and keeps every other unsaved field.
function b515DraftsAcknowledged(entries, reason = 'saved') {
    if (!b515DraftBase || !Array.isArray(entries)) return false;
    for (const e of entries) {
        if (!e || !B515_DRAFT_FIELDS.includes(e.id) || !(e.id in b515DraftBase)) continue;
        const stored = (e.stored === undefined || e.stored === null || e.stored === '') ? '' : String(e.stored);
        const sent = String(e.sent ?? '');
        b515DraftBase[e.id] = stored;
        b515DraftAcked[e.id] = sent;
        const f = b515ReadField(e.id);
        if (!f || f.value === stored || f.value === sent) delete b515DraftOrigin[e.id];
    }
    return b515SaveDrafts(reason);
}

function b515BindDraftPersistence() {
    if (typeof document === 'undefined') return;
    const onEdit = (e) => {
        if (!e || !e.target || !B515_DRAFT_FIELDS.includes(e.target.id)) return;
        try { b515MarkDraftEdit(e.target.id); } catch (err) {}
        b515SaveDrafts(e.type);
    };
    document.addEventListener('input', onEdit, true);     // synchronous write: no timer that a paused WebView could drop
    document.addEventListener('change', onEdit, true);
}

// One flush entry point for every "about to be hidden" signal, including the native onPause hook (b515 APK).
function mrUiFlush(reason = 'unknown') {
    try { b512SaveUiState(); } catch (e) {}
    try { b515SaveDrafts(reason); } catch (e) {}
    return 'ok';
}
if (typeof window !== 'undefined') window.mrUiFlush = mrUiFlush;

function b515NavigationType() {
    try {
        const nav = performance.getEntriesByType('navigation')[0];
        return (nav && nav.type) || 'unknown';
    } catch (e) { return 'unknown'; }
}

function b515RestoreSummaryLine(phase) {
    const d = b515LastDraftSummary || {};
    const skipped = Object.entries(d.skipped || {}).map(([id, r]) => `${id}:${r}`).join(',') || '-';
    const p = b512PendingScroll;
    return `[ui-restore] b515 phase=${phase} nav=${b515NavigationType()} state=${b512LastPlanReason} tab=${STATE.activeTab}` +
        ` scrollPending=${p ? p.y : 0} drafts=${d.status}/applied:${d.applied || 0} skipped=${skipped}`;
}

// ═══ TAB SWITCHING ═══
function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-content').forEach(tc => {
        tc.classList.toggle('active', tc.id === `tab-${tabName}`);
    });
    STATE.activeTab = tabName;
    b512NavGen++;                        // b512 R2: any newer navigation invalidates pending restore-scroll callbacks
    b512SaveUiState();
    if (tabName === 'ml' && typeof NativeBridge !== 'undefined' &&
        typeof NativeBridge.getMLDisplaySnapshot === 'function') renderML();
}

// ═══════════════════════════════════════════════════════════════
// b512: UI-state restore across Activity/WebView re-creation and process restore.
// Only navigation state (active tab, per-tab scroll offset) is kept. Never form contents, trade intents,
// order/broker actions or anything that could re-execute: restore only switches tabs and scrolls.
// ═══════════════════════════════════════════════════════════════
const B512_UI_STATE_KEY = 'mr_ui_state_v1';
const B512_UI_STATE_MAX_AGE_MS = 6 * 3600 * 1000;
let b512UiRestoreDone = false;
// b512 R2 ordering rule (Android + PWA): a fresh explicit destination (native openTab / user tab tap) wins; saved
// UI state is only the fallback. Before restore runs, an explicit destination is held here and applied BY the restore.
let b512ExplicitTab = null;
let b512NavGen = 0;

function b512TabNameOk(tab) { return typeof tab === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(tab); }

// Native (MainActivity LaunchNavigation) entry point. Navigation only: switches a tab, never runs any action.
// Returns 'ok' (switched), 'queued' (held until restore; restore will apply it) or 'rejected'.
function b512NativeNav(tab) {
    if (!b512TabNameOk(tab)) return 'rejected';
    if (!b512UiRestoreDone) { b512ExplicitTab = tab; return 'queued'; }
    let valid = [];
    try { valid = Array.from(document.querySelectorAll('.tab-btn')).map(btn => btn.dataset.tab).filter(Boolean); } catch (e) { valid = []; }
    if (valid.length && !valid.includes(tab)) return 'rejected';
    switchTab(tab);
    try { if (typeof slTraceObserveTrade === 'function') slTraceObserveTrade('tab'); } catch (e) { /* trace optional */ }
    return 'ok';
}

// Tab-button taps: switch immediately and, if restore has not run yet, make sure restore keeps this tab.
function b512UserNav(tab) {
    if (!b512UiRestoreDone && b512TabNameOk(tab)) b512ExplicitTab = tab;
    switchTab(tab);
    try { if (typeof slTraceObserveTrade === 'function') slTraceObserveTrade('tab'); } catch (e) { /* trace optional */ }
}

// Manual scrolling/touch on the restored tab also supersedes the pending restore scroll.
function b512SupersedeRestoreScroll() { b512NavGen++; }

function b512UiStateRestorePlan(raw, todayIst, nowMs, validTabs) {
    let st = null;
    try { st = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { return null; }
    if (!st || typeof st !== 'object' || st.v !== 1) return null;
    if (typeof st.tab !== 'string' || !validTabs.includes(st.tab)) return null;
    if (st.date !== todayIst) return null;                        // a new session starts on the default screen
    const age = nowMs - Number(st.ts);
    if (!Number.isFinite(age) || age < 0 || age > B512_UI_STATE_MAX_AGE_MS) return null;
    const y = Number(st.scroll && st.scroll[st.tab]);
    return { tab: st.tab, scrollY: Number.isFinite(y) && y > 0 ? Math.min(Math.round(y), 200000) : 0 };
}

function b512SaveUiState() {
    try {
        if (!b512UiRestoreDone || typeof localStorage === 'undefined') return;   // do not overwrite before restore ran
        const tab = STATE.activeTab;
        if (typeof tab !== 'string' || !tab) return;
        let prev = {};
        try { prev = JSON.parse(localStorage.getItem(B512_UI_STATE_KEY) || '{}') || {}; } catch (e) { prev = {}; }
        const scroll = (prev && prev.date === API.todayIST() && prev.scroll && typeof prev.scroll === 'object') ? prev.scroll : {};
        const y = (typeof window !== 'undefined') ? Number(window.scrollY || (document.scrollingElement || {}).scrollTop || 0) : 0;
        // b515: while the restored offset for this tab is still pending (content not rendered yet), the fresh page's
        // scroll 0 / clamped offset must not overwrite it.
        const pendingSame = b512PendingScroll && b512PendingScroll.tab === tab && b512PendingScroll.gen === b512NavGen;
        if (b512LastScrollTab === tab && !pendingSame) scroll[tab] = Math.max(0, Math.round(y));
        b512LastScrollTab = tab;
        localStorage.setItem(B512_UI_STATE_KEY, JSON.stringify({ v: 1, tab, scroll, ts: Date.now(), date: API.todayIST() }));
    } catch (e) { /* storage full / disabled: navigation state is best effort */ }
}
let b512LastScrollTab = null;
// b515: restored scroll target that is applied again once late content has rendered (boot restores the tab before
// any network await; the cards that give the page its height render later).
let b512PendingScroll = null;
let b512LastPlanReason = 'not_run';

// b515 diagnostics only: why a saved navigation state was (not) used. Never changes the plan.
function b512UiStatePlanReason(raw, todayIst, nowMs, validTabs) {
    if (raw === null || raw === undefined || raw === '') return 'none';
    let st = null;
    try { st = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { return 'malformed'; }
    if (!st || typeof st !== 'object') return 'malformed';
    if (st.v !== 1) return 'version';
    if (typeof st.tab !== 'string' || !validTabs.includes(st.tab)) return 'unknown_tab';
    if (st.date !== todayIst) return 'stale_date';
    const age = nowMs - Number(st.ts);
    if (!Number.isFinite(age) || age < 0 || age > B512_UI_STATE_MAX_AGE_MS) return 'stale_age';
    return 'ok';
}

function b512RestoreUiState(validTabs) {
    let plan = null;
    try { plan = b512UiStateRestorePlan(localStorage.getItem(B512_UI_STATE_KEY), API.todayIST(), Date.now(), validTabs); } catch (e) { plan = null; }
    try { b512LastPlanReason = b512UiStatePlanReason(localStorage.getItem(B512_UI_STATE_KEY), API.todayIST(), Date.now(), validTabs); } catch (e) { b512LastPlanReason = 'storage_error'; }
    const explicit = b512ExplicitTab;
    b512ExplicitTab = null;
    b512UiRestoreDone = true;
    if (explicit && Array.isArray(validTabs) && validTabs.includes(explicit)) {
        // a newer native/user destination arrived during startup: it wins over the saved tab and its scroll
        b512LastScrollTab = null;
        switchTab(explicit);
        b512LastPlanReason = 'explicit';
        console.info('[boot] b512 explicit destination kept over saved UI state:', explicit);
        return { tab: explicit, scrollY: 0, source: 'explicit' };
    }
    if (!plan) return null;
    b512LastScrollTab = null;            // the switch below must not record scroll 0 over the saved offset
    switchTab(plan.tab);
    b512LastScrollTab = plan.tab;
    if (plan.scrollY > 0 && typeof window !== 'undefined') {
        const gen = b512NavGen;          // R3: stale if any navigation / manual scroll happens before the callback fires
        b512PendingScroll = { tab: plan.tab, y: plan.scrollY, gen };
        const go = () => {
            if (gen !== b512NavGen || STATE.activeTab !== plan.tab) return;
            try { window.scrollTo(0, plan.scrollY); } catch (e) {}
        };
        try { requestAnimationFrame(go); } catch (e) { go(); }
        setTimeout(go, 400);             // late-rendered cards
    }
    console.info('[boot] b512 UI state restored:', plan.tab, plan.scrollY);
    return plan;
}

// b515: re-apply the restored offset after late renders. Stops as soon as the page reached it, on any newer
// navigation / manual touch (b512NavGen), or after maxTries. Navigation only: scrolls, never acts.
function b512ApplyPendingScroll(reason = 'render') {
    const p = b512PendingScroll;
    if (!p || typeof window === 'undefined') return 'none';
    if (p.gen !== b512NavGen || STATE.activeTab !== p.tab) { b512PendingScroll = null; return 'superseded'; }
    try { window.scrollTo(0, p.y); } catch (e) {}
    const y = Number(window.scrollY || (document.scrollingElement || {}).scrollTop || 0);
    if (Math.abs(y - p.y) <= 2) {
        b512PendingScroll = null;
        console.info(`[ui-restore] b515 scroll applied tab=${p.tab} y=${p.y} via=${reason}`);
        return 'applied';
    }
    return 'pending';
}

function b512SchedulePendingScroll(maxTries = 30, stepMs = 200) {
    let tries = 0;
    const tick = () => {
        const r = b512ApplyPendingScroll('retry');
        if (r !== 'pending') return;
        if (++tries >= maxTries) {
            const p = b512PendingScroll; b512PendingScroll = null;
            console.info(`[ui-restore] b515 scroll gave up tab=${p && p.tab} target=${p && p.y} reached=${Math.round(Number(window.scrollY || 0))}`);
            return;
        }
        setTimeout(tick, stepMs);
    };
    tick();
}

function b512BindUiStatePersistence() {
    if (typeof window === 'undefined') return;
    let t = null;
    window.addEventListener('scroll', () => {
        if (t) return;
        t = setTimeout(() => { t = null; b512SaveUiState(); }, 250);
    }, { passive: true });
    window.addEventListener('pagehide', () => mrUiFlush('pagehide'));
    document.addEventListener('freeze', () => mrUiFlush('freeze'));
    ['touchstart', 'wheel', 'keydown'].forEach(ev => window.addEventListener(ev, () => b512SupersedeRestoreScroll(), { passive: true, once: true }));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') mrUiFlush('hidden'); });
}

// ═══════════════════════════════════════════════════════════════
// EVENING CLOSE — Phase 10: Store reference for overnight delta
// ═══════════════════════════════════════════════════════════════

function saveEveningClose() {
    try {
        const statusEl = document.getElementById('evening-status');
        const parsedInputs = collectStrictNumericInputs(EVENING_NUMERIC_FIELDS);

        if (parsedInputs.errors.length) {
            if (statusEl) statusEl.textContent = `Save failed: ${parsedInputs.errors.join('; ')}`;
            return;
        }

        const payload = {
            dow: parsedInputs.values.dow,
            crude: parsedInputs.values.crude,
            gift: parsedInputs.values.gift,
            date: API.todayIST(),
            saved_at: new Date().toISOString(),
            inputValidation: {
                version: 'manual_input_integrity_v1',
                source: 'manual_evening_close_form',
                raw: parsedInputs.raw,
                normalized: parsedInputs.normalized,
                parsed: parsedInputs.values,
                errors: parsedInputs.errors,
                warnings: parsedInputs.warnings,
                status: parsedInputs.warnings.length ? 'WARN' : 'PASS',
                captured_at: new Date().toISOString(),
            }
        };

        const nativeResult = callNativeJson('setEveningClose', JSON.stringify(payload));
        if (nativeResult && nativeResult.error) {
            throw new Error(`Evening close error: ${nativeResult.error}`);
        }
        // b507: "Saved" only from the authoritative ack; values shown are the STORED ones.
        const eveAck = b507CheckedAck(nativeResult, 'evening');
        if (!eveAck.ok) throw new Error(eveAck.error);
        b507InvalidateCurrentAuthority();
        const rec = eveAck.record;
        STATE.eveningClose = { ...payload, dow: rec.dow, crude: rec.crude, gift: rec.gift, revision: eveAck.revision,
            intended_session: rec.intended_session, captured_at_ms: rec.captured_at_ms };
        localStorage.setItem('mr2_evening_close', JSON.stringify(STATE.eveningClose));
        // b515 R2: the acknowledged stored record is the new draft baseline; its saved drafts are cleared.
        try {
            b515DraftsAcknowledged(EVENING_NUMERIC_FIELDS.map(d => ({ id: d.id, stored: rec[d.key], sent: parsedInputs.raw[d.key] })), 'saved_evening');
        } catch (e) { console.warn('[b515] draft baseline update skipped:', e.message); }
        if (statusEl) {
            statusEl.textContent = `Saved for session ${rec.intended_session} at ${b507FmtIstTime(rec.captured_at_ms)} · Dow ${rec.dow}, Crude ${rec.crude}, GIFT ${rec.gift} · recalculating`;
        }
        renderAll();
    } catch (e) {
        console.error('saveEveningClose failed:', e);
        const statusEl = document.getElementById('evening-status');
        if (statusEl) statusEl.textContent = `Save failed: ${e.message}`;
    }
}


function restoreEveningClose(cloudConfig) {
    let localData = null;
    try { localData = JSON.parse(localStorage.getItem('mr2_evening_close') || 'null'); } catch (e) {}
    const cloudData = cloudConfig?.evening_close || null;
    let data = localData || cloudData;
    if (localData && cloudData) {
        const localTime = Date.parse(localData.saved_at || localData.date || '') || 0;
        const cloudTime = Date.parse(cloudData.saved_at || cloudData.date || '') || 0;
        data = localTime >= cloudTime ? localData : cloudData;
    }
    if (!data) return;

    STATE.eveningClose = data;

    // Populate fields
    if (data.dow) { const el = document.getElementById('in-eve-dow'); if (el) el.value = data.dow; }
    if (data.crude) { const el = document.getElementById('in-eve-crude'); if (el) el.value = data.crude; }
    if (data.gift) { const el = document.getElementById('in-eve-gift'); if (el) el.value = data.gift; }

    const statusEl = document.getElementById('evening-status');
    // b507: restored values are a form draft only; the saved reference is whatever native acknowledged.
    const st = b507ReadNativeInputState(typeof NativeBridge !== 'undefined' ? NativeBridge : null);
    const ev = st && st.evening;
    if (statusEl) statusEl.textContent = ev
        ? `Saved reference for session ${ev.intended_session} at ${b507FmtIstTime(ev.captured_at_ms)} · Dow ${ev.dow}, Crude ${ev.crude}, GIFT ${ev.gift}`
        : `Draft restored (not saved for any session): Dow ${data.dow || '--'}, Crude ${data.crude || '--'}, GIFT ${data.gift || '--'}`;
}

// Compute overnight delta — called during morning scan

// ═══════════════════════════════════════════════════════════════
// DATA EXPORT — One-click Excel download of all Supabase data
// ═══════════════════════════════════════════════════════════════

const EXPORT_SUPABASE_URL = 'https://fdynxkfxohbnlvayouje.supabase.co';
const EXPORT_SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZkeW54a2Z4b2hibmx2YXlvdWplIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzMwMTc0NjQsImV4cCI6MjA4ODU5MzQ2NH0.1KbzYXtpuzUIDABCz9jKz4VjcuGeuyYOQAHkNLlndRE';
// Deliberately empty until the authenticated ownership cutover is complete.
// A client-side allowlist cannot protect shared tables while the active RLS
// policy permits broad reads; do not restore this with another table list.
const EXPORT_TABLES = Object.freeze([]);

const EXCEL_MAX_CELL_CHARS = 32767;
const EXPORT_TRUNCATION_STATS = { count: 0 };
const EXPORT_STORAGE_BUCKET = 'EXPORTS';
const EXPORT_RETENTION_DAYS = 14;
const EXPORT_MAX_FILES_TO_KEEP = 30;

function jsonCell(value) {
    if (value === null || value === undefined) return '';
    const raw = (typeof value === 'object') ? JSON.stringify(value) : String(value);
    if (raw.length <= EXCEL_MAX_CELL_CHARS) return raw;
    EXPORT_TRUNCATION_STATS.count += 1;
    const suffix = ' …[truncated]';
    return raw.slice(0, EXCEL_MAX_CELL_CHARS - suffix.length) + suffix;
}

function flattenRow(row) {
    const out = {};
    for (const [key, value] of Object.entries(row || {})) out[key] = jsonCell(value);
    return out;
}

function safeSheetName(name, used) {
    const base = String(name || 'Sheet').replace(/[:\\/?*[\]]/g, '_').slice(0, 31) || 'Sheet';
    let sheet = base;
    let suffix = 1;
    while (used.has(sheet)) {
        const tail = `_${suffix++}`;
        sheet = `${base.slice(0, 31 - tail.length)}${tail}`;
    }
    used.add(sheet);
    return sheet;
}

async function fetchAllExportRows(sb, table) {
    const pageSize = 1000;
    const rows = [];
    for (let from = 0; ; from += pageSize) {
        const to = from + pageSize - 1;
        const { data, error } = await sb.from(table).select('*').range(from, to);
        if (error) throw new Error(`${table}: ${error.message}`);
        rows.push(...(data || []));
        if (!data || data.length < pageSize) break;
    }
    return rows;
}

async function cleanupOldExportFiles(sb, opts = {}) {
    const keepDays = Number.isFinite(opts.keepDays) ? opts.keepDays : EXPORT_RETENTION_DAYS;
    const keepCount = Number.isFinite(opts.keepCount) ? opts.keepCount : EXPORT_MAX_FILES_TO_KEEP;
    const cutoffMs = Date.now() - (keepDays * 24 * 60 * 60 * 1000);
    const keepSet = new Set(opts.keepPaths || []);

    const allFiles = [];
    const pageSize = 100;
    for (let offset = 0; ; offset += pageSize) {
        const { data, error } = await sb.storage.from(EXPORT_STORAGE_BUCKET).list('', {
            limit: pageSize,
            offset,
            sortBy: { column: 'created_at', order: 'desc' },
        });
        if (error) throw new Error(`EXPORTS list failed: ${error.message}`);
        const page = Array.isArray(data) ? data.filter(f => f && f.name) : [];
        allFiles.push(...page);
        if (page.length < pageSize) break;
    }

    const sorted = allFiles.sort((a, b) => {
        const at = Date.parse(a.created_at || '') || 0;
        const bt = Date.parse(b.created_at || '') || 0;
        return bt - at;
    });

    const toDelete = [];
    sorted.forEach((file, idx) => {
        const name = file.name;
        if (!name || keepSet.has(name)) return;
        const createdAtMs = Date.parse(file.created_at || '') || 0;
        const tooOld = createdAtMs > 0 && createdAtMs < cutoffMs;
        const overCount = idx >= keepCount;
        if (tooOld || overCount) toDelete.push(name);
    });

    if (!toDelete.length) return { scanned: sorted.length, deleted: 0 };

    let deleted = 0;
    for (let i = 0; i < toDelete.length; i += 100) {
        const chunk = toDelete.slice(i, i + 100);
        const { error: rmErr } = await sb.storage.from(EXPORT_STORAGE_BUCKET).remove(chunk);
        if (!rmErr) deleted += chunk.length;
    }
    return { scanned: sorted.length, deleted };
}

function buildPollAuditRows(appConfigRows) {
    const pollRows = [];
    for (const row of appConfigRows || []) {
        if (!String(row.key || '').startsWith('poll_history_')) continue;
        const tradeDate = String(row.key).replace('poll_history_', '');
        const polls = Array.isArray(row.value) ? row.value : [];
        polls.forEach((p, idx) => {
            pollRows.push({
                trade_date: tradeDate,
                poll_no: idx + 1,
                poll_date: p.date || '',
                time: p.t || '',
                bnf: p.bnf,
                nf: p.nf,
                vix: p.vix,
                bnf_pcr: p.pcr,
                nf_pcr: p.nfPcr,
                bnf_call_wall: p.cw,
                bnf_call_wall_oi: p.cwOI,
                bnf_put_wall: p.pw,
                bnf_put_wall_oi: p.pwOI,
                nf_call_wall: p.nfCW,
                nf_call_wall_oi: p.nfCWOI,
                nf_put_wall: p.nfPW,
                nf_put_wall_oi: p.nfPWOI,
                bnf_max_pain: p.mp,
                nf_max_pain: p.nfMP,
                bnf_total_call_oi: p.bnfCOI,
                bnf_total_put_oi: p.bnfPOI,
                nf_total_call_oi: p.nfCOI,
                nf_total_put_oi: p.nfPOI,
                futures_prem: p.fp,
                breadth_pct: p.brd,
                nf50_advancing: p.nfAdv,
                bias_net: p.bias,
            });
        });
    }
    return pollRows;
}

function buildStrikeAuditRows(appConfigRows) {
    const strikeRows = [];
    for (const row of appConfigRows || []) {
        if (!String(row.key || '').startsWith('poll_history_')) continue;
        const tradeDate = String(row.key).replace('poll_history_', '');
        const polls = Array.isArray(row.value) ? row.value : [];
        polls.forEach((p, pollIdx) => {
            for (const [idx, strikes] of [['BNF', p.bnfS || []], ['NF', p.nfS || []]]) {
                for (const s of strikes) {
                    if (s.c) {
                        strikeRows.push({
                            trade_date: tradeDate, poll_no: pollIdx + 1, time: p.t || '',
                            index: idx, strike: s.k, side: 'CE',
                            oi: s.c.o, volume: s.c.v, ltp: s.c.l, iv: s.c.i, delta: s.c.d, pop: s.c.p
                        });
                    }
                    if (s.p) {
                        strikeRows.push({
                            trade_date: tradeDate, poll_no: pollIdx + 1, time: p.t || '',
                            index: idx, strike: s.k, side: 'PE',
                            oi: s.p.o, volume: s.p.v, ltp: s.p.l, iv: s.p.i, delta: s.p.d, pop: s.p.p
                        });
                    }
                }
            }
        });
    }
    return strikeRows;
}

function buildAppConfigAuditRows(appConfigRows) {
    return (appConfigRows || []).map(row => ({
        key: row.key,
        updated_at: row.updated_at || '',
        value_type: Array.isArray(row.value) ? 'array' : typeof row.value,
        array_count: Array.isArray(row.value) ? row.value.length : '',
        value_json: jsonCell(row.value),
    }));
}

async function blobToBase64Payload(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
}

async function saveExportBlobNative(filename, blob) {
    const bridge = window.NativeBridge || window.AndroidBridge;
    if (!bridge?.saveExportFile && !bridge?.beginExportFile) return null;
    const mimeType = blob.type || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const base64Data = await blobToBase64Payload(blob);

    if (bridge?.beginExportFile && bridge?.appendExportFileChunk && bridge?.finishExportFile) {
        const beginRaw = bridge.beginExportFile(filename, mimeType);
        let begin = null;
        try {
            begin = JSON.parse(beginRaw || '{}');
        } catch (e) {
            throw new Error(`Native export begin returned invalid response: ${beginRaw || 'empty'}`);
        }
        if (!begin.ok || !begin.sessionId) throw new Error(begin.error || 'Native export begin failed');

        // Android WebView's JavaScript bridge rejects string args above ~32767 chars.
        const chunkSize = 24 * 1024;
        for (let i = 0; i < base64Data.length; i += chunkSize) {
            const chunkRaw = bridge.appendExportFileChunk(begin.sessionId, base64Data.slice(i, i + chunkSize));
            let chunkResult = null;
            try {
                chunkResult = JSON.parse(chunkRaw || '{}');
            } catch (e) {
                throw new Error(`Native export chunk returned invalid response: ${chunkRaw || 'empty'}`);
            }
            if (!chunkResult.ok) throw new Error(chunkResult.error || 'Native export chunk failed');
        }

        const finishRaw = bridge.finishExportFile(begin.sessionId);
        let finish = null;
        try {
            finish = JSON.parse(finishRaw || '{}');
        } catch (e) {
            throw new Error(`Native export finish returned invalid response: ${finishRaw || 'empty'}`);
        }
        if (!finish.ok) throw new Error(finish.error || 'Native export finish failed');
        return finish;
    }

    const raw = bridge.saveExportFile(filename, mimeType, base64Data);
    let result = null;
    try {
        result = JSON.parse(raw || '{}');
    } catch (e) {
        throw new Error(`Native export returned invalid response: ${raw || 'empty'}`);
    }
    if (!result.ok) throw new Error(result.error || 'Native export failed');
    return result;
}

async function exportAllData() {
    const statusEl = document.getElementById('export-status');
    if (statusEl) {
        statusEl.textContent = 'Cloud export is paused until authenticated row ownership is deployed.';
    }
}


window.exportAllData = exportAllData;

function bindCriticalUiHandlers() {
    const tabButtons = Array.from(document.querySelectorAll('.tab-btn'));
    tabButtons.forEach(btn => {
        btn.onclick = () => b512UserNav(btn.dataset.tab);
    });

    const firstTab = tabButtons[0];
    if (!(firstTab && typeof firstTab.onclick === 'function')) {
        throw new Error('tab-btn listeners failed to attach');
    }

    document.getElementById('btn-save-evening').onclick = saveEveningClose;
    document.getElementById('btn-lock').onclick = lockMorningData;
    document.getElementById('btn-stop').onclick = stopWatchLoop;
    document.getElementById('btn-rescan').onclick = () => {
        stopWatchLoop();
        STATE.morningExpandedAfterLock = false;
        expandMorning();
        document.getElementById('btn-lock').disabled = false;
        document.getElementById('btn-lock').textContent = '🔒 Lock & Scan';
        document.querySelectorAll('.morning-input').forEach(el => el.disabled = false);
    };

    const themeSwitch = document.getElementById('theme-switch');
    if (themeSwitch) {
        themeSwitch.onchange = (e) => {
            const isDark = e.target.checked;
            document.body.classList.toggle('dark', isDark);
            localStorage.setItem('mr2_theme', isDark ? 'dark' : 'light');
            persistSettingsPatch({
                theme: isDark ? 'dark' : 'light',
                tradeMode: STATE.tradeMode,
                tradeModeExplicit: localTradeModeExplicit()
            });
            document.querySelector('.toggle-icon').textContent = isDark ? '🌙' : '☀️';
            document.querySelector('meta[name="theme-color"]').content = isDark ? '#121218' : '#FFFFFF';
        };
    }
}

// ═══ INIT ═══
// 20 Nov: lifecycle hooks for single-leg pending recovery and the Trade trace.  Visible again -> restore / kick the
// saved requests' single poll chain; any visibility change -> record the Trade display state (hidden => not visible).
// mr-native-bridge-ready is dispatched by MainActivity.injectNativeBridge once window.NativeBridge exists.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('mr-native-bridge-ready', () => {
        try { resumeSingleLegPending('bridge-ready'); } catch (e) { /* retried by the poll chain */ }
        flushSingleLegTrace();
    });
}
document.addEventListener('visibilitychange', () => {
    try { if (document.visibilityState === 'visible') { resumeSingleLegPending('visible'); loadSingleLegStore(); renderAll(); } } catch (e) { /* retried */ }
    try { slTraceObserveTrade('visibility'); } catch (e) { /* trace optional */ }
});
document.addEventListener('DOMContentLoaded', async () => {
    initStickyLayoutObserver();
    try {
        bindCriticalUiHandlers();
        console.info('[boot] tab handlers attached:', typeof document.querySelectorAll('.tab-btn')[0]?.onclick === 'function');
    } catch (e) {
        console.error('[boot] Critical UI handler bind failed:', e);
        const statusEl = document.getElementById('status');
        if (statusEl) statusEl.textContent = `Boot error: ${e.message}`;
        return;
    }

    // Restore local theme and the native-owned locked session before any cloud
    // reads. Activity/WebView recreation must not expose an unlocked morning
    // form while asynchronous boot work is still running.
    try { initTheme(null); } catch (e) { console.warn('[boot] early theme restore failed:', e.message); }
    try { reconcileNativeSessionUi(); } catch (e) { console.warn('[boot] early native session restore failed:', e.message); }
    // 20 Nov: saved single-leg Paper requests are restored at once (no market-hours / freshness / Copilot gate)
    try { resumeSingleLegPending('boot'); } catch (e) { console.warn('[boot] single-leg resume failed:', e.message); }
    try { renderEvControl(); } catch (e) { console.warn('[boot] EV control render failed:', e.message); }   // read-only
    try { renderResearchCollector(); } catch (e) { console.warn('[boot] M0 research render failed:', e.message); }   // read-only
    try { renderC1Pilot(); } catch (e) { console.warn('[boot] C1 pilot render failed:', e.message); }   // read-only
    try { renderCloseOpenCapture(); } catch (e) { console.warn('[boot] close-open render failed:', e.message); }   // read-only

    // b515: navigation state (tab now, scroll once content exists) is restored BEFORE any network await, so a
    // re-created WebView does not sit on the default screen while Supabase/native reads run. Persistence is bound
    // immediately so touches/scrolls during the rest of boot supersede the pending restore scroll.
    const b512ValidTabs = Array.from(document.querySelectorAll('.tab-btn')).map(btn => btn.dataset.tab).filter(Boolean);
    const b512Plan = b512RestoreUiState(b512ValidTabs);
    const b515NavGenAfterRestore = b512NavGen;
    b512BindUiStatePersistence();
    try { console.info(b515RestoreSummaryLine('early')); } catch (e) {}

    // F.2.1b — DB module deleted in F.2; null-guard all DB.* calls so boot completes
    // and button event listeners get attached. Restores rely on localStorage fallback.
    try { if (typeof DB !== 'undefined' && DB.init) DB.init(); } catch (e) { console.warn('[boot] DB.init skipped:', e.message); }
    try { syncUpstoxTokenToNative(); } catch (e) { console.warn('[boot] token sync skipped:', e.message); }
    try { restoreEvaluatorJob(); } catch (e) { console.warn('[boot] restoreEvaluatorJob failed:', e.message); }

    // Fetch all config from Supabase (single query) — localStorage fallback if offline
    let cloudConfig = null;
    try { if (typeof DB !== 'undefined' && DB.getAllConfig) cloudConfig = await DB.getAllConfig(); } catch (e) { console.warn('[boot] DB.getAllConfig skipped:', e.message); }

    try { restoreMorningData(cloudConfig); } catch (e) { console.warn('[boot] restoreMorningData failed:', e.message); }
    try { restoreGlobalContext(cloudConfig); } catch (e) { console.warn('[boot] restoreGlobalContext failed:', e.message); }
    try { restoreEveningClose(cloudConfig); } catch (e) { console.warn('[boot] restoreEveningClose failed:', e.message); }
    // b515: unsaved drafts only after the authoritative form values above (and the native lock) are in place.
    try { b515RestoreDrafts(); } catch (e) { console.warn('[boot] b515 draft restore failed:', e.message); }
    b515BindDraftPersistence();

    // Phase 11: Restore today's poll history (survives refresh + background kill)
    // Fetched separately because getAllConfig now excludes poll_history_* for performance
    const todayKey = 'poll_history_' + API.todayIST();
    let todayPolls = null;
    try { if (typeof DB !== 'undefined' && DB.getConfig) todayPolls = await DB.getConfig(todayKey); } catch (e) { console.warn('[boot] DB.getConfig(poll_history) skipped:', e.message); }
    if (todayPolls && Array.isArray(todayPolls)) {
        STATE.pollHistory = todayPolls;
        STATE.pollCount = todayPolls.length;
    }

    // b97: Restore baseline from Supabase — enables polling after background kill
    const savedBaseline = cloudConfig?.morning_baseline;
    if (savedBaseline && savedBaseline._date === API.todayIST() && savedBaseline.baseline) {
        const nativeBaselineToday = getTodayNativeBaseline();
        if (!nativeBaselineToday) {
            const restoredBaseline = { ...savedBaseline.baseline, date: savedBaseline._date };
            STATE.baseline = restoredBaseline;
            STATE.live = { ...restoredBaseline };
            if (savedBaseline.bnfExpiry) STATE.bnfExpiry = savedBaseline.bnfExpiry;
            if (savedBaseline.nfExpiry) STATE.nfExpiry = savedBaseline.nfExpiry;
            try {
                if (typeof NativeBridge !== 'undefined' && NativeBridge.setBaseline) {
                    NativeBridge.setBaseline(JSON.stringify(restoredBaseline));
                }
            } catch (e) {
                console.warn('[b97] Native baseline restore skipped:', e.message);
            }
            console.log('[b97] Baseline restored from Supabase');
        }
    }

    // Cleanup poll_history keys older than 7 days (fire-and-forget)
    try { if (typeof DB !== 'undefined' && DB.cleanOldPolls) DB.cleanOldPolls(7).catch(() => {}); } catch (e) {}

    initTheme(cloudConfig);
    try { await loadOpenTrade(); } catch (e) { console.warn('[boot] loadOpenTrade failed:', e); }
    try { await loadApprovedBranchProposals(true); } catch (e) { console.warn('[boot] loadApprovedBranchProposals failed:', e.message); }
    // Boot-time signal-accuracy fetch retired with afternoon positioning.

    // b512/b515: a same-day UI state restored above wins; otherwise open trades show the positions tab as before —
    // unless the user (or a native openTab) already navigated during boot.
    if (!b512Plan && b512NavGen === b515NavGenAfterRestore && readNativeJson('getOpenTrades', []).length > 0) {
        switchTab('positions');
    }

    try { renderAll(); } catch (e) { console.warn('[boot] renderAll failed:', e.message); }
    b512SchedulePendingScroll();
    try { console.info(b515RestoreSummaryLine('boot')); } catch (e) {}
    try {
        const restoredJobId = STATE.evaluatorJob?.job_id;
        const restoredJobStatus = String(STATE.evaluatorJob?.status || '').toLowerCase();
        if (restoredJobId && !['completed', 'failed', 'rejected'].includes(restoredJobStatus)) {
            await refreshEvaluatorJobStatus(restoredJobId, { allowReschedule: true });
        }
    } catch (e) {
        console.warn('[boot] evaluator status restore failed:', e.message);
    }

    // Auto-ingestion is native-owned. The service should start on market open
    // when token/schedule conditions are met, even if Lock & Scan is never pressed.
    maybeAutoStartNativeIngestion('boot');
    const todayBaseline = getTodayNativeBaseline();
    if (todayBaseline && readNativeJson('getServiceStatus', {}).running) {
        console.log(`[b162] Restored active service: ${readNativeJson('getPollHistory', []).length} polls restored`);
        reconcileNativeSessionUi();
    } else {
        updateWatchStatusHint(readNativeJson('getServiceStatus', {}));
    }

    // Native Kotlin+Chaquopy runtime owns all analysis.

    // Global Direction inputs — live update on change + auto-save + recompute boost
    document.addEventListener('change', (e) => {
        const gd = safeParseNB(NativeBridge.getGlobalDirection(), {});
        if (e.target.id === 'in-dow-now') {
            gd.dowNow = e.target.value ? parseFloat(e.target.value) : null;
        } else if (e.target.id === 'in-crude-now') {
            gd.crudeNow = e.target.value ? parseFloat(e.target.value) : null;
        } else if (e.target.id === 'in-gift-now') {
            gd.giftNow = e.target.value ? parseFloat(e.target.value) : null;
        } else { return; }
        if (typeof NativeBridge !== 'undefined' && NativeBridge.setGlobalDirection) {
            NativeBridge.setGlobalDirection(JSON.stringify(gd));
        }
        // Auto-save to localStorage + Supabase with date stamp
        const saveData = { ...gd, _date: API.todayIST() };
        localStorage.setItem('mr2_global_context', JSON.stringify(saveData));
        DB.setConfig('global_direction', saveData);

        // Global Direction persisted; afternoon computeGlobalBoost retired.
        renderAll();
    });

    // Global Direction explicit save button (mobile-friendly — change event may not fire)
    document.addEventListener('click', (e) => {
        if (e.target.id !== 'btn-save-global-dir') return;
        const gd = safeParseNB(NativeBridge.getGlobalDirection(), {});
        const dowEl = document.getElementById('in-dow-now');
        const crudeEl = document.getElementById('in-crude-now');
        const giftEl = document.getElementById('in-gift-now');
        if (dowEl) gd.dowNow = dowEl.value ? parseFloat(dowEl.value) : null;
        if (crudeEl) gd.crudeNow = crudeEl.value ? parseFloat(crudeEl.value) : null;
        if (giftEl) gd.giftNow = giftEl.value ? parseFloat(giftEl.value) : null;
        if (typeof NativeBridge !== 'undefined' && NativeBridge.setGlobalDirection) {
            NativeBridge.setGlobalDirection(JSON.stringify(gd));
        }
        const saveData = { ...gd, _date: API.todayIST() };
        localStorage.setItem('mr2_global_context', JSON.stringify(saveData));
        DB.setConfig('global_direction', saveData);
        // Afternoon computeGlobalBoost retired; keep save feedback + render.
        // Show saved feedback
        const badge = document.getElementById('global-dir-saved');
        if (badge) { badge.style.display = 'inline'; setTimeout(() => badge.style.display = 'none', 2000); }
        renderAll();
    });

    // b99: VISIBILITY CHANGE — instant recovery when app returns from background
    // Android suspends WebView JS in background. When user returns, timers may be stale.
    // This ensures immediate poll + brain run instead of waiting for next 5-min interval.
    document.addEventListener('visibilitychange', async () => {
        if (document.visibilityState !== 'visible') return;
        const serviceStatus = readNativeJson('getServiceStatus', {});
        maybeAutoStartNativeIngestion('resume');
        try { await loadApprovedBranchProposals(true); } catch (e) { console.warn('[resume] loadApprovedBranchProposals failed:', e.message); }
        if (STATE.evaluatorJob?.job_id) {
            try {
                const status = String(STATE.evaluatorJob.status || '').toLowerCase();
                if (!['completed', 'failed', 'rejected'].includes(status)) {
                    await refreshEvaluatorJobStatus(STATE.evaluatorJob.job_id, { allowReschedule: true });
                }
            } catch (e) {
                console.warn('[resume] evaluator status refresh failed:', e.message);
            }
        }
        if (!todayNativeSessionActive(serviceStatus) && !serviceStatus.running) {
            clearSessionDerivedState();
            updateWatchStatusHint(serviceStatus);
            renderAll();
            return;
        }

        // Phase 4: NATIVE MODE — full pull from Kotlin, no lightFetch
        if (STATE._nativeMode && window.NativeBridge) {
            console.log('[Phase 4] App resumed — pulling all data from Kotlin');
            try {
                // Pull polls
                if (window.NativeBridge.getPollHistory) {
                    const rawPolls = window.NativeBridge.getPollHistory();
                    const nativePolls = safeParseNB(rawPolls, []);
                    if (Array.isArray(nativePolls)) {
                        STATE.pollHistory = nativePolls;
                        STATE.pollCount = nativePolls.length;
                    }
                }
                // Pull brain result (verdict, market, positions, effective bias)
                if (window.NativeBridge.getBrainResult) {
                    const brJson = window.NativeBridge.getBrainResult();
                    if (brJson && brJson !== '{}' && brJson !== 'null' && brJson !== '') {
                        const br = JSON.parse(brJson);
                        adoptBrainResult(br);
                        if (br.effective_bias && br.effective_bias.bias) {
                            STATE.effectiveBias = {
                                bias: br.effective_bias.bias, strength: br.effective_bias.strength || '',
                                net: br.effective_bias.net, morning_weight: br.effective_bias.morning_weight,
                                drift_reasons: br.effective_bias.drift_reasons || [],
                                label: `${br.effective_bias.strength ? br.effective_bias.strength + ' ' : ''}${br.effective_bias.bias}`
                            };
                        }
                    }
                }
                // Legacy fallback only. In normal native mode, brain result owns watchlist/candidates.
                if ((!bd.watchlist || !bd.watchlist.length) && window.NativeBridge.getCandidates) {
                    const candJson = window.NativeBridge.getCandidates();
                    if (candJson && candJson !== '[]' && candJson !== 'null') {
                        const cands = JSON.parse(candJson);
                        if (Array.isArray(cands) && cands.length > 0) {
                            STATE.candidates = cands;
                            STATE.watchlist = cands.slice(0, 6);
                        }
                    }
                }
                // Codex R3-lite: resume ADOPTS the native positions; it never publishes this page's older copy back as an edit.
                // Commands native did not acknowledge are re-sent first, so the adoption below reads the resulting native truth.
                retryPendingNativeOpenCommands();
                adoptNativeOpenTrades('resume');
                // b118: Re-restore global direction on resume — STATE resets on background kill
                try {
                    const freshConfig = await DB.getConfig('global_direction');
                    if (freshConfig) restoreGlobalContext({ global_direction: freshConfig });
                } catch { /* non-critical */ }
            } catch(e) {
                console.warn('[Phase 4] Kotlin pull failed:', e.message);
            }
            updateWatchStatusHint(readNativeJson('getServiceStatus', serviceStatus));
            renderAll();
            return; // No lightFetch in native mode
        }

        // BROWSER MODE — existing recovery logic
        const resumeStatus = readNativeJson('getServiceStatus', {});
        const sinceLastPoll = (resumeStatus.lastPoll) ? (Date.now() - resumeStatus.lastPoll) / 60000 : 999;
        if (sinceLastPoll >= 4) {
            console.log(`[b108] App returned from background. Last poll ${sinceLastPoll.toFixed(1)}min ago. Immediate recovery.`);
            const el = document.getElementById('watch-status');
            if (el) el.textContent = '🔄 Recovering from background...';
            try {
                await lightFetch();
                updateWatchStatusHint(readNativeJson('getServiceStatus', resumeStatus));
            } catch(e) {
                console.warn('[b108] Recovery poll failed:', e.message);
                updateWatchStatusHint(readNativeJson('getServiceStatus', resumeStatus));
            }
        }
    });
});

function initStickyLayoutObserver() {
    updateStickyLayout();
    window.addEventListener('resize', updateStickyLayout);
    window.addEventListener('orientationchange', updateStickyLayout);
    if (window.ResizeObserver) {
        const observer = new ResizeObserver(updateStickyLayout);
        const header = document.querySelector('.app-header');
        const ticker = document.getElementById('live-ticker');
        if (header) observer.observe(header);
        if (ticker) observer.observe(ticker);
    }
}

function initTheme(cloudConfig) {
    const settings = cloudConfig?.settings || null;
    STATE.settingsConfig = settings ? { ...settings } : null;
    const savedTheme = settings?.theme || localStorage.getItem('mr2_theme');
    // Restore trade mode from saved UI settings first; native is a fallback only.
    const savedMode = settings?.tradeMode || localStorage.getItem(LS_TRADE_MODE);
    const savedModeExplicit = settings?.tradeModeExplicit === true || localTradeModeExplicit();
    if (savedMode === 'intraday' || savedMode === 'swing') {
        STATE.tradeMode = savedModeExplicit ? savedMode : DEFAULT_TRADE_MODE;
    }
    try {
        const nativeMode = (typeof NativeBridge !== 'undefined' && NativeBridge.getTradeMode) ? NativeBridge.getTradeMode() : '';
        const nativeModeExplicit = (typeof NativeBridge !== 'undefined' && NativeBridge.getTradeModeExplicit)
            ? !!NativeBridge.getTradeModeExplicit()
            : false;
        if (savedMode === 'intraday' || savedMode === 'swing') {
            if (savedModeExplicit) {
                setLocalTradeMode(STATE.tradeMode, true);
            } else {
                setLocalTradeMode(DEFAULT_TRADE_MODE, false);
                persistSettingsPatch({ theme: savedTheme === 'dark' ? 'dark' : 'light', tradeMode: DEFAULT_TRADE_MODE, tradeModeExplicit: false });
            }
            if (typeof NativeBridge !== 'undefined') {
                if (savedModeExplicit && NativeBridge.setTradeMode) {
                    NativeBridge.setTradeMode(STATE.tradeMode);
                } else if (!savedModeExplicit && NativeBridge.setTradeModeDefault) {
                    NativeBridge.setTradeModeDefault(STATE.tradeMode);
                }
            }
        } else if (nativeMode === 'intraday' || nativeMode === 'swing') {
            if (nativeModeExplicit) {
                STATE.tradeMode = nativeMode;
                setLocalTradeMode(STATE.tradeMode, true);
                persistSettingsPatch({ theme: savedTheme === 'dark' ? 'dark' : 'light', tradeMode: STATE.tradeMode, tradeModeExplicit: true });
            } else {
                STATE.tradeMode = nativeMode === 'swing' ? DEFAULT_TRADE_MODE : nativeMode;
                setLocalTradeMode(STATE.tradeMode, false);
                persistSettingsPatch({ theme: savedTheme === 'dark' ? 'dark' : 'light', tradeMode: STATE.tradeMode, tradeModeExplicit: false });
                if (typeof NativeBridge !== 'undefined' && NativeBridge.setTradeModeDefault) {
                    NativeBridge.setTradeModeDefault(STATE.tradeMode);
                }
            }
        } else if (typeof NativeBridge !== 'undefined' && NativeBridge.setTradeModeDefault) {
            NativeBridge.setTradeModeDefault(STATE.tradeMode);
        }
    } catch {}
    if (savedTheme === 'dark') {
        document.body.classList.add('dark');
        const toggle = document.getElementById('theme-switch');
        if (toggle) toggle.checked = true;
        const icon = document.querySelector('.toggle-icon');
        if (icon) icon.textContent = '🌙';
        document.querySelector('meta[name="theme-color"]').content = '#121218';
    }
}
