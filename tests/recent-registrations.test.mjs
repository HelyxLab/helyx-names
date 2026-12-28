import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { keccak_256 } from '../src/js/vendor/keccak256.js';
import { genesisRegistry } from '../src/js/registry.production.js';
import { coveringIndex, decodeRegistration, selectRecent, readRecentRegistrations,
  bindRecentRegistrations, REGISTRATION_TOPIC, REFRESH_INTERVAL_MS, MAX_AGE_MS } from '../src/js/recent-registrations.js';

const from=Number(genesisRegistry.deployment.blockNumber), height=from+100;
const now=1_800_000_000_000, anchorTime=now-60_000;
const hash=n=>'0x'+BigInt(n).toString(16).padStart(64,'0');
const hex=n=>'0x'+n.toString(16);
const word=n=>BigInt(n).toString(16).padStart(64,'0');
const runtime=JSON.parse(fs.readFileSync(new URL('./fixtures/gl1names-v5.1-runtime.json',import.meta.url),'utf8'));
const nameId=s=>'0x'+Buffer.from(keccak_256(new TextEncoder().encode(s))).toString('hex');
function log(name='sample',block=height-20,idx=1,tx=block*10+idx) {
  const data=Buffer.from(name).toString('hex');
  return {address:genesisRegistry.deployment.address,topics:[REGISTRATION_TOPIC,nameId(name),hash(5)],
    data:'0x'+word(64)+word(now/1000+86400)+word(name.length)+data.padEnd(64*Math.ceil(name.length/32),'0'),
    removed:false,blockNumber:hex(block),blockHash:hash(block),transactionHash:hash(tx),transactionIndex:'0x0',logIndex:hex(idx)};
}
function status() {
  return {chain:{chain_id:'genesis_29-2'},ranges:[{kind:'evm',chain_id:'genesis_29-2',enabled:true,follow_tip:true,history_complete:true,history_retrying:false,
    status:'caught_up',consecutive_errors:0,head_error:null,range_start:from-1000,last_indexed_height:height,chain_head:height,
    endpoint_head:height,indexed_blocks:1101,behind_chain:0,head_updated_at:new Date(now-1000).toISOString()}]};
}
const block=n=>({number:hex(n),hash:hash(n),timestamp:hex((anchorTime+(n-height)*12000)/1000)});
function simulated({logs=[log()],mutate=(v)=>v}={}) {
  let calls=[],active=0,maxActive=0;
  const fetchImpl=async(url,opt)=>{
    active++;maxActive=Math.max(maxActive,active);
    try{
      const body=opt.body?JSON.parse(opt.body):null;
      calls.push({url,method:body?.method,params:body?.params,credentials:opt.credentials,redirect:opt.redirect});
      if(!body)return new Response(JSON.stringify(mutate(status(),'status',url,calls)));
      let result;
      switch(body.method) {
        case 'eth_chainId':result='0x1d';break;
        case 'eth_getBlockByNumber':result=block(body.params[0]==='latest'?height+1:Number(BigInt(body.params[0])));break;
        case 'eth_getCode':result=runtime;break;
        case 'eth_getLogs':result=logs;break;
        case 'eth_getTransactionReceipt':{const l=logs.find(x=>x.transactionHash===body.params[0]);result={status:'0x1',transactionHash:l.transactionHash,
          blockHash:l.blockHash,blockNumber:l.blockNumber,transactionIndex:l.transactionIndex,logs:[l]};break;}
        default:throw Error('Unexpected method');
      }
      return new Response(JSON.stringify({jsonrpc:'2.0',id:body.id,result:mutate(result,body.method,url,calls,body.params)}));
    }finally{active--}
  };
  return {fetchImpl,calls,get maxActive(){return maxActive;}};
}

test('contract ABI has the exact registration topic, not Transfer or renewal',()=>{
 const abi=JSON.parse(fs.readFileSync(new URL('../src/js/abi/GL1Names.v5.1.json',import.meta.url),'utf8'));
 assert.equal(abi.eventIdentifiers['NameRegistered(uint256,string,address,uint256)'],REGISTRATION_TOPIC);
 assert.notEqual(abi.eventIdentifiers['NameRenewed(uint256,string,uint256)'],REGISTRATION_TOPIC);
 assert.notEqual(abi.eventIdentifiers['Transfer(address,address,uint256)'],REGISTRATION_TOPIC);
 assert.equal(decodeRegistration(log(),from,height).label,'sample');
 for(const topic of [abi.eventIdentifiers['NameRenewed(uint256,string,uint256)'],abi.eventIdentifiers['Transfer(address,address,uint256)']]){
  const x=log();x.topics[0]=topic;assert.throws(()=>decodeRegistration(x,from,height));
 }
});
test('order, 5 limit, identical duplicates, repeat name as distinct registration',()=>{
 const records=[log('repeat',height-8),log('repeat',height-2),log('one',height-7),log('two',height-6),log('three',height-4),log('four',height-3)];
 assert.deepEqual(selectRecent([records[4],...records.reverse()],from,height).map(x=>x.label),['repeat','four','three','two','one']);
 assert.equal(selectRecent([],from,height).length,0);
 assert.equal(selectRecent([log()],from,height).length,1);
});
test('same-block event order and duplicate conflicts fail closed',()=>{
 const one=log('abc',height-1,1),two=log('def',height-1,2);
 assert.deepEqual(selectRecent([one,two],from,height).map(x=>x.label),['def','abc']);
 assert.throws(()=>selectRecent([one,{...one,blockHash:hash(999)}],from,height));
 assert.throws(()=>selectRecent([one,{...two,logIndex:one.logIndex}],from,height));
});
test('invalid removed, wrong address, topic, token ID, bounds and HTML name rejected',()=>{
 for(const x of [{...log(),removed:true},{...log(),address:'0x'+'1'.repeat(40)},
   {...log(),blockNumber:hex(height+1)},{...log(),topics:[REGISTRATION_TOPIC,hash(99),hash(5)]},
   log('<script>'),log('abc.gl1'),log('-abc'),log('a'.repeat(64)),{...log(),data:'0x1234'}]){
   assert.throws(()=>decodeRegistration(x,from,height));
 }
 const padded=log('abc');padded.data=padded.data.slice(0,-1)+'1';
 assert.throws(()=>decodeRegistration(padded,from,height));
 assert.throws(()=>selectRecent(Array(513).fill(log()),from,height));
});
test('index covers deployment; incomplete or stale coverage, wrong chain and ambiguous lane fail closed',()=>{
 assert.equal(coveringIndex(status(),now),height);
 for(const patch of [{history_complete:false},{indexed_blocks:1000},{range_start:from+1},
   {status:'stalled'},{behind_chain:51},{head_updated_at:new Date(now-180000).toISOString()},{history_retrying:true},
   {consecutive_errors:1}]){
  let s=status();Object.assign(s.ranges[0],patch);assert.throws(()=>coveringIndex(s,now));
 }
 let s=status();s.chain.chain_id='wrong';assert.throws(()=>coveringIndex(s,now));
 s=status();s.ranges.push({...s.ranges[0]});assert.throws(()=>coveringIndex(s,now));
});
test('real runtime fingerprint fixture, independent receipts, bounds and no wallet requests',async()=>{
 const s=simulated({logs:[log('abc',height-1),log('other',height-2)]});
 const data=await readRecentRegistrations({fetchImpl:s.fetchImpl,now:()=>now});
 assert.deepEqual(data.records.map(r=>r.name),['abc.gl1','other.gl1']);
 assert.equal(data.records[0].time,anchorTime-12000);
 assert.equal(data.records[0].url,'https://gl1x.com/tx/'+data.records[0].txHash);
 assert.equal(data.expiresAt,anchorTime+MAX_AGE_MS);
 const filter=s.calls.find(c=>c.method==='eth_getLogs');
 assert.deepEqual(filter.params,[{address:genesisRegistry.deployment.address,topics:[REGISTRATION_TOPIC],fromBlock:hex(from),toBlock:hex(height)}]);
 assert(s.calls.every(c=>c.credentials==='omit'&&c.redirect==='error'));
 assert.equal(s.calls.length,13);
 assert.equal(JSON.stringify(data).includes('owner'),false);
 assert(!JSON.stringify(data).includes(hash(5)));
});
test('zero verified events and fewer than five are supported only with index coverage',async()=>{
 for(const n of [0,1,4]){
  const s=simulated({logs:Array.from({length:n},(_,i)=>log('test'+i,height-i-1))});
  const data=await readRecentRegistrations({fetchImpl:s.fetchImpl,now:()=>now});assert.equal(data.records.length,n);
 }
});
test('reorg at final anchor rejects even previously verified records',async()=>{
 let anchors=0;
 const s=simulated({mutate:(result,method,url,calls,params)=>{
  if(method==='eth_getBlockByNumber'&&params[0]===hex(height)&&url===genesisRegistry.rpcUrl&&++anchors===2)return {...result,hash:hash(99)};
  return result;
 }});
 await assert.rejects(readRecentRegistrations({fetchImpl:s.fetchImpl,now:()=>now}));
});
test('wrong chain, out-of-date head, wrong runtime, failed receipt, mismatched log or timestamp reject',async()=>{
 const mutations=[
 (v,m)=>m==='eth_chainId'?'0x1':v,
 (v,m,u,c,p)=>m==='eth_getBlockByNumber'&&p[0]==='latest'?{...v,timestamp:hex((now-301000)/1000)}:v,
 (v,m)=>m==='eth_getCode'?'0x01':v,
 (v,m)=>m==='eth_getTransactionReceipt'?{...v,status:'0x0'}:v,
 (v,m)=>m==='eth_getTransactionReceipt'?{...v,logs:[]}:v,
 (v,m)=>m==='eth_getTransactionReceipt'?{...v,logs:[{...v.logs[0],topics:[REGISTRATION_TOPIC,v.logs[0].topics[1],hash(6)]}]}:v,
 (v,m,u,c,p)=>m==='eth_getBlockByNumber'&&p[0]===hex(height-20)?{...v,timestamp:hex(now/1000+86401)}:v
 ];
 for(const mutate of mutations){const s=simulated({mutate});await assert.rejects(readRecentRegistrations({fetchImpl:s.fetchImpl,now:()=>now}));}
});
test('failed network and malformed response do not return partial data or retry',async()=>{
 let calls=0;
 await assert.rejects(readRecentRegistrations({now:()=>now,fetchImpl:async()=>{calls++;return new Response('failure',{status:503});}}));
 assert.equal(calls,1);
 await assert.rejects(readRecentRegistrations({now:()=>now,fetchImpl:async()=>new Response('{invalid')}));
});
class Node {
 constructor(tag='div'){this.tag=tag;this.children=[];this.events={};this.attributes={};this.textContent='';this.hidden=false;this.disabled=false;}
 set innerHTML(_){throw Error('Unsafe markup');}
 replaceChildren(...c){this.children=c;}append(...c){this.children.push(...c);}
 setAttribute(k,v){this.attributes[k]=v;}removeAttribute(k){delete this.attributes[k];}
 addEventListener(k,v){this.events[k]=v;}
}
function panel(read) {
 const root=new Node(),list=new Node(),status=new Node(),button=new Node(),page=new Node();
 root.querySelector=s=>({'[data-recent-list]':list,'[data-recent-status]':status,'[data-recent-refresh]':button})[s];
 page.createElement=t=>new Node(t);
 let time=now, jobs=[],observe;
 class Observe{constructor(f){observe=f;}observe(){}disconnect(){}}
 const api=bindRecentRegistrations({root,page,read,now:()=>time,schedule:(f,ms)=>{jobs.push({f,ms});return jobs.length;},cancel:()=>{},Observe});
 return {root,list,status,button,page,api,jobs,get observe(){return observe;},advance:ms=>time+=ms};
}
const record={name:'sample.gl1',time:anchorTime-20000,txHash:hash(1)};
test('UI waits for visibility, uses text nodes, UTC label and verified links; no polling',async()=>{
 let count=0;const p=panel(async()=>{count++;return {records:[record],anchor:height,anchorTime,checkedAt:now,expiresAt:now+MAX_AGE_MS};});
 assert.equal(count,0);p.observe([{isIntersecting:false}]);assert.equal(count,0);
 await p.api.refresh();assert.equal(count,1);assert.equal(p.list.children[0].children[0].textContent,'sample.gl1');
 assert.equal(p.list.children[0].children[2].href,'https://gl1x.com/tx/'+record.txHash);
 assert.match(p.list.children[0].children[1].textContent,/UTC$/);
 assert.match(p.status.textContent,/Only 1 verified/);
 await p.api.refresh();assert.equal(count,1);
 p.advance(MAX_AGE_MS);p.api.expire();assert.match(p.status.textContent,/stale/);
 assert.equal(count,1);
});
test('UI distinguishes empty verified list from source failure; independent status',async()=>{
 let fails=false;const p=panel(async()=>{if(fails)throw Error();return {records:[],anchor:height,anchorTime,checkedAt:now,expiresAt:now+MAX_AGE_MS};});
 await p.api.refresh();assert.match(p.status.textContent,/No registrations found/);assert.equal(p.list.hidden,true);
 fails=true;p.advance(REFRESH_INTERVAL_MS);await p.api.refresh();assert.match(p.status.textContent,/unavailable/);assert.doesNotMatch(p.status.textContent,/No registrations found/);
});
