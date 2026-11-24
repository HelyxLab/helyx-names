import { genesisRegistry } from './registry.production.js';

// 'local' selects Local Anvil. 'production' selects Genesis L1.
export const walletNetworkMode = 'local';

// Populate only in the isolated private mainnet test copy.
const privateGenesisTestAccounts = Object.freeze([]);

function privateGenesisTestingEnabled() {
  return genesisRegistry.writesEnabled === false && globalThis.location?.origin === 'http://127.0.0.1:8766'
    && privateGenesisTestAccounts.length > 0 && privateGenesisTestAccounts.every(account =>
      typeof account === 'string' && /^0x[0-9a-f]{40}$/i.test(account) && !/^0x0{40}$/i.test(account));
}

export function genesisTransactionMode() {
  if (walletNetworkMode !== 'production' || globalThis.top !== globalThis) return null;
  if (globalThis.isSecureContext === true && globalThis.location?.origin === 'https://helyxnames.helyxlab.workers.dev') {
    return genesisRegistry.writesEnabled === true ? 'public' : 'paused';
  }
  return privateGenesisTestingEnabled() ? 'private' : null;
}

export function isGenesisTransactionSession(session, mode = genesisTransactionMode()) {
  const { account, chainId, provider } = session;
  return Boolean(mode && chainId === '0x1d' && typeof account === 'string'
    && /^0x[0-9a-f]{40}$/i.test(account) && !/^0x0{40}$/i.test(account)
    && typeof provider?.request === 'function'
    && (mode !== 'private' || privateGenesisTestAccounts.some(allowed => allowed.toLowerCase() === account.toLowerCase())));
}

export function assertGenesisTransactionSession(session, { recovery = false } = {}) {
  const mode = genesisTransactionMode();
  if (!mode) throw new Error('Genesis L1 writes are disabled.');
  if (mode === 'paused' && !recovery) throw new Error('Genesis L1 transactions are paused. You can still check pending operations.');
  if (session.chainId !== '0x1d') throw new Error('Select Genesis L1 chain 29 before continuing.');
  if (!isGenesisTransactionSession(session, mode)) {
    throw new Error(mode === 'private' ? 'Connect an allowlisted Genesis L1 test wallet.' : 'Connect an authorized Genesis L1 wallet.');
  }
}

// Set the address to your current local deployment. Anvil resets invalidate it.
export const localRegistry = Object.freeze({
  rpcUrl: 'http://127.0.0.1:8545',
  chainId: 31337n,
  // Switch only with a verified deployment built from the matching ABI version.
  abiVersion: '5.0',
  // Anvil development settlement waits for this many canonically linked descendants.
  finalityDescendants: 1,
  address: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
  // Update with the creation receipt hash when replacing the local deployment.
  deploymentTxHash: '0xc1452db012895e90e5456769007b4057ef77738fa6ce1ac10c7630d7a22e752e'
});

export function assertLocalWritesEnabled() {
  if (walletNetworkMode === 'local') return;
  if (walletNetworkMode === 'production' && genesisRegistry.writesEnabled === false) {
    throw new Error('Genesis L1 writes are disabled.');
  }
  throw new Error('Transactions require Local Anvil mode.');
}
