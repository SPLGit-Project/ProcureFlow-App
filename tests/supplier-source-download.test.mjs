import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
const report='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const supplier='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const bytes=new TextEncoder().encode('Synthetic workbook bytes');
const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)), b=>b.toString(16).padStart(2,'0')).join('');
async function exercise({token='session',visible=true,changed=false,revoked=false}={}) {
 let handle, downloads=0;
 const fakeAuth={auth:{getUser:async t=>({data:{user:t==='session'?{id:'fixture'}:null},error:null})},
  from(){let q={select(){return q},eq(){return q},maybeSingle:async()=>({data:visible?{id:report,supplier_id:supplier,attachment_name:'Fixture.xlsx'}:null,error:null})};return q}};
 const server={from(name){let q={select(){return q},eq(){return q},is(){return q},maybeSingle:async()=>({data:name==='supplier_source_reports'?(revoked?null:{content_sha256:digest,byte_size:bytes.length}):{storage_path:'fixture'},error:null})};return q},
 storage:{from(){return {download:async()=>{downloads++;return {data:new Blob([changed?'different workbook':bytes]),error:null}}}}}};
 let i=0;globalThis.mockSourceClient=()=>i++===0?fakeAuth:server;
 const deno=globalThis.Deno;globalThis.Deno={serve:fn=>{handle=fn},env:{get:()=> 'fixture'}};
 const hook=registerHooks({resolve(specifier,context,next){return specifier.startsWith('jsr:@supabase/')?{url:'data:text/javascript,export const createClient = (...args) => globalThis.mockSourceClient(...args)',shortCircuit:true}:next(specifier,context)}});
 try {
  await import('../supabase/functions/download-supplier-source-report/index.ts?'+crypto.randomUUID());
  const response=await handle(new Request('https://fixture.invalid',{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify({report_id:report})}));
  return {response,downloads};
 } finally {hook.deregister();globalThis.Deno=deno;delete globalThis.mockSourceClient;}
}
test('approved reviewed report returns its exact verified bytes',async()=>{
 const {response,downloads}=await exercise();assert.equal(response.status,200);assert.equal(downloads,1);
 assert.deepEqual(new Uint8Array(await response.arrayBuffer()),bytes);
});
test('unauthenticated and unauthorized calls never access storage',async()=>{
 for(const options of [{token:'invalid'},{visible:false},{revoked:true}]) {
  const {response,downloads}=await exercise(options);assert.ok([401,404].includes(response.status));assert.equal(downloads,0);
 }
});
test('altered workbook bytes fail closed',async()=>{
 const {response,downloads}=await exercise({changed:true});assert.equal(response.status,404);assert.equal(downloads,1);
});
