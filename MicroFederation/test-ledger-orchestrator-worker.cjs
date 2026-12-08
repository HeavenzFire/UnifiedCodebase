'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {TaskLedger}=require('./task-ledger.cjs');
const {createOrchestratorTaskWorker}=require('./ledger-orchestrator-worker.cjs');
async function makeLedger(t){const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hf-ledger-worker-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));return new TaskLedger(path.join(dir,'tasks.json')).open()}
test('worker claims ledger task, calls existing orchestrator adapter, and persists receipt',async t=>{
 const ledger=await makeLedger(t);await ledger.create({id:'live-task-1',payload:{prompt:'return test token',role:'verifier'},requiredCapabilities:['model.task']},{now:1000});
 let called=null;const adapter={async run(input){called=input;return {response:'HF_TEST_OK',model:'local-model',httpStatus:200,elapsedMs:4}}};
 const worker=createOrchestratorTaskWorker({ledger,adapter,workerId:'local-worker',clock:()=>1001});const result=await worker.runOnce();const saved=await ledger.get('live-task-1');
 assert.equal(result.status,'succeeded');assert.deepEqual(called,{taskId:'live-task-1',role:'verifier',prompt:'return test token'});
 assert.equal(saved.status,'succeeded');assert.equal(saved.result.response,'HF_TEST_OK');assert.equal(saved.evidence[0].ref,'orchestrator:live-task-1');
});
test('worker persists bounded retry after adapter failure and succeeds on next eligible claim',async t=>{
 const ledger=await makeLedger(t);await ledger.create({id:'live-task-2',payload:{prompt:'retry safely'},maxAttempts:2},{now:1000});
 let calls=0,now=1001;const adapter={async run(){calls++;if(calls===1)throw Error('temporary 502');return {response:'recovered',httpStatus:200}}};
 const worker=createOrchestratorTaskWorker({ledger,adapter,workerId:'local-worker',retryDelayMs:50,clock:()=>now});
 const first=await worker.runOnce();assert.equal(first.status,'retry-scheduled');assert.equal(first.nextAttemptAt,1051);
 now=1050;assert.equal((await worker.runOnce()).status,'idle');
 now=1051;const second=await worker.runOnce();assert.equal(second.status,'succeeded');assert.equal((await ledger.get('live-task-2')).attempts,2);
});
test('worker records invalid task payload as a failed attempt instead of sending it to adapter',async t=>{
 const ledger=await makeLedger(t);await ledger.create({id:'live-task-3',payload:{notPrompt:true},maxAttempts:1},{now:1000});
 let calls=0;const worker=createOrchestratorTaskWorker({ledger,adapter:{async run(){calls++;return {}}},workerId:'local-worker',clock:()=>1001});
 const result=await worker.runOnce();const saved=await ledger.get('live-task-3');
 assert.equal(result.status,'failed');assert.equal(calls,0);assert.match(saved.error,/non-empty prompt/);
});
test('worker times out a hung adapter before lease expiry and records a retry',async t=>{
 const ledger=await makeLedger(t);await ledger.create({id:'live-task-4',payload:{prompt:'hang safely'},maxAttempts:2},{now:1000});
 const worker=createOrchestratorTaskWorker({ledger,adapter:{run(){return new Promise(()=>{})}},workerId:'local-worker',leaseMs:1000,retryDelayMs:10,clock:()=>1001});
 const result=await worker.runOnce();assert.equal(result.status,'retry-scheduled');assert.match(result.error,/timed out/);
});
test('worker reports lease-lost when ledger rejects a late failure update',async t=>{
 let now=1001;
 const ledger={async claimNext(){return {id:'late-task',payload:{prompt:'expire'},owner:'worker',attempts:1}},async start(){return {status:'running'}},async complete(){throw Error('should not complete')},async fail(){throw Error('task lease has expired')},async failClaim(){throw Error('task lease has expired')}};
 const adapter={async run(){now=3000;throw Error('adapter failed after lease')}};
 const worker=createOrchestratorTaskWorker({ledger,adapter,workerId:'worker',leaseMs:1000,clock:()=>now});
 const result=await worker.runOnce({now:1001});assert.equal(result.status,'lease-lost');assert.match(result.ledgerError,/lease has expired/);
});

test('worker releases a claimed task when ledger.start fails and schedules bounded retry',async t=>{
 const ledger=await makeLedger(t);await ledger.create({id:'start-failure-1',payload:{prompt:'recover start'},maxAttempts:2},{now:1000});
 const wrapped={claimNext:ledger.claimNext.bind(ledger),start:async()=>{throw Error('simulated start persistence failure')},complete:ledger.complete.bind(ledger),fail:ledger.fail.bind(ledger),failClaim:ledger.failClaim.bind(ledger)};
 let now=1001;const worker=createOrchestratorTaskWorker({ledger:wrapped,adapter:{async run(){throw Error('adapter must not run')}},workerId:'worker-start',retryDelayMs:25,clock:()=>now});
 const result=await worker.runOnce();const saved=await ledger.get('start-failure-1');
 assert.equal(result.status,'start-retry-scheduled');assert.equal(saved.status,'queued');assert.equal(saved.owner,null);assert.equal(saved.leaseUntil,null);assert.equal(saved.attempts,1);assert.equal(saved.nextAttemptAt,1026);
});
test('worker marks task failed when startup failure exhausts its final attempt',async t=>{
 const ledger=await makeLedger(t);await ledger.create({id:'start-failure-2',payload:{prompt:'fail closed'},maxAttempts:1},{now:1000});
 const wrapped={claimNext:ledger.claimNext.bind(ledger),start:async()=>{throw Error('startup failed')},complete:ledger.complete.bind(ledger),fail:ledger.fail.bind(ledger),failClaim:ledger.failClaim.bind(ledger)};
 const worker=createOrchestratorTaskWorker({ledger:wrapped,adapter:{async run(){throw Error('adapter must not run')}},workerId:'worker-start',clock:()=>1001});
 const result=await worker.runOnce();const saved=await ledger.get('start-failure-2');
 assert.equal(result.status,'failed');assert.equal(saved.status,'failed');assert.equal(saved.owner,null);assert.equal(saved.leaseUntil,null);assert.equal(saved.attempts,1);
});
test('ledger rejects another worker attempting to recover a claimed task',async t=>{
 const ledger=await makeLedger(t);await ledger.create({id:'start-failure-3',payload:{prompt:'owner check'}},{now:1000});
 await ledger.claimNext('owner-a',{now:1001,leaseMs:5000});
 await assert.rejects(ledger.failClaim('start-failure-3','owner-b','wrong owner',{now:1002}),/not owned/);
 const saved=await ledger.get('start-failure-3');assert.equal(saved.status,'claimed');assert.equal(saved.owner,'owner-a');
});
