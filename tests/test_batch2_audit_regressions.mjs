import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { source, fn } from './b560_projection_harness.mjs';

test('a committed entry with a lost response is read back by its durable UID and retries never rewrite it', async () => {
    const rows = new Map();
    let readable = false;
    const calls = [];
    const sb = {
        from: () => ({
            upsert: async (row, opts) => {
                calls.push([row.manual_entry_uid, opts]);
                if (!rows.has(row.manual_entry_uid)) rows.set(row.manual_entry_uid, { ...row, id: 100 });
                throw new Error('response lost after commit');
            },
            select: () => ({ eq: (_, uid) => ({ maybeSingle: async () => ({
                data: readable ? rows.get(uid) : null
            }) }) })
        })
    };
    const installed = [];
    const el = {};
    let cleared = 0;
    const context = vm.createContext({
        sb, console, MANUAL_ENTRY_PENDING_KEY: 'manual-entry', addOpenTradeToState: trade => {
            installed.push(trade.id);
            return { ok: true };
        },
        localStorage: { removeItem: () => cleared++ },
        document: { getElementById: () => el }
    });
    const db = source.slice(source.indexOf('const DB = {'), source.indexOf('function sanitizeTradeForInsert'));
    vm.runInContext(db + fn('sanitizeTradeForInsert') + fn('showManualEntryPending') +
        'async ' + fn('finishManualEntry') + '\nDB._client = sb;', context);
    const pending = { trade: { paper: true, status: 'OPEN', entry_snapshot: { manual_entry_uid: 'test-entry' } } };
    assert.equal(await context.finishManualEntry(pending, true), false);
    assert.equal(rows.size, 1);
    assert.equal(cleared, 0);
    assert.deepEqual(installed, []);
    readable = true;
    assert.equal(await context.finishManualEntry(pending, false), true);
    assert.equal(calls.length, 1, 'boot readback must never submit');
    assert.deepEqual(installed, [100]);
    rows.get('test-entry').status = 'CLOSED';
    assert.equal(await context.finishManualEntry(pending, true), true);
    assert.equal(rows.size, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[1][0], calls[0][0]);
    assert.equal(calls[1][1].ignoreDuplicates, true);
    assert.deepEqual(installed, [100], 'a cloud close must never be reopened');
});

test('cached valuation requires the exact expiry and instrument key', () => {
    const leg = { contract_expiry: '2026-12-29', instrument_key: 'NSE_FO|DEC',
        underlying_key: 'NSE_INDEX|Nifty Bank', ltp: 300, bid: 300, ask: 301 };
    const context = vm.createContext({ readNativeJson: () => ({ strikes: { 64000: { CE: leg } } }) });
    vm.runInContext(['buildCloseLegQuotes', 'optionLegQuote', 'asFiniteNumber'].map(fn).join('\n'), context);
    const trade = { buy_strike: 64000, buy_type: 'CE', expiry: '2027-01-26', buy_instrument_key: 'NSE_FO|JAN' };
    assert.equal(Object.keys(context.buildCloseLegQuotes(trade)).length, 0);
    trade.expiry = '2026-12-29';
    assert.equal(Object.keys(context.buildCloseLegQuotes(trade)).length, 0);
    trade.buy_instrument_key = 'NSE_FO|DEC';
    assert.equal(context.buildCloseLegQuotes(trade).buy.bid, 300);
});

test('Position refresh only replaces the list after mounting the manual form', () => {
    const nodes = {};
    const position = {
        set innerHTML(html) {
            this.writes = (this.writes || 0) + 1;
            nodes['position-live-list'] = { contains: () => false, innerHTML: '' };
            nodes['mt-expiry'] = { value: '2027-01-26' };
            nodes['mt-reason'] = { value: 'draft' };
        }
    };
    nodes.position = position;
    const context = vm.createContext({
        STATE: { bnfExpiry: '2026-12-29' }, document: { getElementById: id => nodes[id] },
        readNativeJson: (_, fallback) => fallback, escapeHtml: String, bnfPaperCardView: () => null,
        bnfPositionCards: () => '', renderSnapshot: () => ({ openTrades: [], serviceStatus: {} }),
        brainFreshnessStatus: () => ({ fresh: false }), openPositionsEmptyHtml: () => '',
        formatServiceLastPoll: () => '',
    });
    vm.runInContext(fn('renderPosition') + fn('manualPaperFormHtml'), context);
    context.renderPosition();
    context.renderPosition();
    assert.equal(position.writes, 1);
    assert.equal(nodes['mt-expiry'].value, '2027-01-26');
    assert.equal(nodes['mt-reason'].value, 'draft');
});

test('Live Logs refresh keeps an opened drawer open when recovery status changes', () => {
    let drawers = [];
    let content = 'before';
    const details = {
        dataset: {},
        querySelectorAll: selector => selector.includes('[open]') ? drawers.filter(x => x.open) : drawers,
        set innerHTML(_) { drawers = ['Data & recovery', 'Source & build details'].map(textContent =>
            ({ open: false, querySelector: () => ({ textContent }) })); }
    };
    const context = vm.createContext({
        document: { readyState: 'loading', addEventListener() {}, getElementById: () => details },
        window: {}, bnfLogsDetailsHtml: () => content
    });
    vm.runInContext(readFileSync(new URL('../log-viewer.js', import.meta.url), 'utf8'), context);
    context.window.LogViewer.refresh();
    drawers[0].open = true;
    content = 'after';
    context.window.LogViewer.refresh();
    assert.equal(drawers[0].open, true);
    assert.equal(drawers[1].open, false);
});

test('settlement remains pending until native acknowledges the write and ignores a second tap', () => {
    const pending = [];
    const alerts = [];
    const context = vm.createContext({
        STATE: {}, nativeBridge: () => ({ getBnfPaperSettlementResult() {} }),
        confirm: () => true, alert: text => alerts.push(text), setTimeout: f => pending.push(f),
        renderBnfPaperCard() {}, bnfRefreshPositionStatus() {}, document: { querySelectorAll: () => [] },
    });
    let queued = 0;
    context.readNativeJson = name => {
        if (name === 'setBnfPaperSettlementValue') { queued++; return { queued: true }; }
        return pending.length === 0 && queued === 1 && context.done ? { status: 'STORED' } : { queued: true };
    };
    vm.runInContext(fn('bnfPaperSubmitSettlement') + fn('bnfPaperFollowSettlement'), context);
    const button = { closest: () => ({ querySelector: selector => ({ value: selector.includes('value') ? '64000' : 'NSE ref' }) }) };
    context.bnfPaperSubmitSettlement('2026-12-29', button);
    context.bnfPaperSubmitSettlement('2026-12-29', button);
    assert.equal(queued, 1);
    assert.equal(button.disabled, true);
    assert.deepEqual(alerts, []);
    context.done = true;
    pending.shift()();
    assert.equal(button.disabled, false);
    assert.match(alerts[0], /recorded/);
});


test('settlement timeout unlocks a replacement button without touching another expiry or clearing inputs', () => {
    const replacement = { disabled: true };
    const unrelated = { disabled: true };
    const forms = [replacement, unrelated].map((button, i) => ({
        dataset: { settlementExpiry: ['2026-12-29', '2027-01-26'][i] },
        querySelector: () => button
    }));
    const alerts = [];
    const context = vm.createContext({
        STATE: { bnfSettlementInFlight: { '2026-12-29': true, '2027-01-26': true } },
        readNativeJson: () => ({ queued: true }), alert: value => alerts.push(value),
        document: { querySelectorAll: () => forms },
    });
    vm.runInContext(fn('bnfPaperFollowSettlement'), context);
    context.bnfPaperFollowSettlement('2026-12-29', { disabled: true }, 40);
    assert.equal(replacement.disabled, false);
    assert.equal(unrelated.disabled, true);
    assert.equal(context.STATE.bnfSettlementInFlight['2026-12-29'], undefined);
    assert.match(alerts[0], /unconfirmed/);
});

test('pending confirmation and retry stay visible with the entry form collapsed', () => {
    const context = vm.createContext({ escapeHtml: s => s, STATE: {}, readNativeJson: (_, fallback) => fallback });
    vm.runInContext(fn('manualPaperFormHtml'), context);
    const html = context.manualPaperFormHtml();
    assert.ok(html.indexOf('id="mt-pending"') >= 0);
    assert.ok(html.indexOf('Check or retry this entry') < html.indexOf('<details'));
});
