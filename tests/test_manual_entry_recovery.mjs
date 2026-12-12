import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { source, fn } from './b560_projection_harness.mjs';

const dbSource = source.slice(source.indexOf('const DB = {'), source.indexOf('function sanitizeTradeForInsert'));

function harness({ online }) {
    let uidSeed = 0;
    const store = new Map();
    const alerts = [];
    const offlineSaves = [];
    const fields = { 'mt-expiry': '2026-12-29', 'mt-lots': '1', 'mt-type': 'LONG_CE', 'mt-buy': '64000',
        'mt-buy-ltp': '300', 'mt-stop': '150', 'mt-target': '600', 'mt-reason': 'synthetic' };
    const pendingEl = { hidden: true };
    const fieldsById = Object.fromEntries(Object.entries(fields).map(([id, value]) => [id, { value }]));
    const ctx = vm.createContext({
        console, JSON, Object, Number, String, Array, Math, Date, Error, Uint8Array, Promise,
        crypto: { getRandomValues: a => a.fill(++uidSeed) },
        navigator: { onLine: online },
        STATE: {}, MANUAL_ENTRY_PENDING_KEY: 'manual_paper_entry_pending_v1',
        OPEN_TRADE_FINAL_REFUSALS: new Set(['REFUSED_CLOSED', 'REFUSED_DURABLE_CLOSE', 'REJECTED_INVALID']),
        localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) },
        document: { getElementById: id => id === 'mt-pending' ? pendingEl : fieldsById[id] || null },
        alert: t => alerts.push(t),
        readNativeJson: (name, fallback) => name === 'resolveManualPaperLot'
            ? { ok: true, contract_lot_size: 30, number_of_lots: 1, quantity_units: 30 }
            : name === 'getServiceStatus' ? { running: true } : fallback,
        validateManualPaperInputs() {},
        buildManualPaperTrade: (input) => ({ paper: true, status: 'OPEN', strategy_type: input.type,
            expiry: input.expiry, buy_instrument_key: input.buyKey, entry_snapshot: { manual_entry: true, manual_paper_contract_version: 1 } }),
        resolveManualPaperKeys: async (_, expiry, legs) => ['NSE_FO|' + legs[0].strike, null],
        attachManualPaperContext() {}, readVixPreviousCloseAttribution: () => ({}), readValidatedMorningFiiDii: () => ({}),
        API: { minutesSinceOpen: () => 120 }, canPaperTrade: () => true, paperTradeCapacity: () => ({ limit: 5 }),
        saveOfflinePaperEntry: t => { offlineSaves.push(t); return true; },
        presentCloudSavedEntry: () => ({ ok: true }), addOpenTradeToState: () => ({ ok: true }),
        startWatchLoop() {}, renderAll() {}, confirm: () => true,
    });
    // Supabase client whose write commits and whose response is lost, then the device loses network.
    const committed = new Map();
    let network = true;
    ctx.sb = {
        from: () => ({
            upsert: async row => {
                if (!network) throw new TypeError('Failed to fetch');
                committed.set(row.manual_entry_uid, { ...row, id: 501 });
                throw new TypeError('Failed to fetch'); // response lost after commit
            },
            select: () => ({ eq: (_, uid) => ({ maybeSingle: async () => {
                if (!network) throw new TypeError('Failed to fetch');
                return { data: null, error: { code: 'PGRST000' } }; // readback also fails as the link drops
            } }) })
        })
    };
    vm.runInContext(dbSource + fn('sanitizeTradeForInsert') + fn('pendingManualEntry') + fn('showManualEntryPending') +
        fn('clearManualPaperFills') + 'async ' + fn('finishManualEntry') + 'async ' + fn('resolvePendingManualEntry') +
        'async ' + fn('logManualTrade') + '\nDB._client = sb;', ctx);
    return { ctx, store, alerts, offlineSaves, pendingEl, committed, fieldsById, setNetwork: v => { network = v; ctx.navigator.onLine = v; } };
}

const pendingKey = 'manual_paper_entry_pending_v1';

test('a lost cloud ACK permits a different device-only entry and protects the pending contract', async () => {
    const h = harness({ online: true });
    await h.ctx.logManualTrade();
    const original = h.store.get(pendingKey);
    assert.equal(h.committed.size, 1);
    assert.ok(original);
    assert.equal(h.pendingEl.hidden, false);
    h.setNetwork(false);
    h.fieldsById['mt-buy'].value = '64000';
    await h.ctx.logManualTrade();
    assert.match(h.alerts.at(-1), /pending entry/);
    assert.equal(h.offlineSaves.length, 0);
    h.fieldsById['mt-buy'].value = '64100';
    await h.ctx.logManualTrade();
    assert.equal(h.offlineSaves.length, 1);
    assert.equal(h.offlineSaves[0].buy_instrument_key, 'NSE_FO|64100');
    assert.equal(h.store.get(pendingKey), original);
    assert.equal(h.committed.size, 1);
});

for (const [code, readbackFails, clear] of [
    ['23514', false, true], ['23514', true, false], ['PGRST204', false, false],
]) {
    test(`retry ${code} with readback failure=${readbackFails} clears pending=${clear}`, async () => {
        const h = harness({ online: true });
        await h.ctx.logManualTrade();
        const original = h.store.get(pendingKey);
        h.ctx.sb.from = () => ({
            upsert: async () => ({ error: { code } }),
            select: () => ({ eq: () => ({ maybeSingle: async () => readbackFails
                ? { error: { code: 'PGRST000' } }
                : { data: null, error: null } }) })
        });
        await h.ctx.resolvePendingManualEntry(true);
        assert.equal(h.store.get(pendingKey), clear ? undefined : original);
        assert.equal(h.pendingEl.hidden, clear);
        assert.match(h.alerts.at(-1), clear ? /submit a corrected entry/ : /kept for reconciliation/);
    });
}

test('restart reconciles the original UID by reading only and leaves a separate draft intact', async () => {
    const h = harness({ online: true });
    await h.ctx.logManualTrade();
    const saved = [...h.committed.values()][0];
    h.fieldsById['mt-buy'].value = '64050';
    h.pendingEl.hidden = true;
    h.ctx.sb.from = () => ({
        upsert: async () => assert.fail('restart must never submit'),
        select: () => ({ eq: (_, uid) => ({ maybeSingle: async () => {
            assert.equal(uid, saved.manual_entry_uid);
            return { data: { id: 501, paper: true, status: 'OPEN' } };
        } }) })
    });
    await h.ctx.resolvePendingManualEntry();
    assert.equal(h.store.size, 0);
    assert.equal(h.fieldsById['mt-buy'].value, '64050');
});

test('a pending entry reserves capacity until its UID is present in native positions', () => {
    const uid = 'pending-uid';
    let rows = [{ id: 1, paper: true, index_key: 'BNF', local_only: true }];
    const context = vm.createContext({
        PAPER_TRADE_LIMIT_PER_INDEX: 2, currentOpenTrades: () => rows,
        pendingManualEntry: () => ({ trade: { index_key: 'BNF', entry_snapshot: { manual_entry_uid: uid } } }),
    });
    vm.runInContext(fn('parsedObject') + fn('paperTradeCapacity'), context);
    assert.equal(context.paperTradeCapacity('BNF').count, 2);
    assert.equal(context.paperTradeCapacity('BNF').available, false);
    rows = [{ id: 2, paper: true, index_key: 'BNF', entry_snapshot: JSON.stringify({ manual_entry_uid: uid }) }];
    assert.equal(context.paperTradeCapacity('BNF').count, 1);
});
