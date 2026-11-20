import { getWalletSession } from './wallet.js';
import { localRegistry } from './registry.local.js';
import { createRegistry } from './registry.js';
import { validateLocalTransactionContext, validateWalletTransactionContext, validateRegistrationParameters, localRegistryRpc as rpc } from './registration.js';
import { assertNoOtherPendingTransactions, assertPendingRecordUnchanged, pendingOperationKey, withTransactionLock, PendingTransactionError } from './transaction-coordination.js';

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

async function metadata() {
  const response = await fetch(new URL('./abi/GL1Names.json', import.meta.url), {
    credentials: 'omit', signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error('Transfer ABI unavailable.');
  const abi = await response.json();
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
      || record.chainId !== CHAIN_ID || validateTransferRecipient(record.recipient, context.account) !== record.recipient
      || validateRegistrationParameters({ label: record.label, numYears: 1 }).label !== record.label
      || !WORD.test(record.tokenId) || !QUANTITY.test(record.nonce) || !QUANTITY.test(record.anchorBlockNumber)
      || !HASH.test(record.anchorBlockHash) || (record.hash !== null && !HASH.test(record.hash))) throw new Error();
  } catch {
    throw new Error('Invalid saved transfer. Review the pending transaction before retrying.');
  }
  return record;
}

function save(record) {
  localStorage.setItem(key(record), JSON.stringify(record));
}

function registryFor(context) {
  return createRegistry({ address: context.contract, rpcUrl: localRegistry.rpcUrl, expectedChainId: 31337n });
}

async function quoteAt(context, label, recipient) {
  const registry = await registryFor(context);
  const snapshot = await registry.snapshot();
  const id = await snapshot.idOf(label);
  const [owner, expiry, version] = await Promise.all([
    snapshot.ownerOf(id), snapshot.expiries(id), snapshot.registrationVersions(id)
  ]);
  if (!owner || owner.toLowerCase() !== context.account) throw new Error('Only the current owner can transfer this name.');
  if (snapshot.timestamp > expiry) throw new Error('This name has expired. Renew it before transferring.');
  return { account: context.account, contract: context.contract, label, recipient,
    tokenId: '0x' + id.toString(16).padStart(64, '0'), expiry, version };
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

function matchesTransaction(tx, record, abi, hash) {
  return tx?.hash?.toLowerCase() === hash.toLowerCase() && tx.from?.toLowerCase() === record.account
    && tx.to?.toLowerCase() === record.contract && tx.input?.toLowerCase() === calldata(record, abi)
    && QUANTITY.test(tx.nonce) && BigInt(tx.nonce) === BigInt(record.nonce)
    && tx.value === '0x0' && QUANTITY.test(tx.chainId) && BigInt(tx.chainId) === 31337n;
}

async function reconcile(record, abi, session, settle = true) {
  const anchor = await rpc('eth_getBlockByNumber', [record.anchorBlockNumber, false]);
  if (anchor?.hash?.toLowerCase() !== record.anchorBlockHash) throw new Error('Local chain history changed. Review the pending transfer.');
  const topics = [abi.topic, '0x' + addressWord(record.account), '0x' + addressWord(record.recipient), record.tokenId];
  let hash = record.hash;
  let tx = hash ? await rpc('eth_getTransactionByHash', [hash]) : null;
  if (!tx) {
    const logs = await rpc('eth_getLogs', [{ address: record.contract,
      fromBlock: record.anchorBlockNumber, toBlock: 'latest', topics }]);
    if (!Array.isArray(logs)) throw new Error('Invalid transfer history response.');
    for (const candidate of new Set(logs.map(log => log.transactionHash).filter(value => typeof value === 'string' && HASH.test(value)))) {
      const candidateTx = await rpc('eth_getTransactionByHash', [candidate]);
      if (matchesTransaction(candidateTx, record, abi, candidate)) { hash = candidate; tx = candidateTx; break; }
    }
  }
  assertSession(session);
  const summary = { label: record.label, hash };
  if (!tx) return { ...summary, state: 'unknown' };
  if (!matchesTransaction(tx, record, abi, hash)) throw new Error('Transaction differs from the saved transfer.');
  const receipt = await rpc('eth_getTransactionReceipt', [hash]);
  assertSession(session);
  if (!receipt) return { ...summary, state: 'pending' };
  if (!QUANTITY.test(receipt.blockNumber) || !HASH.test(receipt.blockHash)
    || receipt.transactionHash?.toLowerCase() !== hash.toLowerCase()
    || receipt.from?.toLowerCase() !== record.account || receipt.to?.toLowerCase() !== record.contract
    || tx.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase()
    || !['0x0', '0x1'].includes(receipt.status)) throw new Error('Invalid transfer receipt.');
  const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
  if (block?.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) throw new Error('Transfer receipt is not in the canonical chain.');
  const success = receipt.status === '0x1';
  if (success && (!Array.isArray(receipt.logs) || !receipt.logs.some(log => log.address?.toLowerCase() === record.contract
    && log.removed !== true && log.data === '0x' && log.topics?.length === topics.length
    && topics.every((topic, index) => log.topics[index]?.toLowerCase() === topic)))) {
    throw new Error('Matching Transfer event missing.');
  }
  let final;
  if (success) {
    const snapshot = await (await registryFor(record)).snapshot();
    const id = await snapshot.idOf(record.label);
    if (id !== BigInt(record.tokenId)) throw new Error('Saved token ID does not match the name.');
    const [owner, resolved, expiry] = await Promise.all([snapshot.ownerOf(id), snapshot.resolve(record.label), snapshot.expiries(id)]);
    final = { owner, resolved, expiry };
  }
  await validateLocalTransactionContext();
  assertSession(session);
  assertPendingRecordUnchanged(read, record);
  if (settle) localStorage.removeItem(key(record));
  return { ...summary, state: success ? 'success' : 'reverted', ...final };
}

export async function recoverTransfer() {
  const session = getWalletSession();
  const context = await validateLocalTransactionContext();
  if (!read(context)) return { state: 'none' };
  return withTransactionLock(context, () => reconcileTransferUnderLock(context, session));
}

export async function reconcileTransferUnderLock(context, session, settle = true) {
  assertSession(session);
  const record = read(context);
  return record ? reconcile(record, await metadata(), session, settle) : { state: 'none' };
}
