import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bindPriceOverview, categoryFor, contractExplorerUrl, formatL1, priceExpiry, readAnnualOverview, MAX_PRICE_AGE_MS } from '../src/js/price-overview.js';

const unit = 10n ** 18n, at = 1798475680000;
const expected = [750n * unit, 150n * unit, 15n * unit];
function fixture({ time=at-1000, opening=0n, prices=expected, block=14295712n, fail=false }={}) {
  const calls=[];
  const snap={ blockNumber:block, timestamp:BigInt(time/1000), calls,
    async shortNamesReleaseAt(){calls.push('release');return opening;},
    async rentPrice(label, years){calls.push([label,years]);if(fail)throw Error('network');return prices[['3','4','5+'].indexOf(categoryFor(label))];}
  };return snap;
}
const address='0x37fC8a647Ef9b366ee9c9181Ca739439c9d292DF';
const now=()=>at;
test('length boundaries, hyphen and digits use length, short and invalid length excluded',()=>{
  for(const [label,key] of [['a',null],['ab',null],['abc','3'],['a-1','3'],['0123','4'],['abcde','5+'],['a'.repeat(63),'5+'],['a'.repeat(64),null],['-ab',null],['ab-',null],['A12',null],['a b',null],['',null]]) assert.equal(categoryFor(label),key);
});
test('reads one annual quote per available category from the same snapshot, plus release status',async()=>{
  const snap=fixture(); const result=await readAnnualOverview(snap,{now});
  assert.deepEqual(result.prices,expected);assert.equal(result.shortReserved,true);
  assert.deepEqual(snap.calls,['release',['abc',1],['abcd',1],['abcde',1]]);
  assert.equal(result.block,snap.blockNumber);assert.equal(result.blockTime,snap.timestamp);
});
for(const [label,index] of [['a-1',0],['abcd',1],['a'.repeat(63),2]]) {
  test('card annual price reused exactly for '+label,async()=>{
    const snap=fixture();const price=expected[index]+1n;
    const result=await readAnnualOverview(snap,{quote:{label,price},now});
    assert.equal(result.prices[index],price);
    assert.equal(snap.calls.length,3);
    assert.ok(!snap.calls.some(x=>Array.isArray(x)&&categoryFor(x[0])===categoryFor(label)));
    assert.equal(formatL1(price),formatL1(result.prices[index]));
  });
}
test('formerly reserved status uses block timestamp, not wall clock',async()=>{
  for(const [opening,reserved] of [[0n,true],[BigInt(at/1000),true],[BigInt(at/1000-1),false]]) {
    const r=await readAnnualOverview(fixture({opening}),{now});
    assert.equal(r.shortReserved,reserved);
  }
});
test('reuses release status from reserved card; no short-price requests',async()=>{
  const snap=fixture();
  assert.equal((await readAnnualOverview(snap,{reserved:true,now})).shortReserved,true);
  assert.equal(snap.calls.length,3);
  assert.ok(snap.calls.every(x=>Array.isArray(x)&&x[0].length>=3));
});
test('reject zero, missing, negative, huge and wrongly typed prices',async()=>{
  for(const value of [0n,undefined,-1n,1n<<255n,'750',null]) await assert.rejects(readAnnualOverview(fixture({prices:[value,...expected.slice(1)]}),{now}));
});
test('reject invalid release status, RPC failure, future and stale block without substituting data',async()=>{
  for(const snap of [fixture({opening:null}),fixture({fail:true}),fixture({time:at+1000}),fixture({time:at-MAX_PRICE_AGE_MS})]) await assert.rejects(readAnnualOverview(snap,{now}));
});
test('precise wei to L1 formatter and expiration boundary',()=>{
  assert.equal(formatL1(750n*unit+1n),'750.000000000000000001 L1');
  assert.equal(formatL1(15n*unit),'15 L1');
  assert.equal(priceExpiry(fixture(),at),at-1000+MAX_PRICE_AGE_MS);
});
test('links restricted to verified GL1X address on chain 29',()=>{
  assert.equal(contractExplorerUrl(29n,address),'https://gl1x.com/address/'+address);
  assert.equal(contractExplorerUrl(31337n,address),null);assert.equal(contractExplorerUrl(29n,address+'?x'),null);
  assert.equal(contractExplorerUrl(29n,'0x'+'1'.repeat(40)),null);
});
function mount(readSnapshot) {
  let current=at;const entries=new Map();const timers=new Map();let n=0;
  const field=()=>({textContent:'',disabled:false,addEventListener(type,fn){this[type]=fn;}});
  for(const selector of ['[data-price-status]','[data-short-status]','[data-price-refresh]','[data-price="3"]','[data-price="4"]','[data-price="5+"]']) entries.set(selector,field());
  const root={querySelector:s=>entries.get(s),setAttribute(k,v){this[k]=v},removeAttribute(k){delete this[k]},hidden:true};
  const page={addEventListener(k,fn){this[k]=fn}};
  const ui=bindPriceOverview({root,page,readSnapshot,source:'Fixture', now:()=>current,
    schedule:(fn,ms)=>{timers.set(++n,{fn,ms});return n;},cancel:id=>timers.delete(id)});
  return {ui,root,page,entries,timers,time:t=>{current=t},text:s=>entries.get(s).textContent};
}
test('UI checking, exact displays, live metadata, expiration and manual refresh',async()=>{
  let resolve;const d=mount(()=>new Promise(r=>{resolve=r}));
  const pending=d.ui.refresh();assert.match(d.text('[data-price-status]'),/Checking/);assert.equal(d.root['aria-busy'],'true');
  resolve(fixture());await pending;assert.equal(d.text('[data-price="3"]'),'750 L1');assert.equal(d.text('[data-short-status]'),'Not launched');
  assert.match(d.text('[data-price-status]'),/Block 14295712.*Checked/);assert.equal(d.root['aria-busy'],undefined);
  d.time(at+MAX_PRICE_AGE_MS);d.page.visibilitychange();assert.equal(d.text('[data-price="3"]'),'Unavailable');assert.match(d.text('[data-price-status]'),/expired/);
});
test('UI failure clears previous pricing and short status, not zero or stale values',async()=>{
  const d=mount(async()=>fixture());await d.ui.refresh();await d.ui.refresh(fixture({fail:true}));assert.equal(d.text('[data-price="3"]'),'Unavailable');assert.equal(d.text('[data-short-status]'),'Status unavailable');assert.match(d.text('[data-price-status]'),/unavailable/i);
});
test('UI ignores obsolete asynchronous response and invalidation stops late success',async()=>{
  let resolve;const d=mount(()=>new Promise(r=>{resolve=r}));const pending=d.ui.refresh();
  await d.ui.refresh(fixture({prices:[99n*unit,150n*unit,15n*unit]}));resolve(fixture());await pending;
  assert.equal(d.text('[data-price="3"]'),'99 L1');
  const other=d.ui.refresh();d.ui.invalidate();resolve(fixture());await other;assert.equal(d.text('[data-price="3"]'),'Unavailable');
});
test('no speculative price for opened short names and no fake status',async()=>{
  const d=mount(async()=>fixture({opening:1n}));await d.ui.refresh();
  assert.equal(d.text('[data-short-status]'),'Check the individual name');
  assert.ok(!d.text('[data-short-status]').includes('L1'));
});
test('first-screen placement and static contract link preserve full address and accessible structure',()=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  const dev=readFileSync(new URL('../developers.html',import.meta.url),'utf8');
  assert.ok(html.indexOf('id="search-form"')<html.indexOf('id="price-overview"'));
  assert.ok(html.indexOf('id="price-overview"')<html.indexOf('id="search-result-area"'));
  assert.match(html,/aria-labelledby="price-overview-heading"/);
  assert.match(html,/data-price-status role="status"/);
  assert.match(html,/type="button"[^>]*data-price-refresh/);
  for(const text of [html,dev]) assert.ok(text.includes('href="https://gl1x.com/address/'+address+'"'));
});
