import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const js = readFileSync(new URL('../app.js', import.meta.url),'utf8');
const match = js.match(/function bnfMatchingEvaluationCounts\(card, status\) \{[\s\S]*?\n\}/);
assert.ok(match);
const matching = runInNewContext(match[0]+'\nbnfMatchingEvaluationCounts');
test('evaluation coverage belongs to exact card identity and cutoff',()=>{
    const card={decision_id:'a',decision_hash:'hash',as_of_ms:123};
    const counts={candidates:5};
    const same={...card,latest_counts:counts};
    assert.equal(matching(card,same),counts);
    assert.equal(matching(card,{...same,decision_id:'b'}),null);
    assert.equal(matching(card,{...same,decision_hash:'different'}),null);
    assert.equal(matching(card,{...same,as_of_ms:124}),null);
    assert.equal(matching(card,{latest_counts:counts}),null);
    assert.equal(matching({...card,as_of_ms:undefined},{...same,as_of_ms:undefined}),null);
    assert.equal(matching({...card,as_of_ms:0},{...same,as_of_ms:0}),null);
});
test('green monitoring indicator requires native confirmed health',()=>{
    assert.match(js,/serviceStatus\.running === true && serviceStatus\.monitorHealthy === true/);
    assert.doesNotMatch(js,/!!serviceStatus\.running \|\| !!STATE\.isWatching/);
});
test('unknown calendar observations are never a green verified session',()=>{
    const match=js.match(/function updateWatchStatusHint\(serviceStatus = null\) \{[\s\S]*?\n\}/);
    assert.ok(match);
    const watch={textContent:''};
    const display=runInNewContext(match[0]+'\nupdateWatchStatusHint',{
        document:{getElementById:()=>watch},renderSnapshot:()=>({}),hasLockedMorningForToday:()=>true,STATE:{pollCount:0}
    });
    display({marketReason:'CALENDAR_UNVERIFIED',running:true,monitorHealthy:true,tokenReady:true,polls:2});
    assert.match(watch.textContent,/calendar unverified/i);
    assert.doesNotMatch(watch.textContent,/🟢|Session complete/);
});
