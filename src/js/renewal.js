import { getWalletSession } from './wallet.js';
import { localRegistry } from './registry.local.js';
import { registryAbiUrl } from './registry.js';
import { validateOperationRecoveryContext, validateLocalTransactionContext, validateTransactionContext, validateWalletTransactionContext, readTransactionSnapshot, transactionPreflightRpc, validateRegistrationParameters, localRegistryRpc as rpc } from './registration.js';
import { assertNoOtherPendingTransactions, assertPendingRecordUnchanged, pendingOperationKey, saveBeforeSigning, withTransactionLock, PendingTransactionError } from './transaction-coordination.js';
import { createRecoveryBudget, hasLocalFinality, normalizeCandidateHash, recoverOperation, recheckRecovery, replacementProgress } from './transaction-recovery.js';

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

async function metadata(context) {
  const response = await fetch(registryAbiUrl(context?.chainId === '0x1d' ? '5.1' : localRegistry.abiVersion), { credentials: 'omit', signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error('Renewal ABI unavailable.');
  const abi = await response.json();
  if (context?.chainId === '0x1d') (await import('./registration.js')).verifyRecoveryAbi(context, abi);
  const selector = abi.methodIdentifiers?.[METHOD];
  const topic = abi.eventIdentifiers?.[EVENT];
  if (!/^0x[0-9a-f]{8}$/.test(selector) || !HASH.test(topic)) throw new Error('Invalid renewal ABI.');
  return { selector, topic };
}

function assertSession(session) {
  if (getWalletSession() !== session) throw new Error('Wallet changed. Return to the original account to check renewal status.');
}

function read(context) {
  const raw = localStorage.getItem(key(context));
  if (raw === null) return null;
  if (raw.length > 4096) throw new Error('Invalid saved renewal.');
  let record;
  try { record = JSON.parse(raw); } catch { throw new Error('Invalid saved renewal.'); }
  if (!record || record.account !== context.account || record.contract !== context.contract
    || record.chainId !== (context.chainId ?? CHAIN) || !QUANTITY.test(record.nonce) || !QUANTITY.test(record.anchorBlockNumber)
    || !HASH.test(record.anchorBlockHash) || (record.hash !== null && !HASH.test(record.hash))
    || (Object.hasOwn(record, 'submittedNonce') && (record.hash === null
      || typeof record.submittedNonce !== 'string' || !QUANTITY.test(record.submittedNonce)))
    || (Object.hasOwn(record, 'nonceVerified') && (record.nonceVerified !== true || record.hash === null))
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
  const snapshot = await readTransactionSnapshot(context);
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
  const context = await validateTransactionContext();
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
  const context = await validateTransactionContext();
  return withTransactionLock(context, async () => {
    assertSession(session);
    if (read(context)) throw new PendingTransactionError('A renewal is already pending. Check its status before retrying.');
    await assertNoOtherPendingTransactions(context, session, 'renewal');
    assertSession(session);
    const { label, numYears } = validateRegistrationParameters(accepted);
    const quote = await quoteAt(context, label, numYears);
    requireSameQuote(accepted, quote);
    const abi = await metadata(context);
    const nonce = await transactionPreflightRpc(context, 'eth_getTransactionCount', [context.account, 'pending']);
    if (!QUANTITY.test(nonce)) throw new Error('Invalid account nonce.');
    const tx = { from: context.account, to: context.contract, chainId: context.chainId, nonce,
      value: '0x' + BigInt(quote.price).toString(16), data: calldata(quote, abi) };
    const balance = await transactionPreflightRpc(context, 'eth_getBalance', [context.account, 'pending']);
    if (context.chainId === '0x1d' && !QUANTITY.test(balance)) throw new Error('Invalid Genesis account balance.');
    if (BigInt(balance) < BigInt(quote.price)) {
      throw new Error('Insufficient funds for the renewal price and gas.');
    }
    try { await transactionPreflightRpc(context, 'eth_call', [tx, 'latest']); } catch {
      throw new Error('Renewal simulation failed. Check the network, funds, and current quote.');
    }
    if (context.chainId !== '0x1d') requireSameQuote(accepted, await quoteAt(context, label, numYears));
    const { assertSigningDeadline, ...freshContext } = await validateWalletTransactionContext(context);
    assertSession(session);
    if (freshContext.account !== context.account || freshContext.contract !== context.contract) {
      throw new Error('Renewal context changed. Review a fresh quote.');
    }
    const record = { ...freshContext, label, numYears, owner: quote.owner, id: quote.id,
      version: quote.version, expiry: quote.expiry, price: quote.price, nonce, hash: null };
    saveBeforeSigning(key(record), record, save, assertSigningDeadline);
    let hash;
    try {
      hash = await session.provider.request({ method: 'eth_sendTransaction', params: [tx] });
    } catch (error) {
      assertSession(session);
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

async function reconcile(record, abi, session, settle = true, budget = createRecoveryBudget(rpc, record.chainId), candidateHash) {
  const result = await recoverOperation(budget, record, { ...record, input: calldata(record, abi), value: record.price }, candidateHash);
  const { state, hash, receipt, block } = result;
  const summary = { label: record.label, hash, state: result.reviewState ?? state, detail: result.detail };
  const bindNonce = settle && result.submittedNonce !== undefined && record.submittedNonce === undefined && !record.nonceVerified;
  assertSession(session);
  if (state === 'pending' || state === 'unknown') {
    const progress = settle && replacementProgress(record, result);
    if (candidateHash !== undefined || bindNonce || progress) {
      if (record.chainId !== '0x1d') await recheckRecovery(budget.request, record, result);
      assertSession(session);
      assertPendingRecordUnchanged(read, record);
    }
    if (bindNonce || progress) save({ ...record, ...progress, ...(bindNonce ? { submittedNonce: result.submittedNonce } : {}) });
    return summary;
  }
  const topics = [abi.topic, '0x' + word(record.id)];
  if (state === 'success') {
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
  if (record.chainId !== '0x1d') await budget.read(8, validateLocalTransactionContext);
  const awaitingFinality = record.chainId !== '0x1d' && !result.reviewState && !await hasLocalFinality(budget.request, record, block);
  if (record.chainId !== '0x1d') await recheckRecovery(budget.request, record, result);
  assertSession(session);
  assertPendingRecordUnchanged(read, record);
  if (awaitingFinality) {
    if (bindNonce) save({ ...record, submittedNonce: result.submittedNonce });
    return { ...summary, state: 'finalityPending' };
  }
  if (settle && !result.reviewState) localStorage.removeItem(key(record));
  return summary;
}

export async function recoverRenewal(hash) {
  const candidateHash = hash === undefined ? undefined : normalizeCandidateHash(hash);
  const session = getWalletSession();
  const context = await validateOperationRecoveryContext(session);
  if (candidateHash === undefined && !read(context)) return { state: 'none' };
  return withTransactionLock(context, () => reconcileRenewalUnderLock(context, session, true, candidateHash));
}

export async function reconcileRenewalUnderLock(context, session, settle = true, candidateHash) {
  assertSession(session);
  const record = read(context);
  if (!record && candidateHash !== undefined) throw new Error('No pending renewal for this wallet.');
  if (!record) return { state: 'none' };
  const budget = createRecoveryBudget(rpc, record.chainId);
  return reconcile(record, await budget.read(0, () => metadata(record)), session, settle, budget, candidateHash);
}
