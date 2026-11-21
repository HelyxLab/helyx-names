import { genesisRegistry } from './registry.production.js';

// 'local' selects Local Anvil. 'production' selects read-only Genesis L1.
export const walletNetworkMode = 'local';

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
