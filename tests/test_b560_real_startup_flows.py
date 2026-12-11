import asyncio,json,threading,functools,http.server
from pathlib import Path
from playwright.async_api import async_playwright
R=Path(__file__).resolve().parents[2]; data=json.loads((R/'validation_b560/preview_data.json').read_text())
class Quiet(http.server.SimpleHTTPRequestHandler):
 def log_message(self,*args): pass
srv=http.server.ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Quiet,directory=str(R/'b559-pwa')));threading.Thread(target=srv.serve_forever,daemon=True).start()
async def main():
 async with async_playwright() as pw:
  browser=await pw.chromium.launch(executable_path=str(R/'preview-browser/chrome-headless-shell-linux64/chrome-headless-shell'),args=['--no-sandbox'])
  page=await browser.new_page(viewport={'width':390,'height':844}); errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
  await page.route('https://**/*',lambda r:r.abort())
  init='''window.testCalls=[]; window.testCard=DATA; window.confirm=()=>true; window.alert=(v)=>window.testCalls.push(['alert',v]);
 const log=[{ts:1796990000000,level:'I',tag:'TEST_STARTUP',msg:'export flow marker'}];
 const bridge={getGlobalDirection:()=> '{}',getBnfPaperCard:()=>JSON.stringify(testCard),getLatestPoll:()=>JSON.stringify({bnfSpot:63625,vix:14.8}),getBaseline:()=>JSON.stringify({bnfSpot:63625,vix:14.8}),getBnfChain:()=>JSON.stringify({expiry:'2026-12-29'}),getPollHistory:()=> '[]',getOpenTrades:()=> '[]',getClosedTrades:()=> '[]',getServiceStatus:()=>'{"running":false,"polls":0}',getBnfPaperSettings:()=> '{}',getBnfProjectionStatus:()=> 'null',getBrainResult:()=> '{}',getBnfBreadth:()=> '{}',getExecutionInfraStatus:()=> '{}',getOrderProxyUrl:()=>'',getLogCaptureMode:()=> 'LOGCAT',getLogBuffer:()=>JSON.stringify(log),cloudReadWeb:()=> 'null',cloudStatus:()=>'{"state":"VERIFIED_CHECKPOINT","revision":1}',cloudSaveWeb:()=>true,cloudRequestSync:()=>true,
 saveExportFile:(name,mime,body)=>{testCalls.push(['save',name,mime,atob(body)]);return JSON.stringify({ok:true,location:'test destination'});},
 exportSessionEvidence:(date,version)=>{testCalls.push(['evidence',date,version]);return JSON.stringify({ok:true,status:'OK',session_date_used:date,fileName:'test.zip',bytes:123,sha256:'abc'});},
 requestBnfPaperClose:(id)=>{testCalls.push(['close',id]);testCard.positions[0].status='EXIT_PENDING';return JSON.stringify({request:{status:'PENDING'}});},
 setBnfPaperSettlementValue:(expiry,value,ref)=>{testCalls.push(['settlement',expiry,value,ref]);return JSON.stringify({queued:true,status:'PENDING'});}};
 window.NativeBridge=bridge;window.AndroidBridge=bridge;'''.replace('DATA',json.dumps(data['held']))
  await page.add_init_script(init)
  await page.goto(f'http://127.0.0.1:{srv.server_port}/index.html',wait_until='load');await page.wait_for_timeout(2000)
  result={'startup_errors':errors.copy(),'startup_log_present':await page.locator('#tab-logs .lv-header').count(),'startup_tab_handlers':await page.evaluate("typeof document.querySelector('.tab-btn').onclick")}
  await page.evaluate("switchTab('logs')");await page.locator('#lvExportCsv').click();await page.wait_for_timeout(300)
  await page.locator('#lvExportTxt').click();await page.wait_for_timeout(300)
  await page.locator('#lvEvidence').click(); await page.locator('.se-export').click();await page.wait_for_timeout(300)
  result['exports']=await page.evaluate('testCalls')
  await page.evaluate("switchTab('positions');renderPosition()")
  result['before_close']=await page.locator('#bnf-managed-positions').inner_text()
  await page.locator('#bnf-managed-positions button').first.click();await page.wait_for_timeout(300)
  result['after_close']=await page.locator('#bnf-managed-positions').inner_text()
  await page.evaluate("testCard.positions[0].status='CLOSED';testCard.positions[0].close_confirmation='PENDING'");await page.wait_for_timeout(1700)
  result['pending_close']=await page.locator('#bnf-managed-positions').inner_text()
  await page.evaluate("testCard.positions[0].close_confirmation='CONFIRMED'");await page.wait_for_timeout(1700)
  result['confirmed_close']=await page.locator('#bnf-managed-positions').inner_text()
  await page.evaluate("testCard.state='SETTLEMENT'; testCard.positions[0].status='SETTLEMENT_PENDING';testCard.positions[0].expiry='2026-12-29'; renderBnfPaperCard();renderPosition()")
  await page.locator('#bnf-managed-positions [data-settle-value]').fill('64123.45');await page.locator('#bnf-managed-positions [data-settle-reference]').fill('NSE test reference');await page.locator('#bnf-managed-positions .bnfp-settlement-form button').click();await page.wait_for_timeout(300)
  result['calls']=await page.evaluate('testCalls');result['page_errors']=errors
  restored=await browser.new_page(viewport={'width':390,'height':844});restore_errors=[];restored.on('pageerror',lambda e:restore_errors.append(str(e)))
  await restored.route('https://**/*',lambda r:r.abort())
  await restored.add_init_script(init + "\nlocalStorage.setItem('mr_ui_state_v1', JSON.stringify({v:1,tab:'logs',scroll:{},ts:Date.now(),date:new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Kolkata'})}));")
  await restored.goto(f'http://127.0.0.1:{srv.server_port}/index.html',wait_until='load');await restored.wait_for_timeout(1500)
  result['restored']=await restored.evaluate("({tab:STATE.activeTab,mounted:LogViewer.state.mounted,header:!!document.querySelector('#tab-logs .lv-header')})")
  await restored.locator('#lvExportCsv').click();await restored.wait_for_timeout(250)
  result['restored_calls']=await restored.evaluate('testCalls');result['restored_errors']=restore_errors
  checks={'boot_handlers':result['startup_tab_handlers']=='function','log_mount':result['startup_log_present']==1,'csv':any(x[0]=='save' and x[2]=='text/csv' and 'export flow marker' in x[3] for x in result['calls']),'txt':any(x[0]=='save' and x[2]=='text/plain' and 'export flow marker' in x[3] for x in result['calls']),'session_export':any(x[0]=='evidence' for x in result['calls']),'close_invoked':any(x[0]=='close' for x in result['calls']),'exit_pending':'EXIT_PENDING' in result['after_close'],'close_pending':'Close awaiting confirmation' in result['pending_close'],'close_history':'Closed managed positions' in result['confirmed_close'],'settlement':any(x[:4]==['settlement','2026-12-29',64123.45,'NSE test reference'] for x in result['calls']),'no_page_errors':not errors,'restored_log_mount':result['restored']['tab']=='logs' and result['restored']['mounted'] and result['restored']['header'],'restored_export':any(x[0]=='save' for x in result['restored_calls']),'restored_no_errors':not restore_errors}
  result['checks']=checks;(R/'validation_b560/real_startup_flows.json').write_text(json.dumps(result,indent=2)); print(json.dumps({'checks':checks,'errors':errors,'calls':[x[:3] for x in result['calls']]}));await browser.close()
  if not all(checks.values()): raise SystemExit(1)
asyncio.run(main())
