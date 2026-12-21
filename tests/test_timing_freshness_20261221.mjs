import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const src=readFileSync(new URL('../app.js',import.meta.url),'utf8');
function fn(n){const start=src.indexOf(`function ${n}(`);assert.ok(start>=0,n);return src.slice(start,src.indexOf('\n}',start)+2);}
const now=Date.parse('2026-12-21T04:09:00Z');
const stamp=ms=>new Date(ms).toISOString();
const freshness=vm.runInNewContext(fn('bnfDecisionFreshness')+'\nbnfDecisionFreshness',{bnfIst:stamp});
for(const minutes of [0,3,6,10])test(`decision age ${minutes}m always shows its actual time`,()=>{
 const r=freshness(now-minutes*60000,now);
 assert.ok(r.includes(stamp(now-minutes*60000)));
 assert.ok(r.includes(minutes===0?'<1m':minutes+'m'));
});
test('unknown and future timestamps never appear fresh',()=>{
 for(const value of [null,undefined,NaN,0])assert.match(freshness(value,now),/unavailable/);
 assert.match(freshness(now+1,now),/unverified/);
});
test('real footer distinguishes clock from projection and shows next slot only for current status',()=>{
 const el={};const card={as_of_ms:now-3*60000};const svc={running:true,monitorHealthy:true,polls:5,
 projectionDispatch:{reason:'FORECAST_TERMINAL',next_slot_ms:now+60000,checked_at_ms:now-1000}};
 const render=vm.runInNewContext(fn('renderFooter')+'\nrenderFooter',{
 document:{getElementById:()=>el},API:{istNow:()=> '09:39'},renderSnapshot:()=>({serviceStatus:svc}),
 STATE:{pollCount:5},bnfPaperCardView:()=>card,bnfPaperDisplayState:()=> 'WAIT',bnfDecisionFreshness:freshness,
 bnfIst:stamp,Date:{now:()=>now},Math,Number});
 render();assert.match(el.textContent,/Now 09:39/);assert.match(el.textContent,/3m old/);assert.match(el.textContent,/next slot/);
 assert.match(el.textContent,/current for slot/);
 card.as_of_ms=now-8*60000;render();assert.doesNotMatch(el.textContent,/current for slot|next slot/);
 card.as_of_ms=now-3*60000;
 svc.projectionDispatch.checked_at_ms=now-7*60000;render();assert.doesNotMatch(el.textContent,/next slot/);
});
test('price timestamp uses the source poll and historical requests are explicitly labelled',()=>{
 assert.match(src,/BNF \$\{l\.bnfSpot\.toFixed\(0\)\} · poll/);
 assert.match(src,/Entry request history/);assert.doesNotMatch(src,/Binding reason:<\/b>/);
 assert.match(src,/candidate–horizon rows/);assert.match(src,/Rows may have several refusals/);
});
test('ticker replaces an old price when the next poll has no valid BNF quote',()=>{
 const elements=Object.fromEntries(['live-ticker','tk-bnf'].map(id=>[id,{style:{}}]));
 let poll={bnfSpot:63324,date:'2026-12-21',t:'09:35'};
 const render=vm.runInNewContext(fn('renderTicker')+'\nrenderTicker',{
  document:{getElementById:id=>elements[id]},renderSnapshot:()=>({openTrades:[]}),
  latestPollData:()=>poll,updateStickyLayout:()=>{},bnfPaperCardView:()=>null,
  readNativeJson:(_,fallback)=>fallback,Number,STATE:{},Math});
 render();assert.match(elements['tk-bnf'].textContent,/BNF 63324 · poll 2026-12-21 09:35/);
 for(const price of [undefined,null,0,NaN,Infinity]) {
  poll={bnfSpot:price,t:'09:40'};render();assert.equal(elements['tk-bnf'].textContent,'BNF price unavailable');
 }
 poll={bnfSpot:63400};render();assert.match(elements['tk-bnf'].textContent,/date unavailable time unavailable/);
});
