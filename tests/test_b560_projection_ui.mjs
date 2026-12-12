import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {projection,fn,source,recordedStatus} from './b560_projection_harness.mjs';

test('one current BNF state drives refused entry, summary and footer; stale request cannot refuse a newer decision',()=>{
 const card={decision_id:'new',state:'ENTER',admission:{status:'NOT_REQUESTED'},last_request:{decision_id:'old',status:'REFUSED'}};
 const {context,elements}=projection({card});
 assert.equal(context.bnfPaperDisplayState(card),'ENTER');
 card.last_request={decision_id:'new',status:'REFUSED',reason:'LCB_NOT_POSITIVE'};
 assert.equal(context.bnfPaperDisplayState(card),'ENTRY_REFUSED');
 context.renderFooter();assert.match(elements['footer-status'].textContent,/ENTRY_REFUSED/);
 assert.match(context.bnfDecisionSummary(card),/Fresh entry checks refused/);
 card.state='HOLD';assert.equal(context.bnfPaperDisplayState(card),'HOLD');
});
test('entry timing and pending request never offer a second actionable admission',()=>{
 const {context}=projection();
 assert.equal(context.bnfPaperDisplayState({state:'ENTER',admit_valid_until_ms:1}),'ENTRY_EXPIRED');
 assert.equal(context.bnfPaperDisplayState({decision_id:'a',state:'ENTER',last_request:{decision_id:'a',status:'PENDING'}}),'ENTRY_PENDING');
 assert.match(fn('bnfPaperEnterBody'),/bnfPaperDisplayState\(c\) === 'ENTER'/);
});
test('missing prices are missing, never zero; fresh refusal displays the recorded calculated LCB',()=>{
 const {context}=projection();
 assert.equal(context.bnfPaperRupees(null),'—');assert.equal(context.bnfNumber(null),'—');
 const html=context.bnfRefusalHtml({decision_id:'a',state:'ENTRY_REFUSED',last_request:{decision_id:'a',status:'REFUSED',detail:{legs:[{instrument_key:'key',side:'LONG',decision_entry_px:100,fresh_entry_px:103}],extra_entry_cost_rupees:90,recalculated_lcb_rupees:-12.3}},projection:{managed_policy:{lcb_rupees:20}}});
 assert.match(html,/recalculated LCB ₹-12/);assert.doesNotMatch(html,/onclick=/);
});
test('managed position supports close pending and confirmed states without invented live P&L',()=>{
 const {context}=projection();
 const html=context.bnfPositionCards({positions:[{plan_id:'bnfd1_a',status:'OPEN',structure:'LONG_CE',expiry:'2026-12-29',units:30,legs:[{side:'LONG',strike:63500,option_type:'CE',entry_px:1193.55,instrument_key:'NSE_FO|59945'}],server_admission:'CONFIRMED',reserved_capital_rupees:35846}]});
 assert.match(html,/63500 CE/);assert.match(html,/Check fresh quotes &amp; close now|Check fresh quotes & close now/);assert.match(html,/Last monitored net —/);assert.match(html,/CONFIRMED/);
});
test('sandbox and relay configuration remain reachable with saved URL and unchanged handlers',()=>{
 const {html}=projection({proxy:'https://hostinger.example.test',infra:{sandboxEnabled:true,sandboxTokenReady:true,proxyConfigured:true}});
 assert.match(html,/Connections & sandbox/);assert.match(html,/hostinger.example.test/);assert.match(html,/setExecutionSandboxFromUI\(true\)/);assert.match(html,/saveOrderProxyUrlFromUI\(\)/);assert.match(html,/Real execution disabled/);
});
test('recent checkpoint does not conceal newer pending writes or an error',()=>{
 const {context}=projection();
 const h=context.bnfCloudStatusText({state:'LOCAL_CHANGES_PENDING_UPLOAD',revision:442,verified_at:'11:47 IST',last_error:'offline',
   checkpoint_live_bytes:2*1048576,checkpoint_archive_bytes:5*1048576});
 assert.match(h,/rev 442/);assert.match(h,/newer data may remain/);assert.match(h,/offline/);
 assert.match(h,/Live backup: 2\.0 MiB/);assert.match(h,/Retained archive: 5\.0 MiB/);
 assert.doesNotMatch(context.bnfCloudStatusText({revision:442}),/NaN|Live backup|Retained archive/);
});
test('breadth comes from coverage data and displays fractional weights as percent',()=>{
 const {context}=projection();const h=context.bnfBreadthLabel({considered:13,universeCount:14,coverageWeight:.948,weights_as_of:'2026-11-30'});
 assert.match(h,/13\/14/);assert.match(h,/94.8%/);assert.match(h,/2026-11-30/);
});
test('main screens contain one BNF authority and no actionable legacy cards',()=>{
 const market=fn('renderMarket');assert.match(market,/renderIntradayChart/);assert.match(market,/b507RenderOvernightCard/);
 for(const bad of ['renderBrainInsights','renderIndexAuthorityPanels','Force 3','Range Budget','Confidence: HIGH']) assert.ok(!market.includes(bad));
 const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
 assert.ok(!html.includes('id="watchlist"'));assert.ok(html.includes('id="morning-section"'));assert.ok(html.includes('id="evening-section"'));
 const logs=readFileSync(new URL('../log-viewer.js',import.meta.url),'utf8');
 assert.ok(logs.indexOf('Export Logs CSV')<logs.indexOf('id="lvFilter"'));assert.match(logs,/Share Logs/);assert.match(logs,/id="lvEvidence"/);
});

test('missing OI is unavailable and snapshot time is not the current UI clock',()=>{
 const {context,elements}=projection();elements['oi-content']={innerHTML:''};
 context.renderSnapshot=s=>s;context.latestPollData=s=>s.latestPoll;
 importFn(context);
 context.renderOI({latestPoll:{t:'09:35',date:'2026-12-11'},bnfChain:{expiry:'2026-12-29'},baseline:{}});
 let h=elements['oi-content'].innerHTML;assert.match(h,/OI split unavailable/);assert.match(h,/09:35/);assert.ok(!h.includes('12:15 pm'));assert.ok(!h.includes('CE 50%'));
 context.renderOI({latestPoll:{t:'09:35'},bnfChain:{nearAtmPCR:.95,pcr:.94,totalCallOI:51,totalPutOI:49},baseline:{}});
 h=elements['oi-content'].innerHTML;assert.match(h,/PCR \(near ATM\)/);assert.match(h,/Full chain 0.94/);assert.ok(!h.includes('Neut'));assert.match(h,/CE 51% \/ PE 49%/);
});

function importFn(context) { vm.runInContext(fn('renderOI'), context); }

test('unavailable or restoring managed positions are not reported as an empty account',()=>{
 const {context}=projection();
 assert.match(context.bnfPositionCards(null),/not available/);
 assert.match(context.bnfPositionCards({positions:[],evaluation:{status:'SKIPPED_PENDING_RESTORE'}}),/not confirmed/);
 assert.match(context.bnfPositionCards({positions:[]}),/No managed BNF Paper positions/);
});
test('sandbox status failures preserve the relay value and do not claim OFF',()=>{
 const {html}=projection({infra:{error:'status unavailable'},proxy:'https://saved-relay.example.test'});
 assert.match(html,/Sandbox: Not reported/);assert.match(html,/saved-relay.example.test/);assert.match(html,/Relay: Status unavailable/);
});
