import { getWalletSession } from './wallet.js';
import { localRegistry } from './registry.local.js';
import { createRegistry, registryAbiUrl } from './registry.js';
import { keccak_256 } from './vendor/keccak256.js';
import { validateLocalTransactionContext, validateWalletTransactionContext, validateRegistrationParameters, localRegistryRpc as rpc } from './registration.js';
import { assertNoOtherPendingTransactions, assertPendingRecordUnchanged, pendingOperationKey, withTransactionLock, PendingTransactionError } from './transaction-coordination.js';
import { createRecoveryBudget, hasLocalFinality, normalizeCandidateHash, recoverOperation, recheckRecovery, replacementProgress } from './transaction-recovery.js';

const CHAIN_ID = '0x7a69';
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const WORD = /^0x[0-9a-f]{64}$/i;
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const ZERO_ADDRESS = '0x' + '0'.repeat(40);
const key = context => pendingOperationKey('transfer', context);
const addressWord = address => address.slice(2).toLowerCase().padStart(64, '0');

export function validateTransferRecipient(value, owner) {
  if (!value) throw new Error('Enter the recipient’s EVM address.');
  if (typeof value !== 'string' || !ADDRESS.test(value)) throw new Error('Enter a 20-byte hexadecimal EVM address.');
  const recipient = value.toLowerCase();
  if (recipient === ZERO_ADDRESS) throw new Error('The zero address cannot receive a name.');
  if (recipient === owner.toLowerCase()) throw new Error('Enter an address different from the current owner.');
  return recipient;
}

function assertSession(session) {
  if (getWalletSession() !== session) throw new Error('Wallet changed. Return to the original local account to check transfer status.');
}

async function metadata(context) {
  const response = await fetch(registryAbiUrl(context?.chainId === '0x1d' ? '5.1' : localRegistry.abiVersion), {
    credentials: 'omit', signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error('Transfer ABI unavailable.');
  const abi = await response.json();
  if (context?.chainId === '0x1d') (await import('./registration.js')).verifyRecoveryAbi(context, abi);
  const selector = abi.methodIdentifiers?.['safeTransferFrom(address,address,uint256)'];
  const topic = abi.eventIdentifiers?.['Transfer(address,address,uint256)'];
  const invalidReceiver = abi.errorIdentifiers?.['ERC721InvalidReceiver(address)'];
  if (!/^0x[0-9a-f]{8}$/.test(selector) || !HASH.test(topic) || !/^0x[0-9a-f]{8}$/.test(invalidReceiver)) {
    throw new Error('Invalid transfer ABI.');
  }
  return { selector, topic, invalidReceiver };
}

function read(context) {
  const raw = localStorage.getItem(key(context));
  if (raw === null) return null;
  let record;
  try {
    if (raw.length > 4096) throw new Error();
    record = JSON.parse(raw);
    if (!record || record.account !== context.account || record.contract !== context.contract
      || record.chainId !== (context.chainId ?? CHAIN_ID) || validateTransferRecipient(record.recipient, context.account) !== record.recipient
      || validateRegistrationParameters({ label: record.label, numYears: 1 }).label !== record.label
      || !WORD.test(record.tokenId) || !QUANTITY.test(record.nonce) || !QUANTITY.test(record.anchorBlockNumber)
      || !HASH.test(record.anchorBlockHash) || (record.hash !== null && !HASH.test(record.hash))
      || (Object.hasOwn(record, 'submittedNonce') && (record.hash === null
        || typeof record.submittedNonce !== 'string' || !QUANTITY.test(record.submittedNonce)))
      || (Object.hasOwn(record, 'nonceVerified') && (record.nonceVerified !== true || record.hash === null))) throw new Error();
  } catch {
    throw new Error('Invalid saved transfer. Review the pending transaction before retrying.');
  }
  return record;
}

function save(record) {
  localStorage.setItem(key(record), JSON.stringify(record));
}

function registryFor(context) {
  return createRegistry({ address: context.contract, rpcUrl: localRegistry.rpcUrl, expectedChainId: 31337n, abiVersion: localRegistry.abiVersion });
}

async function verifiedTokenId(snapshot, label) {
  const digest = keccak_256(new TextEncoder().encode(label));
  const tokenId = '0x' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  if (await snapshot.idOf(label) !== BigInt(tokenId)) {
    throw new Error('Registry token ID does not match the .gl1 label. Transfer verification stopped.');
  }
  return tokenId;
}

async function quoteAt(context, label, recipient) {
  const registry = await registryFor(context);
  const snapshot = await registry.snapshot();
  const tokenId = await verifiedTokenId(snapshot, label);
  const id = BigInt(tokenId);
  const [owner, expiry, version] = await Promise.all([
    snapshot.ownerOf(id), snapshot.expiries(id), snapshot.registrationVersions(id)
  ]);
  if (!owner || owner.toLowerCase() !== context.account) throw new Error('Only the current owner can transfer this name.');
  if (snapshot.timestamp > expiry) throw new Error('This name has expired. Renew it before transferring.');
  return { account: context.account, contract: context.contract, label, recipient, tokenId, expiry, version };
}

export async function quoteTransfer(label, destination) {
  const session = getWalletSession();
  const context = await validateLocalTransactionContext();
  const bareLabel = validateRegistrationParameters({ label, numYears: 1 }).label;
  const quote = await quoteAt(context, bareLabel, validateTransferRecipient(destination, context.account));
  assertSession(session);
  return Object.freeze(quote);
}

function requireSameQuote(accepted, fresh) {
  if (Object.keys(fresh).some(field => accepted[field] !== fresh[field])) {
    throw new Error('Transfer details changed. Review and confirm the recipient again.');
  }
}

function calldata(record, abi) {
  return abi.selector + addressWord(record.account) + addressWord(record.recipient) + record.tokenId.slice(2);
}

export async function submitTransfer(accepted) {
  const session = getWalletSession();
  const context = await validateLocalTransactionContext();
  return withTransactionLock(context, async () => {
    assertSession(session);
    if (read(context)) throw new PendingTransactionError('A transfer is already pending. Check its status before retrying.');
    await assertNoOtherPendingTransactions(context, session, 'transfer');
    assertSession(session);
    const label = validateRegistrationParameters({ label: accepted.label, numYears: 1 }).label;
    const recipient = validateTransferRecipient(accepted.recipient, context.account);
    const quote = await quoteAt(context, label, recipient);
    requireSameQuote(accepted, quote);
    const abi = await metadata();
    const nonce = await rpc('eth_getTransactionCount', [context.account, 'pending']);
    if (!QUANTITY.test(nonce)) throw new Error('Invalid local account nonce.');
    const tx = { from: context.account, to: context.contract, chainId: CHAIN_ID, nonce,
      value: '0x0', data: calldata(quote, abi) };
    try {
      await rpc('eth_call', [tx, 'latest'], true);
    } catch (error) {
      const data = typeof error.data === 'string' ? error.data : error.data?.data;
      if (typeof data === 'string' && data.toLowerCase().startsWith(abi.invalidReceiver)) {
        throw new Error('The recipient contract does not accept ERC-721 tokens.');
      }
      throw new Error('Safe transfer simulation failed. Check the name’s ownership and expiry. A recipient contract must accept ERC-721 tokens.');
    }
    requireSameQuote(accepted, await quoteAt(context, label, recipient));
    const fresh = await validateWalletTransactionContext(context);
    if (fresh.account !== context.account || fresh.contract !== context.contract) {
      throw new Error('Transfer context changed. Review and confirm the recipient again.');
    }
    assertSession(session);
    const record = { ...fresh, label, recipient, tokenId: quote.tokenId, nonce, hash: null };
    save(record);
    let hash;
    try {
      hash = await session.provider.request({ method: 'eth_sendTransaction', params: [tx] });
    } catch (error) {
      assertSession(session);
      if ([error?.code, error?.data?.originalError?.code].some(code => Number(code) === 4001)) {
        assertPendingRecordUnchanged(read, record);
        localStorage.removeItem(key(context));
        throw new Error('Transfer declined.');
      }
      return { state: 'unknown', label };
    }
    if (typeof hash !== 'string' || !HASH.test(hash)) return { state: 'unknown', label };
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

async function reconcile(record, abi, session, settle = true, budget = createRecoveryBudget(rpc), candidateHash) {
  async function readFinal(snapshot) {
    const tokenId = await verifiedTokenId(snapshot, record.label);
    if (tokenId !== record.tokenId) throw new Error('Saved token ID does not match the name.');
    const id = BigInt(tokenId);
    const [owner, resolved, expiry] = await Promise.all([snapshot.ownerOf(id), snapshot.resolve(record.label), snapshot.expiries(id)]);
    return { owner, resolved, expiry };
  }
  const result = await recoverOperation(budget, record, { ...record, input: calldata(record, abi), value: 0n }, candidateHash, {
    reads: 10,
    async check(result, { request }) {
      if (result.state === 'success') {
        const { genesisOperationSnapshot } = await import('./registration.js');
        return readFinal(await genesisOperationSnapshot(record, result.block, request));
      }
    }
  });
  const { state, hash, receipt } = result;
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
  const topics = [abi.topic, '0x' + addressWord(record.account), '0x' + addressWord(record.recipient), record.tokenId];
  if (state === 'success' && (!Array.isArray(receipt.logs) || !receipt.logs.some(log => log.address?.toLowerCase() === record.contract
    && log.removed !== true && log.data === '0x' && log.topics?.length === topics.length
    && topics.every((topic, index) => log.topics[index]?.toLowerCase() === topic)))) {
    throw new Error('Matching Transfer event missing.');
  }
  const final = state === 'success' ? (record.chainId === '0x1d' ? result.inspection
    : await budget.read(20, async () => readFinal(await (await registryFor(record)).snapshot()))) : undefined;
  if (record.chainId !== '0x1d') await budget.read(8, validateLocalTransactionContext);
  const awaitingFinality = record.chainId !== '0x1d' && !result.reviewState && !await hasLocalFinality(budget.request, record, result.block);
  if (record.chainId !== '0x1d') await recheckRecovery(budget.request, record, result);
  assertSession(session);
  assertPendingRecordUnchanged(read, record);
  if (awaitingFinality) {
    if (bindNonce) save({ ...record, submittedNonce: result.submittedNonce });
    return { ...summary, state: 'finalityPending' };
  }
  if (settle && !result.reviewState) localStorage.removeItem(key(record));
  return { ...summary, ...final };
}

export async function recoverTransfer(hash) {
  const candidateHash = hash === undefined ? undefined : normalizeCandidateHash(hash);
  const session = getWalletSession();
  const context = session.chainId === '0x1d'
    ? await (await import('./registration.js')).validateOperationRecoveryContext(session) : await validateLocalTransactionContext();
  if (candidateHash === undefined && !read(context)) return { state: 'none' };
  return withTransactionLock(context, () => reconcileTransferUnderLock(context, session, true, candidateHash));
}

export async function reconcileTransferUnderLock(context, session, settle = true, candidateHash) {
  assertSession(session);
  const record = read(context);
  if (!record && candidateHash !== undefined) throw new Error('No pending transfer for this wallet.');
  if (!record) return { state: 'none' };
  const budget = createRecoveryBudget(rpc);
  return reconcile(record, await budget.read(0, () => metadata(record)), session, settle, budget, candidateHash);
}
