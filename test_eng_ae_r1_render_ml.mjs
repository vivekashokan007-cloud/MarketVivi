// b560: current projection screen replaces the retired teacher dashboard assertions.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projection,recordedStatus} from './tests/b560_projection_harness.mjs';

test('new renderer uses verified bundle identity and discloses reuse',()=>{
 const card={decision_id:'d',state:'WAIT',inputs:{forecast_artifacts:{status:'OK',bundles:[{session_date:'2026-12-10',payload_sha256:'abcdef0123456789',training_cutoff_ms:1796905800000}]}},forecast_clock_authorization:'RESEARCH_CLOCK'};
 const {html}=projection({card,status:recordedStatus()});
 assert.match(html,/2026-12-10 · reused bundle/);assert.match(html,/abcdef012345/);assert.match(html,/RESEARCH_CLOCK/);
});
test('partial coverage cannot imply every candidate or horizon was evaluated',()=>{
 const status=recordedStatus();status.latest_counts={candidates:0,poll_progress:{}};status.evidence_status='RECORDED';
 const {html}=projection({status});assert.match(html,/Candidates: 0/);assert.match(html,/Per-horizon counts unavailable/);assert.ok(!html.includes('12/12'));
});
