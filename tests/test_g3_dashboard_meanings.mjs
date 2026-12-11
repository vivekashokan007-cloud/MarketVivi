// b560: current projection screen replaces the retired teacher dashboard assertions.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projection,recordedStatus} from './b560_projection_harness.mjs';

test('current model state never presents the competing teacher or policy menu as authoritative',()=>{
 const {html}=projection({status:recordedStatus()});
 for(const retired of ['Class A','Stage 2A','4-Lane','IRON_CONDOR','15:15','Live Brain Output','Existing model READY']) assert.ok(!html.includes(retired),retired);
 assert.match(html,/Actual Paper outcomes/);assert.match(html,/Forecast accuracy/);
});
test('current counts are journal records, not legacy generated-menu counts',()=>{
 const {html}=projection({status:recordedStatus(),legacy:{brainPollCount:999,mlVerifiedChosenLabelCount:999}});
 assert.match(html,/Retained poll records: 37/);assert.ok(!html.includes('999'));
});
test('missing current evidence is unavailable rather than a zero win rate',()=>{
 const {html}=projection();assert.match(html,/Counts are unavailable/);assert.match(html,/No current-session outcome snapshot/);
 assert.ok(!html.includes('0.0%'));
});
