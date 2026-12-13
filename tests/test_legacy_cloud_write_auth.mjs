import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
const block=source.slice(source.indexOf('const AUTH_ACCESS ='),source.indexOf('// Storage-only Supabase adapter.'));
function setup({native=null,session={access_token:'old',user:{id:'owner'}},next={access_token:'new',user:{id:'owner'}},codes=[201]}={}) {
 const sent=[],nativeSent=[];let options,refreshes=0;
 const client={auth:{getSession:async()=>({data:{session}}),refreshSession:async()=>{refreshes++;return {data:{session:next}};}}};
 const context={URL,Request,Response,Headers,setTimeout,clearTimeout,atob,localStorage:{getItem:()=>null},nativeBridge:()=>native?{legacyCloudWriteAsync:(id,raw)=>{nativeSent.push(JSON.parse(raw));Promise.resolve().then(()=>context.window.onLegacyCloudWriteResult(id,JSON.stringify({status:201,body:'{"id":7}'})));return true;}}:null,
  window:{supabase:{createClient:(_url,_key,o)=>{options=o;return client;}}},fetch:async request=>{sent.push(request);return new Response('{}',{status:codes[Math.min(sent.length-1,codes.length-1)]});}};
 vm.runInNewContext(block+'\nglobalThis.auth=AUTH_ACCESS;',context);
 context.auth.createClient('https://project.supabase.co','public-key');
 return {send:(path='trades_v2',method='POST',host='https://project.supabase.co')=>options.global.fetch(host+'/rest/v1/'+path,{method,headers:{apikey:'public-key',Authorization:'Bearer public-key',Prefer:'return=representation',Accept:'application/vnd.pgrst.object+json'},...(method==='GET'?{}:{body:'{"fixture":true}'})}),sent,nativeSent,refreshes:()=>refreshes};
}
test('native writes keep credentials in Android and preserve request/body/response',async()=>{
 const t=setup({native:true});const response=await t.send('trades_v2?select=id');
 assert.deepEqual(await response.json(),{id:7});assert.equal(t.sent.length,0);
 assert.equal(t.nativeSent[0].path,'trades_v2?select=id');assert.equal(t.nativeSent[0].body,'{"fixture":true}');
 assert.equal(t.nativeSent[0].prefer,'return=representation');assert.equal(t.nativeSent[0].accept,'application/vnd.pgrst.object+json');assert.equal('Authorization' in t.nativeSent[0],false);
});
test('standalone writes refresh once on 401 and retain the app account',async()=>{
 const t=setup({codes:[401,201]});assert.equal((await t.send()).status,201);assert.equal(t.refreshes(),1);
 assert.deepEqual(t.sent.map(r=>r.headers.get('Authorization')),['Bearer old','Bearer new']);
 assert.equal(await t.sent[0].clone().text(),await t.sent[1].clone().text());
});
test('missing session never sends an anonymous write',async()=>{
 const t=setup({session:null});await assert.rejects(t.send(),/APP_SIGN_IN_REQUIRED/);assert.equal(t.sent.length,0);
});
test('owner change during refresh prevents resubmission',async()=>{
 const t=setup({codes:[401],next:{access_token:'other',user:{id:'different'}}});await assert.rejects(t.send(),/CLOUD_SESSION_REFRESH_REQUIRED/);assert.equal(t.sent.length,1);
});
test('public reads and other origins do not receive the app token',async()=>{
 const t=setup({session:null});await t.send('app_config','GET');await t.send('trades_v2','POST','https://other.example');
 assert.deepEqual(t.sent.map(r=>r.headers.get('Authorization')),['Bearer public-key','Bearer public-key']);
});

test('encoded privileged JWTs are refused as browser write credentials',async()=>{
 const elevated='header.'+Buffer.from(JSON.stringify({role:'service_role'})).toString('base64url')+'.signature';
 const t=setup({session:{access_token:elevated,user:{id:'owner'}}});
 await assert.rejects(t.send(),/APP_SIGN_IN_REQUIRED/);assert.equal(t.sent.length,0);
});
