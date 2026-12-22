import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {fn, source} from './b560_projection_harness.mjs';

const fixture = {simulated_clock_ms: 1797397541018, view: {
    scope: 'RESEARCH_ONLY', status: 'AVAILABLE', expiry: '2026-12-29',
    target_ms: 1797398100000, pairs: [[63000, 'NSE_FO|1', 'NSE_FO|2']],
    premium_quantiles: [[99, 105, 111, 20, 25, 30]]
}};
class SimulatedDate extends Date { static now() { return fixture.simulated_clock_ms; } }
const context = {Date: SimulatedDate,
    escapeHtml: s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    bnfPaperPx: n => Number(n).toFixed(2),
    bnfIst: n => new Date(n).toISOString()};
vm.createContext(context);
vm.runInContext(fn('bnfRollingResearchHtml'), context);
vm.runInContext(fn('bnfMatchingEvaluationCounts'), context);
vm.runInContext(fn('bnfWaitDiagnosticsHtml'), context);
vm.runInContext(fn('bnfAckCardDisplayed'), context);
vm.runInContext(source.match(/const BNF_PAPER_DIAGNOSTIC_CATEGORIES = \[[^\]]+\];/)[0], context);

test('native readback renders the conditioned forecast as read-only research', () => {
    const result = context.bnfRollingResearchHtml({forecast_artifacts: {research_projection: fixture.view}});
    const band = fixture.view.premium_quantiles[0];
    assert.match(result, /Research premium ranges/);
    assert.ok(result.includes(Number(band[1]).toFixed(2)));
    assert.ok(result.includes(Number(band[4]).toFixed(2)));
    assert.match(result, /2026-12-29/);
    assert.doesNotMatch(result, /onclick|<button/);
    assert.ok(source.includes('bnfRollingResearchHtml(c.inputs)'));
});

test('expired, unavailable, invalid and non-research forecasts are hidden', () => {
    for (const change of [
        {target_ms: fixture.simulated_clock_ms},
        {status: 'MISSING'}, {scope: 'EXECUTION'}, {expiry: '<invalid>'},
        {premium_quantiles: [[20, 10, 30, 10, 20, 30]]}
    ]) {
        const view = {...fixture.view, ...change};
        assert.equal(context.bnfRollingResearchHtml({forecast_artifacts: {research_projection: view}}), '');
    }
});

test('an old cached view is labelled when refresh is due', () => {
    const view = {...fixture.view, status: 'REFRESH_DUE'};
    assert.match(context.bnfRollingResearchHtml({forecast_artifacts: {research_projection: view}}), /refresh due/);
});

test('the Paper card renders the range without changing WAIT', () => {
    const element = {innerHTML: '', dataset: {}};
    const card = {state: 'WAIT', action: 'WAIT', decision_id: 'test', why: [],
        inputs: {forecast_artifacts: {research_projection: fixture.view}}};
    Object.assign(context, {document: {getElementById: () => element},
        bnfPaperCardView: () => card, STATE: {}, bnfPaperDisplayState: () => 'WAIT',
        bnfPaperSettingsForm: () => '', bnfPaperCapitalSync: () => '', bnfPaperInputsTable: () => '',
        bnfV10BenchmarkHtml: () => '', bnfEvaluationHtml: () => '', bnfPositionActive: () => false,
        bnfReasonText: value => value, readNativeJson: () => null});
    vm.runInContext(fn('renderBnfPaperCard'), context);
    context.renderBnfPaperCard();
    assert.match(element.innerHTML, /WAIT — no recommendation/);
    assert.match(element.innerHTML, /Research premium ranges/);
    assert.doesNotMatch(element.innerHTML, /<button/);
});

test('WAIT explains the exact retained candidate without making it actionable', () => {
    const element = {innerHTML: '', dataset: {}};
    const card = {state: 'WAIT', action: 'WAIT', decision_id: 'test', why: [], inputs: {},
        diagnostic_alternatives: {LONG_CE: {candidate_id:'LONG_CE_2026-12-29_63000', horizon:'60m',
            policy_session_mean_rupees:-174.12, lcb_rupees:-428.21, refusals:['LCB_NOT_POSITIVE']}}};
    Object.assign(context, {document: {getElementById: () => element}, bnfPaperCardView: () => card,
        STATE: {}, bnfPaperDisplayState: () => 'WAIT', bnfPaperSettingsForm: () => '',
        bnfPaperCapitalSync: () => '', bnfPaperInputsTable: () => '', bnfV10BenchmarkHtml: () => '',
        bnfEvaluationHtml: () => '', bnfPositionActive: () => false, bnfReasonText: value => value,
        bnfPaperRupees: value => value == null ? '—' : `₹${Math.round(value)}`, readNativeJson: () => null});
    vm.runInContext(fn('renderBnfPaperCard'), context);
    context.renderBnfPaperCard();
    assert.match(element.innerHTML, /63000 · 60m/);
    assert.match(element.innerHTML, /₹-174/);
    assert.match(element.innerHTML, /₹254/);
    assert.match(element.innerHTML, /₹-428/);
    assert.match(element.innerHTML, /not the complete menu/);
    assert.doesNotMatch(element.innerHTML, /<button/);
});

test('the rendered Trade card passes only its own sealed evaluation counts', () => {
    const element = {innerHTML: '', dataset: {}};
    const card = {state: 'WAIT', action: 'WAIT', decision_id: 'decision-test', decision_hash: 'sealed-hash',
        as_of_ms: fixture.simulated_clock_ms, why: [], inputs: {}};
    let projection = {...card, latest_counts: {candidates: 17}}, seen;
    Object.assign(context, {document: {getElementById: () => element},
        bnfPaperCardView: () => card, STATE: {}, bnfPaperDisplayState: () => 'WAIT',
        bnfPaperSettingsForm: () => '', bnfPaperCapitalSync: () => '', bnfPaperInputsTable: () => '',
        bnfV10BenchmarkHtml: () => '', bnfEvaluationHtml: (c, counts) => { seen = counts; return ''; },
        bnfPositionActive: () => false, bnfReasonText: value => value, readNativeJson: () => projection});
    vm.runInContext(fn('renderBnfPaperCard'), context);
    context.renderBnfPaperCard();
    assert.equal(seen, projection.latest_counts);
    for (const changes of [{decision_id: 'other'}, {decision_hash: 'other'},
                           {as_of_ms: card.as_of_ms+1}, {as_of_ms: undefined}]) {
        projection = {...card, ...changes, latest_counts: {candidates: 99}};
        context.renderBnfPaperCard();
        assert.equal(seen, null);
        assert.match(element.innerHTML, /WAIT — no recommendation/);
        assert.doesNotMatch(element.innerHTML, /<button/);
    }
});

test('experimental Paper authority is labelled without exposing the incumbent or an extra admission', () => {
    const element = {innerHTML: '', dataset: {}};
    const card = {state: 'WAIT', action: 'WAIT', decision_id: 'test', why: [], inputs: {},
        recommendation_policy: {authority: 'BNF_EXPERIMENTAL_PAPER_LONG_FIRST_V1'},
        experimental_paper_comparison: {incumbent: {candidate_id: 'SILENT_PRIVATE_COMPARATOR'}}};
    Object.assign(context, {document: {getElementById: () => element}, bnfPaperCardView: () => card,
        bnfPaperDisplayState: () => 'WAIT', bnfPaperSettingsForm: () => '', bnfPaperCapitalSync: () => '',
        bnfPaperInputsTable: () => '', bnfV10BenchmarkHtml: () => '', bnfEvaluationHtml: () => '',
        bnfPositionActive: () => false, bnfReasonText: value => value, readNativeJson: () => null});
    vm.runInContext(fn('renderBnfPaperCard'), context);
    context.renderBnfPaperCard();
    assert.match(element.innerHTML, /Experimental Paper selection.*economic validation pending/);
    assert.match(element.innerHTML, /WAIT — no recommendation/);
    assert.doesNotMatch(element.innerHTML, /SILENT_PRIVATE_COMPARATOR|<button/);
    card.recommendation_policy = {authority: 'BNF_EXPERIMENTAL_PAPER_LONG_FIRST_V2'};
    context.renderBnfPaperCard();
    assert.match(element.innerHTML, /Experimental Paper selection · long options first, then protected spreads · economic validation pending/);
    assert.doesNotMatch(element.innerHTML, /SILENT_PRIVATE_COMPARATOR|<button/);
    card.recommendation_policy = {authority: 'BNF_EXPERIMENTAL_PAPER_LONG_FIRST_V9'};
    context.renderBnfPaperCard();
    assert.doesNotMatch(element.innerHTML, /Experimental Paper selection/);
    delete card.recommendation_policy;
    context.renderBnfPaperCard();
    assert.doesNotMatch(element.innerHTML, /Experimental Paper selection/);
});
