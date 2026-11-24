import { assertGenesisRecoveryDeployment } from './transaction-recovery.js';

const operations = {
  registration: {
    label: 'registration',
    prefix: 'helyx.local.registration.v1:0x7a69:',
    inspect: async (context, session) => (await import('./registration.js')).reconcileRegistrationUnderLock(context, session, false),
    settled: ['none', 'prepared', 'rejected', 'reverted', 'waiting', 'committed', 'expired', 'cancelled', 'inactive',
      'registered', 'revealReverted', 'transactionCancelled', 'revealCancelled']
  },
  address: {
    label: 'address update',
    prefix: 'helyx.local.set-address.v1:',
    inspect: async (context, session) => (await import('./set-address.js')).reconcileAddressUnderLock(context, session, false)
  },
  renewal: {
    label: 'renewal',
    prefix: 'helyx.renewal.31337:',
    inspect: async (context, session) => (await import('./renewal.js')).reconcileRenewalUnderLock(context, session, false)
  },
  transfer: {
    label: 'transfer',
    prefix: 'helyx.transfer.31337:',
    inspect: async (context, session) => (await import('./transfer.js')).reconcileTransferUnderLock(context, session, false)
  },
  primaryName: {
    label: 'primary name update',
    prefix: 'helyx.local.primary-name.v1:0x7a69:',
    inspect: async (context, session) => (await import('./primary-name.js')).reconcilePrimaryNameUnderLock(context, session, false)
  }
};

export class PendingTransactionError extends Error {}

export class TransactionLockBusyError extends Error {
  constructor() {
    super('An operation is in progress for this wallet in this or another tab. Check pending status and try again.');
  }
}

export function pendingOperationKey(operation, context) {
  const { chainId, contract, account } = context;
  if (chainId === '0x1d') {
    const deployment = assertGenesisRecoveryDeployment(context);
    return ['helyx.genesis', '0x1d', deployment.address.toLowerCase(), deployment.deploymentTxHash.toLowerCase(),
      account.toLowerCase(), operation].join(':');
  }
  if (chainId != null && BigInt(chainId) !== 31337n) throw new Error('Unsupported transaction recovery chain.');
  // Retain existing Local Anvil keys so unresolved intents survive the upgrade.
  return operations[operation].prefix + contract + ':' + account;
}

export async function withTransactionLock(context, action) {
  const { chainId, account } = context;
  if (!globalThis.navigator?.locks || typeof navigator.locks.request !== 'function') {
    throw new Error('This browser needs Web Locks for safe wallet transactions.');
  }
  const chain = BigInt(chainId);
  if (!/^0x[0-9a-f]{40}$/i.test(account) || (chain !== 31337n && chainId !== '0x1d')) {
    throw new Error('Transaction coordination requires a valid supported account.');
  }
  if (chainId === '0x1d') assertGenesisRecoveryDeployment(context);
  const key = 'helyx:tx:' + chain + ':' + account.toLowerCase();
  return navigator.locks.request(key, { mode: 'exclusive', ifAvailable: true }, async lock => {
    if (!lock) throw new TransactionLockBusyError();
    return action();
  });
}

export async function assertNoOtherPendingTransactions(context, session, currentOperation) {
  // Verify foreign records without consuming their results. Each operation's
  // own recovery can still report confirmation and refresh its UI.
  for (const [operation, config] of Object.entries(operations)) {
    if (operation === currentOperation) continue;
    let raw;
    try {
      raw = localStorage.getItem(pendingOperationKey(operation, context));
    } catch {
      throw new Error('Browser storage is unavailable. Enable storage before submitting a transaction.');
    }
    if (raw === null) continue;
    if (context.chainId === '0x1d') {
      throw new Error('The saved ' + config.label + ' requires Genesis recovery before submitting.');
    }
    const settled = config.settled ?? ['none', 'success', 'reverted', 'transactionCancelled'];
    try {
      const progress = await config.inspect(context, session);
      if (settled.includes(progress.state)) continue;
    } catch {
      throw new Error('Could not verify the saved ' + config.label + '. Check its pending status before submitting.');
    }
    throw new Error('The saved ' + config.label + ' is still pending or unresolved. Check its status before submitting.');
  }
}

export function assertPendingRecordUnchanged(read, record) {
  if (JSON.stringify(read(record)) !== JSON.stringify(record)) {
    throw new Error('The saved operation changed. Check pending status again.');
  }
}

// Call under the account lock, synchronously, before invoking the wallet.
export function saveBeforeSigning(key, record, save, checkDeadline, { previous = null, afterSave } = {}) {
  if (!checkDeadline) {
    save(record);
    afterSave?.();
    return;
  }
  if (localStorage.getItem(key) !== previous) {
    throw new Error('The saved operation changed. Check pending status again.');
  }
  const pending = JSON.stringify(record);
  checkDeadline();
  save(record);
  afterSave?.();
  try {
    checkDeadline();
  } catch (error) {
    // Only this guard can trigger rollback. The wallet request cannot have
    // started, and the raw comparison preserves intervening changes.
    try {
      if (localStorage.getItem(key) === pending) {
        if (previous === null) localStorage.removeItem(key);
        else localStorage.setItem(key, previous);
      }
    } catch { /* Storage is unavailable. Leave the record for recovery. */ }
    throw error;
  }
}
