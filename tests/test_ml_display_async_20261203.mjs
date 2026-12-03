import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
function fn(name) {
    const start = source.indexOf('function ' + name + '(');
    return source.slice(start, source.indexOf('\n}\n', start) + 3);
}

test('actual ML display wrappers use published native state with held background requests', () => {
    const calls = [], timers = [];
    let answer = {state:'UNKNOWN', refreshing:true, data:null};
    const context = {
        STATE:{activeTab:'positions'}, JSON, Object, Date,
        safeParseNB: JSON.parse,
        NativeBridge:{
            getMLDisplaySnapshot:(key,limit) => { calls.push([key,limit]); return JSON.stringify(answer); },
            getMLDecisions:() => { throw Error('blocking legacy getter'); }
        },
        setTimeout:fn => { timers.push(fn); return timers.length; }
    };
    vm.createContext(context);
    vm.runInContext(['readMLDisplaySnapshot','getMLDecisionsCached'].map(fn).join('\n'),context);
    assert.equal(context.getMLDecisionsCached().length,0);
    assert.equal(context.STATE.mlDisplayStates.decisions.state,'UNKNOWN');
    assert.equal(timers.length,0);
    answer={state:'STALE',refreshing:false,data:[{id:326}],error:'offline'};
    assert.equal(context.getMLDecisionsCached()[0].id,326);
    assert.equal(context.STATE.mlDisplayStates.decisions.state,'STALE');
    context.STATE.activeTab='ml';
    context.getMLDecisionsCached();
    context.getMLDecisionsCached();
    assert.equal(timers.length,1);
});

test('Positions render never enters the hidden ML history renderer on the new native contract', () => {
    let mlRenders=0;
    const context={STATE:{activeTab:'positions'},bd:{},CURRENT_RENDER_SNAPSHOT:null,
        NativeBridge:{getMLDisplaySnapshot:()=>{}},
        captureOpenDetailsState:()=>({}),pullRenderSnapshot:()=>({}),
        renderML:()=>{mlRenders++;}};
    for(const name of ['refreshBrainData','renderEvExperiment','applyRuleBFills','renderEvControl',
        'renderResearchCollector','renderC1Pilot','renderCloseOpenCapture','renderSessionEvidence',
        'resumeSingleLegPending','renderTicker','renderMarket','renderOI','renderWatchlist',
        'slTraceObserveTrade','renderPosition','renderDebug','renderFooter','updateLockScanUi',
        'restoreOpenDetailsState','updateStickyLayout']) context[name]=()=>{};
    vm.createContext(context);vm.runInContext(fn('renderAll'),context);
    context.renderAll({});
    assert.equal(mlRenders,0);
    context.STATE.activeTab='ml';context.renderAll({});
    assert.equal(mlRenders,1);
});

test('unchanged display revisions neither reload history payloads nor rebuild the ML panel', () => {
    let payloadReads = 0, renders = 0;
    const timers = [];
    let revision = 1;
    const context = {
        STATE:{activeTab:'ml'}, JSON,Object,Date,
        document:{visibilityState:'visible'},
        safeParseNB:JSON.parse,
        NativeBridge:{
            getMLDisplayState:() => JSON.stringify({state:'FRESH',scope:'today',revision}),
            getMLDisplaySnapshot:() => {
                payloadReads++;
                return JSON.stringify({state:'FRESH',scope:'today',revision,data:[{id:1}]});
            }
        },
        setTimeout:fn => {timers.push(fn);return timers.length;},
        renderML:() => {renders++;}
    };
    vm.createContext(context);
    vm.runInContext(['readMLDisplaySnapshot','getMLDecisionsCached'].map(fn).join('\n'),context);
    context.getMLDecisionsCached();
    context.getMLDecisionsCached();
    assert.equal(payloadReads,1);
    timers.shift()();
    assert.equal(renders,0);
    revision=2;
    timers.shift()();
    assert.equal(renders,1);
});

test('evaluation-running views retain results obtained through the native snapshot contract', () => {
    let answer={state:'FRESH',scope:'today',revision:1,data:[{trade_id:326,actual_pnl:125.5}]};
    const context={
        STATE:{activeTab:'positions'},JSON,Object,Date,safeParseNB:JSON.parse,
        NativeBridge:{getMLDisplaySnapshot:()=>JSON.stringify(answer)},
        setTimeout:()=>{throw Error('hidden ML must not schedule UI polling');}
    };
    vm.createContext(context);
    vm.runInContext(['readMLDisplaySnapshot','getMLEvaluationOutcomesCached'].map(fn).join('\n'),context);
    const loaded=context.getMLEvaluationOutcomesCached();
    assert.equal(loaded,context.STATE.mlEvaluationOutcomes);
    assert.equal(context.STATE.mlEvaluationOutcomes[0].trade_id,326);
    answer={...answer,state:'STALE',revision:2,error:'offline'};
    context.getMLEvaluationOutcomesCached();
    // The actual renderML evaluation-running branch reads this retained state.
    assert.equal(context.STATE.mlEvaluationOutcomes[0].actual_pnl,125.5);
});
