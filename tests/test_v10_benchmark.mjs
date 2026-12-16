import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {fn} from './b560_projection_harness.mjs';
test('V10 benchmark is read-only and refuses expired projections',()=>{
 const context={Date,escapeHtml:s=>String(s).replaceAll('<','&lt;'),bnfPaperPx:x=>String(x),bnfIst:x=>String(x)};
 vm.createContext(context);vm.runInContext(fn('bnfV10BenchmarkHtml'),context);
 const p={model:'v10_five_minute_control',scope:'RESEARCH_PROJECTION',target_ms:Date.now()+60000,sealed_ms:Date.now()-1000,expiry:'2026-12-29',pairs:[[63000,'NSE_FO|1','NSE_FO|2']],premium_quantiles:[[99,105,111,20,25,30]]};
 const input={forecast_artifacts:{bundles:[{research_forecast:p}]}};
 const html=context.bnfV10BenchmarkHtml(input);
 assert.match(html,/V10-based premium forecast/);assert.match(html,/105 \(99–111\)/);assert.match(html,/not a rolling live forecast or a trade recommendation/);assert.doesNotMatch(html,/onclick|<button/);
 p.target_ms=Date.now()-1;assert.equal(context.bnfV10BenchmarkHtml(input),'');
});
