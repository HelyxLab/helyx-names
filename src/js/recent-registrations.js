// Independent read-only recent registration panel. No wallet or transaction calls.
import { normalizeName, verifyRegistryRuntime } from './registry.js';
import { genesisRegistry } from './registry.production.js';
import { walletNetworkMode } from './registry.local.js';
import { keccak_256 } from './vendor/keccak256.js';

export const REGISTRATION_TOPIC = '0xe9b829b8676c143f46f458c54ab9eedea80dc58eaec9c3df7e0134aabf7f9d28';
export const MAX_AGE_MS = 300_000;
export const REFRESH_INTERVAL_MS = 60_000;
const INDEX_STATUS = 'https://gl1x.com/api/indexer/status';
const INDEX_RPC = 'https://gl1x.com/api/eth-rpc';
const DEPLOYMENT = genesisRegistry.deployment;
const MAX_LOGS = 512;
const MAX_BYTES = 1_500_000;
const HASH = /^0x[0-9a-f]{64}$/i;
const UINT = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const lower = x => typeof x === 'string' ? x.toLowerCase() : '';
const invalid = () => new Error('Registration history could not be verified.');
const require = condition => { if (!condition) throw invalid(); };
const safeInt = x => Number.isSafeInteger(x) && x >= 0;
const q = x => { require(typeof x === 'string' && UINT.test(x)); const n = Number(BigInt(x)); require(safeInt(n)); return n; };
const hex = n => '0x' + n.toString(16);
const timestamp = x => { const n = q(x) * 1000; require(safeInt(n) && n <= 8.64e15); return n; };
const date = n => new Date(n).toISOString();
const utc = n => date(n).slice(0,19).replace('T',' ')+' UTC';
const idOf = name => '0x' + Array.from(keccak_256(new TextEncoder().encode(name)), b => b.toString(16).padStart(2,'0')).join('');

export function coveringIndex(status, now) {
  require(status?.chain?.chain_id === 'genesis_29-2' && Array.isArray(status.ranges));
  const eligible = status.ranges.filter(r => r.kind === 'evm' && r.chain_id === 'genesis_29-2' &&
    r.enabled === true && r.follow_tip === true && r.history_complete === true && r.history_retrying === false &&
    r.status === 'caught_up' && r.consecutive_errors === 0 && r.head_error === null &&
    safeInt(r.range_start) && safeInt(r.last_indexed_height) && safeInt(r.chain_head) &&
    safeInt(r.endpoint_head) && safeInt(r.indexed_blocks) && safeInt(r.behind_chain) &&
    r.range_start <= Number(DEPLOYMENT.blockNumber) &&
    r.indexed_blocks >= Math.min(r.last_indexed_height,r.chain_head,r.endpoint_head) - r.range_start + 1 &&
    r.indexed_blocks <= r.last_indexed_height - r.range_start + 1 &&
    r.behind_chain <= 50 && Number.isFinite(Date.parse(r.head_updated_at)) &&
    Date.parse(r.head_updated_at) <= now + 30_000 && now - Date.parse(r.head_updated_at) < 180_000);
  require(eligible.length === 1);
  const r = eligible[0];
  const anchor = Math.min(r.last_indexed_height,r.chain_head,r.endpoint_head);
  require(anchor >= Number(DEPLOYMENT.blockNumber));
  return anchor;
}

// The event has indexed token ID and owner; its data is ABI (string name, uint256 expiry).
// Owner is checked for ABI shape but never returned, stored or rendered by this module.
export function decodeRegistration(log, from, to) {
  require(log && log.removed === false && lower(log.address) === lower(DEPLOYMENT.address) &&
    Array.isArray(log.topics) && log.topics.length === 3 &&
    lower(log.topics[0]) === REGISTRATION_TOPIC && HASH.test(log.topics[1]) &&
    /^0x0{24}[0-9a-f]{40}$/i.test(log.topics[2]) && !/^0x0{64}$/i.test(log.topics[2]) &&
    HASH.test(log.transactionHash) && HASH.test(log.blockHash) &&
    typeof log.data === 'string' && /^0x(?:[0-9a-f]{64}){4,5}$/i.test(log.data));
  const data = lower(log.data).slice(2);
  require(BigInt('0x'+data.slice(0,64)) === 64n);
  const expiry = BigInt('0x'+data.slice(64,128));
  const length = Number(BigInt('0x'+data.slice(128,192)));
  require(safeInt(length) && length >= 1 && length <= 63 &&
    data.length === 192 + 64 * Math.ceil(length / 32) && !/[^0]/.test(data.slice(192+length*2)));
  const label = String.fromCharCode(...data.slice(192,192+length*2).match(/../g).map(x=>parseInt(x,16)));
  require(normalizeName(label) === label && idOf(label) === lower(log.topics[1]));
  const block = q(log.blockNumber), transactionIndex = q(log.transactionIndex), logIndex = q(log.logIndex);
  require(block >= from && block <= to && expiry > 0n && expiry <= (1n<<64n)-1n);
  return {label,block,blockHash:lower(log.blockHash),txHash:lower(log.transactionHash),transactionIndex,logIndex,expiry,
    // Only the non-personal event bytes are retained once decoded.
    data:lower(log.data),tokenId:lower(log.topics[1]), eventDigest:idOf(log.topics.map(lower).join('')+lower(log.data))};
}

export function selectRecent(logs, from, to) {
  require(Array.isArray(logs) && logs.length <= MAX_LOGS);
  const events = new Map(), positions = new Map();
  for (const raw of logs) {
    const e = decodeRegistration(raw,from,to);
    const key = e.txHash+':'+e.logIndex, position = e.block+':'+e.logIndex;
    const signature = [e.block,e.blockHash,e.transactionIndex,e.data,e.tokenId,lower(raw.topics[2])].join(':');
    if (events.has(key)) { require(events.get(key).signature===signature); continue; }
    require(!positions.has(position));
    positions.set(position,key); events.set(key,{event:e,signature});
  }
  return Array.from(events.values(),x=>x.event).sort((a,b)=>b.block-a.block || b.logIndex-a.logIndex || b.transactionIndex-a.transactionIndex).slice(0,5);
}

async function limitedJson(response) {
  require(response.ok);
  const contentLength = Number(response.headers?.get('content-length'));
  require(!Number.isFinite(contentLength) || contentLength <= MAX_BYTES);
  // Bound actual bytes, even if content-length is missing or compressed.
  const reader = response.body?.getReader();
  require(reader);
  const chunks=[]; let total=0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      total += value.byteLength; require(total <= MAX_BYTES); chunks.push(value);
    }
  } catch (e) { await reader.cancel().catch(()=>{}); throw e; }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total); let offset=0;
  for (const chunk of chunks) {bytes.set(chunk,offset);offset+=chunk.byteLength;}
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
}

function clients(fetchImpl, signal) {
  let id=0;
  async function request(url, body) {
    signal.throwIfAborted();
    const response=await fetchImpl(url,{credentials:'omit',redirect:'error',cache:'no-store',signal,
      ...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
    return limitedJson(response);
  }
  async function rpc(url, method, params=[]) {
    const req={jsonrpc:'2.0',id:++id,method,params};
    const result=await request(url,req);
    require(result?.jsonrpc==='2.0' && result.id===req.id && !result.error && Object.hasOwn(result,'result'));
    return result.result;
  }
  return {status:()=>request(INDEX_STATUS),index:(m,p)=>rpc(INDEX_RPC,m,p),chain:(m,p)=>rpc(genesisRegistry.rpcUrl,m,p)};
}
function blockInfo(block, height) {
  require(block && q(block.number)===height && HASH.test(block.hash));
  return {height,hash:lower(block.hash),time:timestamp(block.timestamp)};
}
function fresh(time, now) { require(time <= now + 30_000 && now-time < MAX_AGE_MS); }

export async function readRecentRegistrations({fetchImpl=fetch,now=Date.now,signal}={}) {
  const deadline=AbortSignal.timeout(25_000);
  const overall=signal?AbortSignal.any([deadline,signal]):deadline;
  const {status,index,chain}=clients(fetchImpl,overall);
  const h=coveringIndex(await status(),now());
  const [indexedId,chainId]=await Promise.all([index('eth_chainId'),chain('eth_chainId')]);
  require(q(indexedId)===29 && q(chainId)===29);
  const head=await chain('eth_getBlockByNumber',['latest',false]);
  const headHeight=q(head?.number), headInfo=blockInfo(head,headHeight);
  fresh(headInfo.time,now()); require(h<=headHeight && headHeight-h<=50);
  const [indexedBlock,chainBlock]= await Promise.all([
    index('eth_getBlockByNumber',[hex(h),false]),chain('eth_getBlockByNumber',[hex(h),false])]);
  const a=blockInfo(indexedBlock,h), b=blockInfo(chainBlock,h);
  require(a.hash===b.hash && a.time===b.time);
  fresh(a.time,now());
  const code=await chain('eth_getCode',[DEPLOYMENT.address,{blockHash:b.hash,requireCanonical:true}]);
  await verifyRegistryRuntime(code,DEPLOYMENT.runtimeCodeSha256,'Genesis L1');
  const from=Number(DEPLOYMENT.blockNumber);
  // GL1X's indexed endpoint supports address-filtered historical queries and
  // rejects >10,000 results; a stricter local result cap also fails closed.
  const logs=await index('eth_getLogs',[{address:DEPLOYMENT.address,topics:[REGISTRATION_TOPIC],fromBlock:hex(from),toBlock:hex(h)}]);
  const recent=selectRecent(logs,from,h), records=[];
  for (const e of recent) {
    const [receipt,block]=await Promise.all([
      chain('eth_getTransactionReceipt',[e.txHash]),chain('eth_getBlockByNumber',[hex(e.block),false])]);
    const info=blockInfo(block,e.block);
    require(info.hash===e.blockHash && info.time<=a.time && BigInt(info.time/1000)<e.expiry);
    require(receipt?.status==='0x1' && lower(receipt.transactionHash)===e.txHash &&
      lower(receipt.blockHash)===e.blockHash && q(receipt.blockNumber)===e.block &&
      q(receipt.transactionIndex)===e.transactionIndex && Array.isArray(receipt.logs) &&
      receipt.logs.some(raw=>{
        if (lower(raw.address)!==lower(DEPLOYMENT.address) || lower(raw.topics?.[0])!==REGISTRATION_TOPIC) return false;
        const r=decodeRegistration(raw,from,h);
        return r.txHash===e.txHash && r.blockHash===e.blockHash && r.logIndex===e.logIndex &&
          r.transactionIndex===e.transactionIndex && r.eventDigest===e.eventDigest;
      }));
    records.push({name:e.label+'.gl1',time:info.time,block:e.block,txHash:e.txHash,logIndex:e.logIndex,
      url:'https://gl1x.com/tx/'+e.txHash});
  }
  const final=blockInfo(await chain('eth_getBlockByNumber',[hex(h),false]),h);
  require(final.hash===a.hash && final.time===a.time);
  const checkedAt=now(); fresh(a.time,checkedAt); overall.throwIfAborted();
  return {records,anchor:h,anchorTime:a.time,checkedAt,expiresAt:a.time+MAX_AGE_MS};
}

// UI reads only verified record data. It never inserts chain text as markup.
export function bindRecentRegistrations({root,page=document,read=readRecentRegistrations,now=Date.now,
  schedule=setTimeout,cancel=clearTimeout,Observe=globalThis.IntersectionObserver}={}) {
  if (!root) return null;
  const list=root.querySelector('[data-recent-list]'), status=root.querySelector('[data-recent-status]'),
    button=root.querySelector('[data-recent-refresh]');
  let running=false,lastAttempt=-Infinity,result=null,timer=null,observer=null;
  root.hidden=false;
  button.title='Refresh at most once per minute';
  function expire() {
    if (result && now()>=result.expiresAt) {
      status.textContent='Last verified list is stale. Refresh to check again. · Through block '+result.anchor+
        ' · Checked '+utc(result.checkedAt);
    }
  }
  function render(data) {
    list.replaceChildren();
    for (const record of data.records) {
      const li=page.createElement('li'), name=page.createElement('span'), time=page.createElement('time'), link=page.createElement('a');
      name.className='recent-name'; name.textContent=record.name;
      time.dateTime=date(record.time); time.textContent=utc(record.time);
      link.href='https://gl1x.com/tx/'+record.txHash; link.target='_blank';link.rel='noopener noreferrer';
      link.textContent='Transaction ↗'; link.setAttribute('aria-label','View '+record.name+' registration transaction on GL1X (opens in new tab)');
      li.append(name,time,link);list.append(li);
    }
    list.hidden=data.records.length===0;
    status.textContent=(data.records.length===0?'No registrations found in the covered registry history. · ':
      data.records.length<5?'Only '+data.records.length+' verified registrations in the covered history. · ':'')+
      'GL1X index + Genesis L1 RPC · Through block '+data.anchor+' ('+utc(data.anchorTime)+') · Checked '+utc(data.checkedAt);
  }
  async function refresh() {
    if (running || now()-lastAttempt<REFRESH_INTERVAL_MS) return;
    observer?.disconnect(); running=true;lastAttempt=now();button.disabled=true;
    root.setAttribute('aria-busy','true');
    if(timer!==null)cancel(timer);
    result=null;list.replaceChildren();list.hidden=true;status.textContent='Checking recent registrations…';
    try {
      result=await read(); render(result); expire();
      timer=schedule(expire,Math.max(0,result.expiresAt-now()));
    } catch {
      result=null;list.replaceChildren();list.hidden=true;
      status.textContent='Registration history unavailable. The latest list could not be verified. Refresh is available within 60 seconds.';
    } finally {
      running=false; root.removeAttribute('aria-busy');
      schedule(()=>{button.disabled=false;},Math.max(0,REFRESH_INTERVAL_MS-(now()-lastAttempt)));
    }
  }
  button.addEventListener('click',refresh);
  page.addEventListener('visibilitychange',expire);
  // Start only when the supplementary panel comes into view. No background polling.
  if (typeof Observe==='function') {
    observer=new Observe(entries=>{if(entries.some(e=>e.isIntersecting))refresh();});
    observer.observe(root);
  } else refresh();
  return {refresh,expire};
}

if (typeof document!=='undefined') document.addEventListener('DOMContentLoaded',()=>{
  if (walletNetworkMode!=='local') bindRecentRegistrations({root:document.getElementById('recent-registrations')});
});
