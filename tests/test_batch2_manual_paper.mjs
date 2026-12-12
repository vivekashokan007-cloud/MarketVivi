import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {fn} from './b560_projection_harness.mjs';
const context=vm.createContext({Date,Number,Error});
vm.runInContext(fn('validateManualPaperInputs') + fn('manualPaperContractKey') + fn('buildManualPaperTrade') + fn('attachManualPaperContext'),context);
const input=()=>({type:'LONG_CE',expiry:'2026-12-29',lots:2,buyStrike:64000,buyPrice:100,buyKey:'NSE_FO|123',sellStrike:63500,sellPrice:150,sellKey:'NSE_FO|456',stop:80,target:140,reason:'Owner thesis'});
const lot=()=>({resolved:true,expiry:'2026-12-29',number_of_lots:2,contract_lot_size:30,quantity_units:60,lot_source:'dated rule'});
test('CALL and PUT record one long leg with bounded debit and exact quantity',()=>{
 for(const type of ['LONG_CE','LONG_PE']){
  const t=context.buildManualPaperTrade({...input(),type},lot());
  assert.equal(t.paper,true); assert.equal(t.sell_type,null);assert.equal(t.sell_strike,null);
  assert.equal(t.max_loss,6000);assert.equal(t.lot_size,60);assert.equal(t.lots,2);
  assert.equal(t.entry_snapshot.owner_exit_plan.reason,'Owner thesis');
  assert.equal(t.max_profit,type==='LONG_CE'?null:3834000);
 }
});
test('all hedged spreads preserve correct side, premium, width and planned exits',()=>{
 for(const type of ['BEAR_CALL','BULL_CALL','BULL_PUT','BEAR_PUT']){
  const credit=['BEAR_CALL','BULL_PUT'].includes(type),call=type.endsWith('CALL');
  const x={...input(),type,sellStrike:(call===credit)?63500:64000,buyStrike:(call===credit)?64000:63500,
   sellPrice:credit?150:50,stop:credit?80:30,target:credit?30:80};
  const t=context.buildManualPaperTrade(x,lot());assert.equal(t.entry_premium,50);
  assert.equal(t.max_loss,credit?27000:3000);assert.equal(t.max_profit,credit?3000:27000);
  assert.equal(t.buy_type,call?'CE':'PE');assert.equal(t.paper,true);
  assert.throws(()=>context.buildManualPaperTrade({...x,buyStrike:x.sellStrike,sellStrike:x.buyStrike},lot()), 'reversed strikes must be rejected');
 }
});
test('invalid or mismatched contract inputs cannot create a trade',()=>{
 for(const patch of [{type:'SELL_CE'},{buyPrice:Infinity},{buyPrice:-1},{buyStrike:0},{buyStrike:64000.5},{lots:0},{lots:1.5},
  {expiry:'2026-02-30'},{stop:120},{target:90},{reason:''},{buyKey:'wrong'},{type:'BEAR_CALL',buyStrike:63000}]){
  assert.throws(()=>context.buildManualPaperTrade({...input(),...patch},lot()));
 }
 for(const patch of [{resolved:false},{expiry:'2027-01-01'},{quantity_units:30},{contract_lot_size:null}])
  assert.throws(()=>context.buildManualPaperTrade(input(),{...lot(),...patch}));
});

test('cached contract keys are used only for the exact BNF expiry and strike',()=>{
 const chain={strikes:{64000:{CE:{instrument_key:'NSE_FO|123',contract_expiry:'2026-12-29',underlying_key:'NSE_INDEX|Nifty Bank'}}}};
 assert.equal(context.manualPaperContractKey(chain,'2026-12-29',64000,'CE'),'NSE_FO|123');
 assert.equal(context.manualPaperContractKey(chain,'2027-01-26',64000,'CE','NSE_FO|123'),'');
 assert.equal(context.manualPaperContractKey(chain,'2026-12-29',63500,'CE'),'');
 assert.equal(context.manualPaperContractKey(chain,'2026-12-29',64000,'PE'),'');
 assert.throws(()=>context.manualPaperContractKey(chain,'2026-12-29',64000,'CE','NSE_FO|wrong'));
 chain.strikes[64000].CE.underlying_key='NSE_INDEX|Nifty 50';
 assert.equal(context.manualPaperContractKey(chain,'2026-12-29',64000,'CE'),'');
 assert.equal(context.manualPaperContractKey({},'2026-12-29',64000,'CE','NSE_FO|owner'),'');
});

test('market context survives manual save without replacing fill and quantity authority',()=>{
 const t=context.buildManualPaperTrade(input(),lot());
 context.attachManualPaperContext(t,{poll:{bnfSpot:64001,vix:14,pcr:1.2},baseline:{bnfSpot:63000},
  breadth:{pct:55},morning:{diiCash:100},analysis:{gapInfo:{sigma:0.3}},
  minutesSinceOpen:50});
 assert.equal(t.entry_spot,64001);assert.equal(t.entry_vix,14);assert.equal(t.entry_pcr,1.2);
 assert.equal(t.entry_snapshot.bnf_breadth_pct,55);assert.equal(t.entry_dii_cash,100);
 assert.equal(t.entry_snapshot.quantity_units,60);assert.equal(t.entry_premium,100);
 assert.equal(t.entry_snapshot.owner_exit_plan.reason,'Owner thesis');
 assert.equal(t.entry_snapshot.exchange_freshness_verified,false);
 assert.equal(t.entry_snapshot.market_context_basis,'CACHED_DISPLAY_CONTEXT_NOT_EXECUTION_QUOTES');
});
