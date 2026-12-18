import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const body = code.slice(code.indexOf('function syncUpstoxTokenToNative('),code.indexOf('\nfunction requireFilledInputs',code.indexOf('function syncUpstoxTokenToNative(')));
function setup(stored, next, set) {
    const state = new Map(stored ? [['mr2_upstox_token',stored]] : []);
    const calls = [];
    const context = vm.createContext({ NativeBridge: { setApiToken(t) { calls.push(t); return set(t); } },
        localStorage: { getItem(k) {return state.get(k);}, setItem(k,v) {state.set(k,v);}, removeItem(k) {state.delete(k);} },
        window: { prompt() { return next; } } });
    vm.runInContext(body,context);
    return {state,calls,run(prompt) {return context.syncUpstoxTokenToNative({promptIfMissing:prompt});}};
}
test('previously rejected token is not retained and can be replaced on Lock and Scan',()=>{
    const x=setup('old','new',t=>t==='new');
    assert.equal(x.run(true),true);
    assert.deepEqual(x.calls,['old','new']);
    assert.equal(x.state.get('mr2_upstox_token'),'new');
});
test('boot does not prompt silently or retain rejected local storage',()=>{
    const x=setup('old','new',()=>false);
    assert.equal(x.run(false),false);
    assert.deepEqual(x.calls,['old']);
    assert.equal(x.state.has('mr2_upstox_token'),false);
});
test('older paired native bridge with void return remains compatible',()=>{
    const x=setup('already-set',null,()=>undefined);
    assert.equal(x.run(false),true);
    assert.equal(x.state.get('mr2_upstox_token'),'already-set');
});
