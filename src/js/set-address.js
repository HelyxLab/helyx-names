import { getWalletSession } from './wallet.js';
import { normalizeName, registryAbiUrl } from './registry.js';
import { genesisOperationSnapshot, recoveryAbiVersion, validateOperationRecoveryContext, verifyRecoveryAbi, validateLocalTransactionContext, validateTransactionContext, validateWalletTransactionContext, readTransactionSnapshot, transactionPreflightRpc, validateRegistrationParameters, localRegistryRpc as rpc } from './registration.js';
import { assertNoOtherPendingTransactions, assertPendingRecordUnchanged, pendingOperationKey, saveBeforeSigning, withTransactionLock } from './transaction-coordination.js';
import { createRecoveryBudget, hasLocalFinality, normalizeCandidateHash, recoverOperation, recheckRecovery, replacementProgress } from './transaction-recovery.js';

const addressPattern = /^0x[0-9a-f]{40}$/i;
const hashPattern = /^0x[0-9a-f]{64}$/i;
const quantity = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const zero = '0x' + '0'.repeat(40);
const word = value => BigInt(value).toString(16).padStart(64, '0');
const key = context => pendingOperationKey('address', context);

export class PendingAddressChangeError extends Error {}

export function validateResolvedAddress(value, current) {
  if (typeof value !== 'string' || !addressPattern.test(value)) throw new Error('Enter a 20-byte hexadecimal EVM address (0x followed by 40 hex digits).');
  const address = value.toLowerCase();
  if (address === zero) throw new Error('The zero address is not allowed.');
  if (address === current.toLowerCase()) throw new Error('The new address must differ from the current resolved address.');
  return address;
}

async function metadata(context) {
  const response = await fetch(registryAbiUrl(recoveryAbiVersion(context)), { signal: AbortSignal.timeout(10000), credentials: 'omit' });
  if (!response.ok) throw new Error('Address update ABI unavailable.');
  const abi = await response.json();
  verifyRecoveryAbi(context, abi);
  if (!/^0x[0-9a-f]{8}$/.test(abi.methodIdentifiers?.['setAddr(string,address)'])
    || !hashPattern.test(abi.eventIdentifiers?.['AddrChanged(uint256,address)'])) throw new Error('Invalid address update ABI.');
  return abi;
}

function input(record, abi) {
  const hex = Array.from(new TextEncoder().encode(record.label), byte => byte.toString(16).padStart(2, '0')).join('');
  return abi.methodIdentifiers['setAddr(string,address)'] + word(64) + record.address.slice(2).padStart(64, '0')
    + word(record.label.length) + hex.padEnd(Math.ceil(record.label.length / 32) * 64, '0');
}

function read(context) {
  let raw;
  try { raw = localStorage.getItem(key(context)); } catch { throw new Error('Browser storage is unavailable.'); }
  if (raw === null) return null;
  let record;
  try { if (raw.length > 4096) throw new Error(); record = JSON.parse(raw); } catch { throw new Error('Invalid saved address update.'); }
  if (!record || record.account !== context.account || record.contract !== context.contract || record.chainId !== (context.chainId ?? '0x7a69')
    || !record.label || normalizeName(record.label) !== record.label
    || typeof record.address !== 'string' || !addressPattern.test(record.address)
    || typeof record.nonce !== 'string' || !quantity.test(record.nonce)
    || typeof record.anchorBlockNumber !== 'string' || !quantity.test(record.anchorBlockNumber)
    || !hashPattern.test(record.anchorBlockHash) || (record.hash !== null && !hashPattern.test(record.hash))
    || (Object.hasOwn(record, 'submittedNonce') && (record.hash === null
      || typeof record.submittedNonce !== 'string' || !quantity.test(record.submittedNonce)))
    || (Object.hasOwn(record, 'nonceVerified') && (record.nonceVerified !== true || record.hash === null))) {
    throw new Error('Saved address update does not match the wallet and contract.');
  }
  return record;
}

function save(record) {
  try { localStorage.setItem(key(record), JSON.stringify(record)); } catch { throw new Error('Cannot persist address update. Check pending status before retrying.'); }
}

function sameSession(session) {
  if (session !== getWalletSession()) throw new Error('Wallet changed. Return to the original account and check pending status.');
}

export function quoteAddressChange(label, destination) {
  return quoteChange(label, destination);
}

export function quoteClearAddress(label) {
  return quoteChange(label, zero, true);
}

async function quoteChange(label, destination, clearing = false) {
  const session = getWalletSession();
  const quote = await quoteChangeAt(await validateTransactionContext(), label, destination, clearing);
  sameSession(session);
  return quote;
}

async function quoteChangeAt(context, label, destination, clearing) {
  label = validateRegistrationParameters({ label, numYears: 1 }).label;
  const snapshot = await readTransactionSnapshot(context);
  const id = await snapshot.idOf(label);
  const [owner, expiry, resolved] = await Promise.all([snapshot.ownerOf(id), snapshot.expiries(id), snapshot.resolve(label)]);
  if (owner !== context.account) throw new Error('Only the current name owner can change the resolved address.');
  if (snapshot.timestamp > expiry) throw new Error('The name has expired, including its grace period for address changes.');
  if (clearing && resolved === zero) throw new Error('This name has no address to clear.');
  return Object.freeze({ label, address: clearing ? zero : validateResolvedAddress(destination, resolved), current: resolved,
    account: context.account, contract: context.contract });
}

export async function submitAddressChange(accepted) {
  const session = getWalletSession();
  const context = await validateTransactionContext();
  return withTransactionLock(context, async () => {
    sameSession(session);
    if (read(context)) throw new PendingAddressChangeError('An address update is already pending. Check its status before retrying.');
    await assertNoOtherPendingTransactions(context, session, 'address');
    sameSession(session);
    const quote = await quoteChangeAt(context, accepted.label, accepted.address, accepted.address === zero);
    if (Object.keys(quote).some(field => quote[field] !== accepted[field])) throw new Error('Address update details changed. Review the change again.');
    const abi = await metadata(context);
    const nonce = await transactionPreflightRpc(context, 'eth_getTransactionCount', [context.account, 'pending']);
    if (typeof nonce !== 'string' || !quantity.test(nonce)) throw new Error('Invalid account nonce.');
    const intent = { label: quote.label, address: quote.address, nonce, hash: null };
    const tx = { from: context.account, to: context.contract, chainId: context.chainId, nonce, value: '0x0', data: input(intent, abi) };
    await transactionPreflightRpc(context, 'eth_call', [tx, 'latest']);
    const { assertSigningDeadline, ...fresh } = await validateWalletTransactionContext(context);
    sameSession(session);
    const record = { ...(context.chainId === '0x1d' ? fresh : context), ...intent };
    saveBeforeSigning(key(record), record, save, assertSigningDeadline);
    let hash;
    try { hash = await session.provider.request({ method: 'eth_sendTransaction', params: [tx] }); } catch (error) {
      sameSession(session);
      if ([error?.code, error?.data?.originalError?.code].some(code => Number(code) === 4001)) {
        assertPendingRecordUnchanged(read, record);
        localStorage.removeItem(key(context));
        throw new Error('Address update declined.');
      }
      throw new PendingAddressChangeError('Address update submission outcome unknown. Check pending status before retrying.');
    }
    if (typeof hash !== 'string' || !hashPattern.test(hash)) {
      throw new PendingAddressChangeError('Invalid transaction hash. Check pending status before retrying.');
    }
    try {
      assertPendingRecordUnchanged(read, record);
      save({ ...record, hash: hash.toLowerCase() });
      sameSession(session);
      return await reconcileAddressUnderLock(context, session);
    } catch (error) {
      throw new PendingAddressChangeError(error.message);
    }
  });
}

export async function recoverAddressChange(hash) {
  const candidateHash = hash === undefined ? undefined : normalizeCandidateHash(hash);
  const session = getWalletSession();
  const context = await validateOperationRecoveryContext(session);
  if (candidateHash === undefined && !read(context)) return { state: 'none' };
  return withTransactionLock(context, () => reconcileAddressUnderLock(context, session, true, candidateHash));
}

export async function reconcileAddressUnderLock(context, session, settle = true, candidateHash) {
  sameSession(session);
  const record = read(context);
  if (!record && candidateHash !== undefined) throw new Error('No pending address update for this wallet.');
  if (!record) return { state: 'none' };
  const budget = createRecoveryBudget(rpc, record.chainId);
  const abi = await budget.read(0, () => metadata(record));
  async function readFinal(snapshot, receipt) {
    const id = await snapshot.idOf(record.label);
    const topic = abi.eventIdentifiers['AddrChanged(uint256,address)'];
    if (!Array.isArray(receipt.logs) || receipt.logs.filter(log =>
      log.address?.toLowerCase() === record.contract && log.removed !== true && log.topics?.length === 2
      && log.topics[0]?.toLowerCase() === topic && log.topics[1]?.toLowerCase() === '0x' + word(id)
      && log.data?.toLowerCase() === '0x' + record.address.slice(2).padStart(64, '0')).length !== 1) {
      throw new Error('Matching AddrChanged event missing.');
    }
    const [owner, resolved, expiry] = await Promise.all([snapshot.ownerOf(id), snapshot.resolve(record.label), snapshot.expiries(id)]);
    return { owner, resolved, expiry: expiry.toString() };
  }
  const result = await recoverOperation(budget, record, { ...record, input: input(record, abi), value: 0n }, candidateHash, {
    reads: 10,
    async check(result, { request }) {
      if (result.state === 'success') return readFinal(await genesisOperationSnapshot(record, result.block, request), result.receipt);
    }
  });
  const { state, hash, receipt } = result;
  const summary = { label: record.label, hash, state: result.reviewState ?? state, detail: result.detail,
    ...(record.address === zero && { clearing: true }) };
  const bindNonce = settle && result.submittedNonce !== undefined && record.submittedNonce === undefined && !record.nonceVerified;
  sameSession(session);
  if (state === 'pending' || state === 'unknown') {
    const progress = settle && replacementProgress(record, result);
    if (candidateHash !== undefined || bindNonce || progress) {
      if (record.chainId !== '0x1d') await recheckRecovery(budget.request, record, result);
      sameSession(session);
      assertPendingRecordUnchanged(read, record);
    }
    if (bindNonce || progress) save({ ...record, ...progress, ...(bindNonce ? { submittedNonce: result.submittedNonce } : {}) });
    return summary;
  }
  const final = state === 'success' ? (record.chainId === '0x1d' ? result.inspection
    : await budget.read(20, async () => readFinal(await readTransactionSnapshot(context), receipt))) : undefined;
  if (record.chainId !== '0x1d') await budget.read(8, validateLocalTransactionContext);
  const awaitingFinality = record.chainId !== '0x1d' && !result.reviewState && !await hasLocalFinality(budget.request, record, result.block);
  if (record.chainId !== '0x1d') await recheckRecovery(budget.request, record, result);
  sameSession(session);
  assertPendingRecordUnchanged(read, record);
  if (awaitingFinality) {
    if (bindNonce) save({ ...record, submittedNonce: result.submittedNonce });
    return { ...summary, state: 'finalityPending' };
  }
  if (settle && !result.reviewState) localStorage.removeItem(key(context));
  return { ...summary, ...final };
}
