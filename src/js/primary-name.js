import { getWalletSession } from './wallet.js';
import { assertLocalWritesEnabled, assertPrivateGenesisTestSession, localRegistry, walletNetworkMode } from './registry.local.js';
import { encodeString, normalizeName, registryAbiUrl, verifyRegistryRuntime } from './registry.js';
import { recoveryAbiVersion, validateOperationRecoveryContext, verifyRecoveryAbi, localRegistryRpc as rpc, validateLocalTransactionContext, validateTransactionContext, validateWalletTransactionContext, readTransactionSnapshot, transactionPreflightRpc, walletErrorCodes } from './registration.js';
import { assertNoOtherPendingTransactions, assertPendingRecordUnchanged, pendingOperationKey, saveBeforeSigning, PendingTransactionError, withTransactionLock } from './transaction-coordination.js';
import { createRecoveryBudget, hasLocalFinality, normalizeCandidateHash, recoverOperation, recheckRecovery, replacementProgress } from './transaction-recovery.js';
import { keccak_256 } from './vendor/keccak256.js';

const HASH = /^0x[0-9a-f]{64}$/i;
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const isHash = value => typeof value === 'string' && value.length === 66 && HASH.test(value);
const isQuantity = value => typeof value === 'string' && QUANTITY.test(value);
const key = context => pendingOperationKey('primaryName', context);

function requirePrimaryNameWrites() {
  assertLocalWritesEnabled();
  if (localRegistry.abiVersion !== '5.1') throw new Error('Primary name updates require a configured Local Anvil 5.1 registry.');
}

async function metadata(context) {
  const response = await fetch(registryAbiUrl(recoveryAbiVersion(context)), {
    credentials: 'omit', signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error('Primary name ABI unavailable.');
  const abi = await response.json();
  verifyRecoveryAbi(context, abi);
  const set = abi.methodIdentifiers?.['setPrimaryName(string)'];
  const clear = abi.methodIdentifiers?.['clearPrimaryName()'];
  const setTopic = abi.eventIdentifiers?.['PrimaryNameSet(address,uint256)'];
  const clearTopic = abi.eventIdentifiers?.['PrimaryNameCleared(address)'];
  if (![set, clear].every(value => typeof value === 'string' && /^0x[0-9a-f]{8}$/.test(value))
    || ![setTopic, clearTopic, abi.runtimeCodeSha256].every(isHash)) throw new Error('Invalid primary name ABI.');
  return { set, clear, setTopic, clearTopic, runtimeCodeSha256: abi.runtimeCodeSha256 };
}

function calldata(label, abi) {
  return label === null ? abi.clear : abi.set + '20'.padStart(64, '0') + encodeString(label);
}

function read(context) {
  const raw = localStorage.getItem(key(context));
  if (raw === null) return null;
  let record;
  try {
    if (raw.length > 4096) throw new Error();
    record = JSON.parse(raw);
  } catch {
    throw new Error('Invalid saved primary name update.');
  }
  if (!record || record.account !== context.account || record.contract !== context.contract || record.chainId !== context.chainId
    || (record.label !== null && (!record.label || normalizeName(record.label) !== record.label))
    || !isQuantity(record.nonce) || !isQuantity(record.anchorBlockNumber) || !isHash(record.anchorBlockHash)
    || (record.hash !== null && !isHash(record.hash))
    || (Object.hasOwn(record, 'submittedNonce') && (record.hash === null || !isQuantity(record.submittedNonce)))) {
    throw new Error('Invalid saved primary name update.');
  }
  return record;
}

function save(record) {
  try { localStorage.setItem(key(record), JSON.stringify(record)); } catch {
    throw new Error('Cannot persist primary name update. Check pending status before retrying.');
  }
}

function assertSession(session) {
  if (getWalletSession() !== session) throw new Error('Wallet changed. Return to the original account and check pending status.');
}

export function setPrimaryName(label) {
  return submitPrimaryName(label, false);
}

export function clearPrimaryName() {
  return submitPrimaryName(null, true);
}

async function submitPrimaryName(label, clear) {
  if (walletNetworkMode === 'local') requirePrimaryNameWrites();
  else assertPrivateGenesisTestSession(getWalletSession());
  if (!clear) {
    label = normalizeName(label);
    if (!label) throw new Error('Invalid .gl1 label.');
  }
  const session = getWalletSession();
  const context = await validateTransactionContext();
  return withTransactionLock(context, async () => {
    assertSession(session);
    const requireNoPending = () => {
      if (read(context)) throw new PendingTransactionError('A primary name update is already pending. Check its status before retrying.');
    };
    requireNoPending();
    await assertNoOtherPendingTransactions(context, session, 'primaryName');
    const abi = await metadata(context);
    if (!clear) {
      const snapshot = await readTransactionSnapshot(context);
      // The verified registry returns zero for an unregistered or expired name.
      if (await snapshot.resolve(label) !== context.account) {
        throw new Error('Select an active .gl1 name that resolves to your connected wallet.');
      }
    }
    const nonce = await transactionPreflightRpc(context, 'eth_getTransactionCount', [context.account, 'pending']);
    if (!isQuantity(nonce)) throw new Error('Invalid account nonce.');
    const { assertSigningDeadline, ...signingContext } = await validateWalletTransactionContext(context);
    assertSession(session);
    requireNoPending();
    const record = { ...signingContext, label, nonce, hash: null };
    const transaction = { from: record.account, to: record.contract, chainId: record.chainId,
      nonce, value: '0x0', data: calldata(label, abi) };
    saveBeforeSigning(key(record), record, save, assertSigningDeadline);

    let hash;
    try {
      hash = await session.provider.request({ method: 'eth_sendTransaction', params: [transaction] });
    } catch (error) {
      let rejected = false;
      try { rejected = walletErrorCodes(error).slice(0, 2).includes(4001); } catch { /* Keep malformed responses unresolved. */ }
      if (rejected) {
        assertSession(session);
        assertPendingRecordUnchanged(read, record);
        localStorage.removeItem(key(record));
        return { state: 'rejected', label, hash: null };
      }
      return { state: 'unknown', label, hash: null, detail: 'Check the wallet for the original transaction. Another submission is blocked.' };
    }
    if (!isHash(hash)) return { state: 'unknown', label, hash: null, detail: 'The wallet returned no valid transaction hash.' };
    assertPendingRecordUnchanged(read, record);
    // Save the original wallet hash before checking whether the session changed.
    save({ ...record, hash: hash.toLowerCase() });
    return reconcilePrimaryNameUnderLock(context, session);
  });
}

export async function recoverPrimaryName(hash) {
  const session = getWalletSession();
  if (walletNetworkMode === 'local' && session.chainId !== '0x1d') requirePrimaryNameWrites();
  const context = await validateOperationRecoveryContext(session);
  const candidateHash = hash === undefined ? undefined : normalizeCandidateHash(hash);
  return withTransactionLock(context, () => reconcilePrimaryNameUnderLock(context, session, true, candidateHash));
}

export async function reconcilePrimaryNameUnderLock(context, session, settle = true, candidateHash) {
  assertSession(session);
  const record = read(context);
  if (!record && candidateHash !== undefined) throw new Error('No pending primary name update for this wallet.');
  if (!record) return { state: 'none' };
  if (record.chainId !== '0x1d') requirePrimaryNameWrites();

  const budget = createRecoveryBudget(rpc, record.chainId);
  const { request } = budget;
  const abi = await budget.read(0, () => metadata(record));
  if (record.chainId !== '0x1d') await verifyRegistryRuntime(await request('eth_getCode', [record.contract, 'latest']), abi.runtimeCodeSha256, 'Local RPC');
  const result = await recoverOperation(budget, record, {
    hash: record.hash, submittedNonce: record.submittedNonce, replacementCursor: record.replacementCursor,
    input: calldata(record.label, abi), value: 0n
  }, candidateHash);
  const { state, hash, block, receipt } = result;
  const summary = { label: record.label, hash, state: result.reviewState ?? state, detail: result.detail };
  const bindNonce = settle && result.submittedNonce !== undefined && record.submittedNonce === undefined;
  assertSession(session);
  if (state === 'pending' || state === 'unknown') {
    const progress = settle && replacementProgress(record, result);
    if (candidateHash !== undefined || bindNonce || progress) {
      if (record.chainId !== '0x1d') await recheckRecovery(request, record, result);
      assertSession(session);
      assertPendingRecordUnchanged(read, record);
    }
    if (bindNonce || progress) save({ ...record, ...progress, ...(bindNonce ? { submittedNonce: result.submittedNonce } : {}) });
    return summary;
  }

  if (state === 'success') verifyEvent(record, abi, receipt.logs);
  if (record.chainId !== '0x1d') await budget.read(8, validateLocalTransactionContext);
  const awaitingFinality = record.chainId !== '0x1d' && !result.reviewState && !await hasLocalFinality(request, record, block);
  if (record.chainId !== '0x1d') await recheckRecovery(request, record, result);
  assertSession(session);
  assertPendingRecordUnchanged(read, record);
  if (awaitingFinality) {
    if (bindNonce) save({ ...record, submittedNonce: result.submittedNonce });
    return { ...summary, state: 'finalityPending' };
  }
  if (settle && !result.reviewState) localStorage.removeItem(key(record));
  return summary;
}

function verifyEvent(record, abi, logs) {
  const account = '0x' + record.account.slice(2).padStart(64, '0');
  const topics = record.label === null ? [abi.clearTopic, account] : [abi.setTopic, account,
    '0x' + Array.from(keccak_256(new TextEncoder().encode(record.label)), byte => byte.toString(16).padStart(2, '0')).join('')];
  // GL1Names emits PrimaryNameCleared on every successful clear, including an empty selection.
  if (logs.filter(log => log.address?.toLowerCase() === record.contract
    && log.removed !== true && log.data === '0x' && Array.isArray(log.topics) && log.topics.length === topics.length
    && topics.every((topic, index) => log.topics[index]?.toLowerCase() === topic)).length !== 1) {
    throw new Error('Matching primary name event missing or ambiguous.');
  }
}
