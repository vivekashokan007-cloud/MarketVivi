// b560: current projection screen replaces the retired teacher dashboard assertions.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projection,recordedStatus} from './tests/b560_projection_harness.mjs';

test('missing closing quotes never create an outcome or a training-readiness claim',()=>{
 const status=recordedStatus();status.outcomes={status:'READ',resolved:0,unresolved:1};
 const {html}=projection({status});assert.match(html,/unresolved \/ provisional 1/);assert.match(html,/implementation pending/);
 assert.ok(!html.includes('Labels saved: YES'));assert.ok(!html.includes('READY FOR RETRAIN'));
});
