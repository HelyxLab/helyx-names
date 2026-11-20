import { getWalletSession } from './wallet.js';
import { localRegistry } from './registry.local.js';
import { createRegistry } from './registry.js';
import { validateLocalTransactionContext, validateWalletTransactionContext, validateRegistrationParameters, localRegistryRpc as rpc } from './registration.js';
import { assertNoOtherPendingTransactions, assertPendingRecordUnchanged, pendingOperationKey, withTransactionLock, PendingTransactionError } from './transaction-coordination.js';

const YEAR = 365n * 86400n;
const GRACE = 30n * 86400n;
const CHAIN = '0x7a69';
const HASH = /^0x[0-9a-f]{64}$/i;
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const UINT = /^(0|[1-9][0-9]{0,77})$/;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const METHOD = 'renew(string,uint256,uint256)';
const EVENT = 'NameRenewed(uint256,string,uint256)';
const word = number => BigInt(number).toString(16).padStart(64, '0');
const key = context => pendingOperationKey('renewal', context);

async function metadata() {
  const response = await fetch(new URL('./abi/GL1Names.json', import.meta.url), { credentials: 'omit', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error('Renewal ABI unavailable.');
  const abi = await response.json();
  const selector = abi.methodIdentifiers?.[METHOD];
  const topic = abi.eventIdentifiers?.[EVENT];
  if (!/^0x[0-9a-f]{8}$/.test(selector) || !HASH.test(topic)) throw new Error('Invalid renewal ABI.');
  return { selector, topic };
}

function assertSession(session) {
  if (getWalletSession() !== session) throw new Error('Wallet changed. Return to the original local account to check renewal status.');
}

function read(context) {
  const raw = localStorage.getItem(key(context));
  if (raw === null) return null;
  if (raw.length > 4096) throw new Error('Invalid saved renewal.');
  let record;
  try { record = JSON.parse(raw); } catch { throw new Error('Invalid saved renewal.'); }
  if (!record || record.account !== context.account || record.contract !== context.contract
    || record.chainId !== CHAIN || !QUANTITY.test(record.nonce) || !QUANTITY.test(record.anchorBlockNumber)
    || !HASH.test(record.anchorBlockHash) || (record.hash !== null && !HASH.test(record.hash))
    || ![record.id, record.version, record.price, record.expiry].every(value =>
      typeof value === 'string' && UINT.test(value) && BigInt(value) < (1n << 256n))
    || record.price === '0' || !ADDRESS.test(record.owner)
    || validateRegistrationParameters(record).label !== record.label) throw new Error('Invalid saved renewal.');
  return record;
}

function save(record) {
  localStorage.setItem(key(record), JSON.stringify(record));
}

function labelData(label) {
  const hex = Array.from(label, character => character.charCodeAt(0).toString(16)).join('');
  return word(label.length) + hex.padEnd(Math.ceil(hex.length / 64) * 64, '0');
}

function calldata(record, abi) {
  return abi.selector + word(96) + word(record.numYears) + word(record.version) + labelData(record.label);
}

async function quoteAt(context, label, numYears) {
  const registry = await createRegistry({ address: context.contract, rpcUrl: localRegistry.rpcUrl, expectedChainId: 31337n });
  const snapshot = await registry.snapshot();
  const id = await snapshot.idOf(label);
  const [owner, expiry, version, price] = await Promise.all([
    snapshot.ownerOf(id), snapshot.expiries(id), snapshot.registrationVersions(id), snapshot.rentPrice(label, numYears)
  ]);
  if (!owner || snapshot.timestamp > expiry + GRACE) throw new Error('This name is past its renewal window or has no registration.');
  const maxYears = Number((snapshot.timestamp + 10n * YEAR - expiry) / YEAR);
  if (numYears > maxYears) throw new Error('That duration would extend expiration beyond ten years from the current block.');
  return { account: context.account, contract: context.contract, label, numYears, owner,
    id: id.toString(), expiry: expiry.toString(), version: version.toString(), price: price.toString(),
    maxYears, inGrace: snapshot.timestamp > expiry,
    projected: (expiry + BigInt(numYears) * YEAR).toString() };
}

export async function quoteRenewal(parameters) {
  const { label, numYears } = validateRegistrationParameters(parameters);
  const session = getWalletSession();
  const context = await validateLocalTransactionContext();
  const quote = await quoteAt(context, label, numYears);
  assertSession(session);
  return Object.freeze(quote);
}

function requireSameQuote(accepted, fresh) {
  for (const field of ['account', 'contract', 'label', 'numYears', 'owner', 'id', 'expiry', 'version', 'price', 'inGrace']) {
    if (accepted[field] !== fresh[field]) throw new Error('The renewal quote changed. Review the updated details and confirm again.');
  }
}

export async function submitRenewal(accepted) {
  const session = getWalletSession();
  const context = await validateLocalTransactionContext();
  return withTransactionLock(context, async () => {
    assertSession(session);
    if (read(context)) throw new PendingTransactionError('A renewal is already pending. Check its status before retrying.');
    await assertNoOtherPendingTransactions(context, session, 'renewal');
    assertSession(session);
    const { label, numYears } = validateRegistrationParameters(accepted);
    const quote = await quoteAt(context, label, numYears);
    requireSameQuote(accepted, quote);
    const abi = await metadata();
    const nonce = await rpc('eth_getTransactionCount', [context.account, 'pending']);
    if (!QUANTITY.test(nonce)) throw new Error('Invalid local account nonce.');
    const tx = { from: context.account, to: context.contract, chainId: CHAIN, nonce,
      value: '0x' + BigInt(quote.price).toString(16), data: calldata(quote, abi) };
    if (BigInt(await rpc('eth_getBalance', [context.account, 'pending'])) < BigInt(quote.price)) {
      throw new Error('Insufficient local funds for the renewal price and gas.');
    }
    try { await rpc('eth_call', [tx, 'latest']); } catch {
      throw new Error('Local renewal simulation failed. Check the network, funds, and current quote.');
    }
    requireSameQuote(accepted, await quoteAt(context, label, numYears));
    const freshContext = await validateWalletTransactionContext(context);
    assertSession(session);
    if (freshContext.account !== context.account || freshContext.contract !== context.contract) {
      throw new Error('Renewal context changed. Review a fresh quote.');
    }
    const record = { ...freshContext, label, numYears, owner: quote.owner, id: quote.id,
      version: quote.version, expiry: quote.expiry, price: quote.price, nonce, hash: null };
    save(record);
    let hash;
    try {
      hash = await session.provider.request({ method: 'eth_sendTransaction', params: [tx] });
    } catch (error) {
      if ([error?.code, error?.data?.originalError?.code].some(code => Number(code) === 4001)) {
        assertPendingRecordUnchanged(read, record);
        localStorage.removeItem(key(context));
        throw new Error('Renewal declined.');
      }
      throw new PendingTransactionError('Renewal submission is unresolved. Check pending status before retrying.');
    }
    if (typeof hash !== 'string' || !HASH.test(hash)) throw new PendingTransactionError('Wallet returned no valid hash. Check pending status before retrying.');
    try {
      assertPendingRecordUnchanged(read, record);
      const submitted = { ...record, hash: hash.toLowerCase() };
      save(submitted);
      assertSession(session);
      return await reconcile(submitted, abi, session);
    } catch (error) {
      throw new PendingTransactionError(error.message);
    }
  });
}

function matchesTransaction(tx, record, abi, hash) {
  return tx?.hash?.toLowerCase() === hash.toLowerCase() && tx.from?.toLowerCase() === record.account
    && tx.to?.toLowerCase() === record.contract && tx.input?.toLowerCase() === calldata(record, abi)
    && typeof tx.chainId === 'string' && QUANTITY.test(tx.chainId) && BigInt(tx.chainId) === 31337n
    && BigInt(tx.nonce) === BigInt(record.nonce) && BigInt(tx.value) === BigInt(record.price);
}

async function reconcile(record, abi, session, settle = true) {
  const anchor = await rpc('eth_getBlockByNumber', [record.anchorBlockNumber, false]);
  if (anchor?.hash?.toLowerCase() !== record.anchorBlockHash) throw new Error('Local chain history changed. Check the saved renewal before retrying.');
  const topics = [abi.topic, '0x' + word(record.id)];
  let hash = record.hash;
  let tx = hash ? await rpc('eth_getTransactionByHash', [hash]) : null;
  if (!tx) {
    const logs = await rpc('eth_getLogs', [{ address: record.contract, fromBlock: record.anchorBlockNumber, toBlock: 'latest', topics }]);
    if (!Array.isArray(logs)) throw new Error('Invalid renewal history response.');
    for (const candidate of new Set(logs.map(log => log.transactionHash).filter(value => typeof value === 'string' && HASH.test(value)))) {
      const candidateTx = await rpc('eth_getTransactionByHash', [candidate]);
      if (matchesTransaction(candidateTx, record, abi, candidate)) { hash = candidate; tx = candidateTx; break; }
    }
  }
  assertSession(session);
  const summary = { label: record.label, hash };
  if (!tx) return { ...summary, state: 'unknown' };
  if (!matchesTransaction(tx, record, abi, hash)) throw new Error('Renewal transaction differs from the saved payment.');
  const receipt = await rpc('eth_getTransactionReceipt', [hash]);
  if (!receipt) return { ...summary, state: 'pending' };
  const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
  if (!block || !HASH.test(receipt.blockHash) || !QUANTITY.test(receipt.blockNumber)
    || receipt.transactionHash?.toLowerCase() !== hash.toLowerCase()
    || receipt.from?.toLowerCase() !== record.account || receipt.to?.toLowerCase() !== record.contract
    || block.hash?.toLowerCase() !== receipt.blockHash?.toLowerCase()
    || tx.blockHash?.toLowerCase() !== receipt.blockHash?.toLowerCase()
    || !['0x0', '0x1'].includes(receipt.status)) throw new Error('Invalid canonical renewal receipt.');
  if (receipt.status === '0x1') {
    const matches = receipt.logs?.filter(log => log.address?.toLowerCase() === record.contract && !log.removed
      && log.topics?.length === 2 && topics.every((topic, index) => log.topics[index]?.toLowerCase() === topic));
    const data = matches?.[0]?.data?.toLowerCase();
    if (matches?.length !== 1 || !/^0x[0-9a-f]+$/.test(data) || data.slice(0, 66) !== '0x' + word(64)
      || data.slice(130) !== labelData(record.label)) throw new Error('Matching NameRenewed event missing.');
    const expiry = BigInt('0x' + data.slice(66, 130));
    if (expiry < BigInt(record.expiry) + BigInt(record.numYears) * YEAR || expiry > BigInt(block.timestamp) + 10n * YEAR) {
      throw new Error('Invalid expiration in NameRenewed event.');
    }
  }
  await validateLocalTransactionContext();
  assertSession(session);
  assertPendingRecordUnchanged(read, record);
  if (settle) localStorage.removeItem(key(record));
  return { ...summary, state: receipt.status === '0x1' ? 'success' : 'reverted' };
}

export async function recoverRenewal() {
  const session = getWalletSession();
  const context = await validateLocalTransactionContext();
  if (!read(context)) return { state: 'none' };
  return withTransactionLock(context, () => reconcileRenewalUnderLock(context, session));
}

export async function reconcileRenewalUnderLock(context, session, settle = true) {
  assertSession(session);
  const record = read(context);
  return record ? reconcile(record, await metadata(), session, settle) : { state: 'none' };
}
