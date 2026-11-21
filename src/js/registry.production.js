export const genesisRegistry = Object.freeze({
  chainId: 29n,
  rpcUrl: 'https://evm.genesisl1.firsttensor.com',
  writesEnabled: false,
  // Reserved for a verified deployment: { address, deploymentTxHash, runtimeCodeSha256 }.
  deployment: null
});

export async function checkGenesisConnection({ rpcUrl = genesisRegistry.rpcUrl,
  signal = AbortSignal.timeout(8000) } = {}) {
  let endpoint;
  try { endpoint = new URL(rpcUrl); } catch { /* Handled by configuration validation below. */ }
  if (endpoint?.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error('Configure a Genesis L1 HTTPS RPC URL without embedded credentials.');
  }

  async function readQuantity(method, id) {
    let payload;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params: [] }),
        credentials: 'omit',
        redirect: 'error',
        signal
      });
      if (!response.ok) throw new Error();
      payload = await response.json();
      signal.throwIfAborted();
    } catch {
      throw new Error(signal.aborted ? 'Genesis L1 RPC check timed out.' : 'Genesis L1 RPC is unavailable.');
    }
    if (payload?.jsonrpc !== '2.0' || payload.id !== id || payload.error
      || typeof payload.result !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(payload.result)) {
      throw new Error('Genesis L1 RPC returned an invalid ' + method + ' response.');
    }
    return BigInt(payload.result);
  }

  const chainId = await readQuantity('eth_chainId', 1);
  if (chainId !== genesisRegistry.chainId) {
    throw new Error('Genesis L1 RPC chain mismatch. Expected chain ' + genesisRegistry.chainId
      + ', received ' + chainId + '.');
  }
  return { chainId, blockNumber: await readQuantity('eth_blockNumber', 2) };
}
