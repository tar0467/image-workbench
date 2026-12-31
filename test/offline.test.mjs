import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import queue from '../lib/queue.js';
import store from '../lib/store.js';
import providers from '../lib/providers.js';
import {computeSize} from '../public/js/state.js';
import events from '../lib/events.js';

const model={id:'gpt-image-2.6-sunburst',sizeMode:'openai'};
const provider={id:'p',type:'openai',name:'offline',models:[model],baseUrl:'https://relay.example.com/v1',pricePerImage:0.03};
const job={providerId:'p',model:model.id,prompt:'offline',maxRetries:5,size:'2048x1360',resolution:'2K'};
const payload={jobs:[job],requestId:'example'};
function setup(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'workbench-test-'));
  t.after(()=>{store.flush();fs.rmSync(dir,{recursive:true,force:true})});
  const db=store.init(dir);
  db.providers.push(structuredClone(provider));
  t.mock.method(globalThis,'fetch',async()=>{throw Error('offline')});
  return db;
}
function done(t){
  return new Promise(resolve=>t.mock.method(events,'emit',(name,task)=>{
    if(name==='task' && task.finishedAt) resolve(task);
  }));
}
test('尺寸按首图、继承、固定三档和2K上限处理',()=>{
  const ref={width:1536,height:1024};
  assert.equal(computeSize({},'auto','2K',ref),job.size);
  assert.equal(computeSize({},'auto','original',ref),'1536x1024');
  assert.equal(computeSize({},'auto','original',{width:3000,height:4000}),'1536x2048');
  assert.equal(computeSize(model,'auto','2K',ref),'1536x1024');
  assert.equal(computeSize({},'auto','2K',null),'2048x1152');
  assert.equal(computeSize({},'auto','1K',null),'1024x576');
});
test('真实模式网络失败只发一次，阻止13秒后重复提交和手动重试',async t=>{
  const db=setup(t), finished=done(t);
  const task=queue.enqueue(payload).tasks[0];
  assert.throws(()=>queue.enqueue(payload),/重复/);
  await finished;
  db.chargeGuard[0].time-=13000;
  assert.equal(task.status,'failed');assert.match(task.error,/计费/);
  assert.equal(task.attempts,1);assert.equal(fetch.mock.callCount(),1);
  assert.equal(fetch.mock.calls[0].arguments[1].redirect,'error');
  assert.throws(()=>queue.enqueue({jobs:[job]}),/重复/);
  assert.throws(()=>queue.retryTask(task.id),/重复/);
  db.chargeGuard[0].time-=60000;
  assert.throws(()=>queue.enqueue(payload),/重复/); // same request ID beyond 30 s
  assert.throws(()=>queue.enqueue({jobs:[{...job,size:'4096x2048'}]}),/2K/);
  assert.throws(()=>queue.enqueue({jobs:[{...job,extra:{n:2}}]}),/附加/);
});
test('重启不重放排队和运行中的真实任务',async t=>{
  const db=setup(t); queue.enqueue(payload);db.tasks.push({...db.tasks[0],id:'interrupted',status:'running'});
  assert.equal(queue.recover(),2); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fetch.mock.callCount(),0);
});
test('结果下载失败仅重试GET，保存PNG与用途，区分参考单价和接口费用',async t=>{
  const db=setup(t),finished=done(t);
  const png=fs.readFileSync(new URL('../test-assets/upload-sample.png',import.meta.url));
  const relPath=store.writeAssetFile(db.projects[0].id,'ref.png',png,'image');
  db.assets.push({kind:'image',id:'ref',mime:'image/png',relPath});
  let downloads=0;
  fetch.mock.mockImplementation(async (url,opts)=>{
    if(opts.method==='POST')return Response.json({data:[{url:'/result'}]},{headers:{'x-request-id':'test-id'}});
    return ++downloads===1?new Response(null,{status:503}):new Response(png);
  });
  queue.enqueue({jobs:[{...job,mode:'i2i',refs:['ref'],refRoles:['服装']}]});
  const task=await finished;
  assert.equal(task.status,'succeeded',task.error);
  assert.deepEqual(fetch.mock.calls.map(c=>c.arguments[1].method),['POST','GET','GET']);
  assert.match(fetch.mock.calls[0].arguments[1].body.get('prompt'),/参考图1：服装/);
  assert.equal(task.cost,0.03);assert.equal(task.costSource,'estimate');
  assert.equal(providers.extractCost({cost:0.04},0.03,1).costSource,'api');
  assert.deepEqual(db.assets.at(-1).refRoles,['服装']);
  assert.ok(task.logs.some(l=>l.msg.includes('test-id')));
});
test('旧配置DPAPI迁移及重新读取，不写明文、不覆盖解密失败数据',{skip:process.platform!=='win32'},t=>{
  setup(t);const {dataDir,dbFile}=store.getPaths();
  const apiKey='offline-fake-value';
  fs.writeFileSync(dbFile,JSON.stringify({providers:[{...provider,apiKey}]}));
  store.init(dataDir);const text=fs.readFileSync(dbFile,'utf8');
  assert.ok(!text.includes(apiKey));assert.match(text,/keyDPAPI/);
  const p=store.init(dataDir).providers[0];assert.equal(p.apiKey,apiKey);assert.equal(p.models[0].sizeMode,'flexible');assert.equal(p.pricePerImage,0.03);
  const bad=JSON.stringify({providers:[{...provider,keyDPAPI:'broken'}]});
  fs.writeFileSync(dbFile,bad);assert.throws(()=>store.init(dataDir),/DPAPI/);assert.equal(fs.readFileSync(dbFile,'utf8'),bad);
});
