import { genesisRegistry } from './registry.production.js';

// 'local' selects Local Anvil. 'production' selects read-only Genesis L1.
export const walletNetworkMode = 'local';

// Populate only in the isolated private mainnet test copy.
const privateGenesisTestAccounts = Object.freeze([]);

export function privateGenesisTestingEnabled() {
  return walletNetworkMode === 'production' && genesisRegistry.writesEnabled === false
    && globalThis.location?.origin === 'http://127.0.0.1:8766' && globalThis.top === globalThis
    && privateGenesisTestAccounts.length > 0 && privateGenesisTestAccounts.every(account =>
      typeof account === 'string' && /^0x[0-9a-f]{40}$/i.test(account) && !/^0x0{40}$/i.test(account));
}

export function isPrivateGenesisTestAccount(account) {
  return privateGenesisTestingEnabled() && typeof account === 'string'
    && privateGenesisTestAccounts.some(allowed => allowed.toLowerCase() === account.toLowerCase());
}

export function assertPrivateGenesisTestSession(session) {
  if (!privateGenesisTestingEnabled()) throw new Error('Genesis L1 writes are disabled.');
  if (session.chainId !== '0x1d') throw new Error('Select Genesis L1 chain 29 before continuing.');
  if (!isPrivateGenesisTestAccount(session.account) || typeof session.provider?.request !== 'function') {
    throw new Error('Connect an allowlisted Genesis L1 test wallet.');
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
