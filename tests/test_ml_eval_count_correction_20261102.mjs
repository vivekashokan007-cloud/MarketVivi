// b560: current projection screen replaces the retired teacher dashboard assertions.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projection,recordedStatus} from './b560_projection_harness.mjs';

for (const mode of ['RESEARCH_ONLY','LABELS_SAVED','FAILED','PENDING']) {
 test(`legacy ${mode} counts cannot leak into current-session model outcomes`,()=>{
  const status=recordedStatus();status.session='2026-12-10';status.outcomes.resolved=987;
  const {html}=projection({status,legacy:{mlEvaluationPhase:mode,mlVerifiedChosenLabelCount:987}});
  assert.match(html,/belongs to another session/);assert.ok(!html.includes('987'));assert.match(html,/Counts are unavailable/);
 });
}
test('confirmed closes and provisional/open rows retain separate counts',()=>{
 const status=recordedStatus();status.outcomes={status:'READ',resolved:2,unresolved:3};
 const {html}=projection({status});assert.match(html,/resolved closes 2/);assert.match(html,/unresolved \/ provisional 3/);
});
