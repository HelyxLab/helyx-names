// Set address to your current local deployment. Anvil resets invalidate it.
// This configuration is independent of the Genesis L1 wallet settings.
// Explicit wallet UI target for this local development frontend.
// Set to 'production' to require Genesis L1; registration stays local-only.
export const walletNetworkMode = 'local';

export const localRegistry = Object.freeze({
  rpcUrl: 'http://127.0.0.1:8545',
  chainId: 31337n,
  address: '0x5FbDB2315678afecb367f032d93F642f64180aa3'
});
