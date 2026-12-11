// b560: current projection screen replaces the retired teacher dashboard assertions.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projection,recordedStatus} from './b560_projection_harness.mjs';

test('failed current evidence writes remain visible without claiming evaluation success',()=>{
 const status=recordedStatus();status.evidence_status='FAILED_OSError';status.journal_status='UNREADABLE';
 const {html}=projection({status});assert.match(html,/FAILED_OSError/);assert.match(html,/UNREADABLE/);assert.match(html,/Calibration: not established/);
});
test('old research cache never establishes current training or calibration',()=>{
 const {html}=projection({legacy:{mlTeacherResearchReport:{status:'PASS'},mlVerifiedChosenLabelCount:1000}});
 assert.match(html,/implementation pending/);assert.match(html,/not run by this screen/);assert.ok(!html.includes('1000'));
});
