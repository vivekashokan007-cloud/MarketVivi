import {readFileSync} from 'node:fs';
import vm from 'node:vm';
export const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
export function fn(name) {
 const start=source.indexOf('function '+name+'(');
 if(start<0) throw Error('Missing '+name);
 const line=source.slice(start,source.indexOf('\n',start));
 return line.endsWith('}') ? line : source.slice(start,source.indexOf('\n}\n',start)+3);
}
export function projection({status=null,card=null,legacy={},proxy='https://relay.example.test',infra={}}={}) {
 const elements={'ml-content':{innerHTML:''},'footer-status':{textContent:''}};
 const context={JSON,Object,Number,String,Array,Math,Date,console,
  API:{todayIST:()=> '2026-12-11',istNow:()=> '12:15 pm'},
  STATE:{pollCount:37,activeTab:'ml',...legacy},
  escapeHtml:v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
  document:{getElementById:id=>elements[id]||null},
  readNativeJson:(name,fallback)=>name==='getBnfProjectionStatus'?status:name==='getExecutionInfraStatus'?infra:fallback,
  readNativeValue:(name,fallback)=>name==='getOrderProxyUrl'?proxy:fallback,
  bnfPaperCardView:()=>card,
  renderSnapshot:()=>({serviceStatus:{running:true,polls:37}})};
 vm.createContext(context);
 vm.runInContext(['bnfReasonText','bnfNumber','bnfIst','bnfPaperPx','bnfPaperRupees','bnfPaperDisplayState','bnfDecisionSummary','bnfConnectionsHtml','bnfEvaluationHtml','bnfPositionActive','bnfPositionCards','bnfSettlementForm','bnfRefusalHtml','bnfBreadthLabel','bnfCloudStatusText','bnfCountSummary','renderML','bnfDecisionFreshness','renderFooter'].map(fn).join('\n'),context);
 context.renderML();
 return {context,html:elements['ml-content'].innerHTML,elements};
}
export const recordedStatus=()=>({session:'2026-12-11',as_of_ms:1796971500000,evidence_status:'RECORDED',journal_status:'READ',retained_poll_count:37,
 states:{WAIT:36,ENTER:1},request_states:{REFUSED:1},request_reasons:{LCB_NOT_POSITIVE:1},retained_admission_requests:1,
 poll_duration_ms:{min:34000,max:39000},native_pricing:{status:'READY'},latest_counts:{candidates:1536,poll_progress:{native_pricing:{status:'READY'}}},
 outcomes:{status:'READ',resolved:0,unresolved:1},recent_decisions:[]});
