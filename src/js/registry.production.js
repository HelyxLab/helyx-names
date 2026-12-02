const deployment = Object.freeze({
  address: '0x37fC8a647Ef9b366ee9c9181Ca739439c9d292DF',
  deploymentTxHash: '0xe60f9292dd357b416214f3f5f298c27941782fbbfa3b519c5946f46717fc2d8c',
  blockNumber: 14091743n,
  blockHash: '0x8a8b64fc95407b3d42ffdfc48313c06e76677737038f7088062ae8858e6a0eed',
  runtimeCodeSha256: '0x627881a492bcfc5fbdaa06451ddd4850d1a0901dc39d19222ca9e3527c628f4d'
});

const firstTensorRpcUrl = 'https://evm.genesisl1.firsttensor.com';
const vickyRpcUrl = 'https://evm.vicky.gl1infra.online';

export const genesisRegistry = Object.freeze({
  chainId: 29n,
  rpcUrl: vickyRpcUrl,
  walletRpcUrl: 'https://rpc.genesisl1.org',
  writesEnabled: false,
  deployment
});

const fallbackRpcUrls = [firstTensorRpcUrl, 'https://rpc.genesisl1.org'];
const unavailable = 'Genesis L1 RPC is unavailable.';
const timedOut = 'Genesis L1 RPC check timed out.';

class GenesisRpcUnavailableError extends Error {}

async function readRpc(endpoint, method, params, id, signal, includeRevertData = false) {
  let response, payload;
  try {
    signal.throwIfAborted();
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      credentials: 'omit',
      redirect: 'error',
      signal
    });
    if (response.ok) payload = await response.json();
    signal.throwIfAborted();
  } catch {
    throw new GenesisRpcUnavailableError(signal.aborted ? timedOut : unavailable);
  }
  if (!response.ok) {
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      throw new GenesisRpcUnavailableError(response.status === 408 ? timedOut : unavailable);
    }
    throw new Error(unavailable);
  }
  if (payload?.jsonrpc === '2.0' && payload.id === id && payload.error?.code === -32005 && !Object.hasOwn(payload, 'result')) {
    throw new GenesisRpcUnavailableError(unavailable);
  }
  if (payload?.jsonrpc !== '2.0' || payload.id !== id || payload.error
    || !Object.hasOwn(payload, 'result')) {
    const error = new Error('Genesis L1 RPC returned an invalid ' + method + ' response.');
    if (includeRevertData && payload?.jsonrpc === '2.0' && payload.id === id
      && Number.isSafeInteger(payload.error?.code) && !Object.hasOwn(payload, 'result')) {
      error.code = payload.error.code;
      error.data = payload.error.data;
    }
    throw error;
  }
  return payload.result;
}

async function readQuantity(endpoint, method, id, signal) {
  const result = await readRpc(endpoint, method, [], id, signal);
  if (typeof result !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(result)) {
    throw new Error('Genesis L1 RPC returned an invalid ' + method + ' response.');
  }
  return BigInt(result);
}

const settlementMethods = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getTransactionByHash',
  'eth_getTransactionReceipt', 'eth_getTransactionCount', 'eth_getBalance', 'eth_getCode', 'eth_getLogs', 'eth_call']);

export function createGenesisSettlementClients() {
  return [firstTensorRpcUrl, vickyRpcUrl].map(url => {
    const endpoint = new URL(url);
    let id = 0;
    return async (method, params, { signal, includeRevertData = false }) => {
      if (!settlementMethods.has(method)) throw new Error('Unsupported Genesis settlement RPC method.');
      return readRpc(endpoint, method, params, ++id, signal, method === 'eth_call' && includeRevertData);
    };
  });
}

export async function readGenesisSettlementEvidence({ height, transactionHash, budget, timeoutMs }) {
  const { compareGenesisSettlement } = await import('./genesis-verification.js');
  return compareGenesisSettlement({ clients: createGenesisSettlementClients(), height, transactionHash, budget, timeoutMs });
}

export async function checkGenesisConnection({ rpcUrl, signal } = {}) {
  const endpoints = rpcUrl === undefined ? [genesisRegistry.rpcUrl, ...fallbackRpcUrls] : [rpcUrl];
  const deadline = AbortSignal.timeout(8000);
  const overall = signal ? AbortSignal.any([deadline, signal]) : deadline;
  let lastError;
  for (const url of endpoints) {
    if (overall.aborted) throw new Error(timedOut);
    let endpoint;
    try { endpoint = new URL(url); } catch { /* Handled by configuration validation below. */ }
    if (endpoint?.protocol !== 'https:' || endpoint.username || endpoint.password) {
      throw new Error('Configure a Genesis L1 HTTPS RPC URL without embedded credentials.');
    }
    const attempt = endpoints.length === 1 ? overall : AbortSignal.any([overall, AbortSignal.timeout(3000)]);
    try {
      const chainId = await readQuantity(endpoint, 'eth_chainId', 1, attempt);
      if (chainId !== genesisRegistry.chainId) {
        throw new Error('Genesis L1 RPC chain mismatch. Expected chain ' + genesisRegistry.chainId
          + ', received ' + chainId + '.');
      }
      return { chainId, blockNumber: await readQuantity(endpoint, 'eth_blockNumber', 2, attempt) };
    } catch (error) {
      if (overall.aborted) throw new Error(timedOut);
      if (!(error instanceof GenesisRpcUnavailableError)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}
