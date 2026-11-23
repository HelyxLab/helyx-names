// Read-only local registry access. Serve as an ES module over HTTP.
const UINT256_MAX = (1n << 256n) - 1n;
const ZERO_ADDRESS = '0x' + '0'.repeat(40);
const NONEXISTENT_TOKEN = '0x7e273289';
const HASH = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
export const TRANSFER_LOG_RANGE = 1024n;

export async function verifyRegistryRuntime(code, expectedFingerprint, source) {
  if (typeof expectedFingerprint !== 'string' || !/^0x[0-9a-f]{64}$/i.test(expectedFingerprint)) {
    throw new Error('Missing or invalid GL1Names runtime fingerprint.');
  }
  if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(code) || /^0x(?:00)+$/i.test(code)) {
    throw new Error(source + ' has no valid registry bytecode at the configured address.');
  }
  const bytes = Uint8Array.from(code.slice(2).match(/../g), byte => parseInt(byte, 16));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const fingerprint = '0x' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  if (fingerprint !== expectedFingerprint.toLowerCase()) {
    throw new Error(source + ' returned runtime code that does not match the GL1Names build.');
  }
}

function uint(value) {
  if (typeof value !== 'bigint' && !(typeof value === 'number' && Number.isSafeInteger(value))) {
    throw new TypeError('Use a BigInt or safe integer for uint256 values.');
  }
  const number = BigInt(value);
  if (number < 0n || number > UINT256_MAX) throw new RangeError('Value outside uint256 range.');
  return number.toString(16).padStart(64, '0');
}

export function encodeString(value) {
  if (typeof value !== 'string') throw new TypeError('Expected a bare string label.');
  const bytes = new TextEncoder().encode(value);
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return uint(bytes.length) + hex.padEnd(Math.ceil(bytes.length / 32) * 64, '0');
}

function decodeName(value, fullName = false) {
  const invalid = () => new Error('Invalid name returned by the registry.');
  if (typeof value !== 'string' || !/^0x(?:[0-9a-f]{64}){2,5}$/i.test(value)
    || value.slice(2, 66) !== uint(32)) throw invalid();
  const length = BigInt('0x' + value.slice(66, 130));
  if (length === 0n && fullName && value.length === 130) return '';
  if (length < 1n || length > (fullName ? 67n : 63n)) throw invalid();
  const end = 130 + 2 * Number(length);
  if (value.length !== 130 + 64 * Math.ceil(Number(length) / 32) || /[^0]/.test(value.slice(end))) throw invalid();
  const name = String.fromCharCode(...value.slice(130, end).match(/../g).map(byte => parseInt(byte, 16)));
  const label = normalizeName(name);
  if (!label || name !== (fullName ? label + '.gl1' : label)) throw invalid();
  return name;
}

function quantity(value) {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value)) {
    throw new Error('Invalid RPC quantity.');
  }
  return BigInt(value);
}

export class RegistryRpcError extends Error {
  constructor(code, data) {
    super('Registry RPC request failed (code ' + code + ').');
    this.name = 'RegistryRpcError';
    this.code = code;
    this.data = data;
  }
}

export async function isShortNameReserved(snapshot, label) {
  if (label.length >= 3) return false;
  const openingTime = await snapshot.shortNamesReleaseAt();
  return openingTime === 0n || snapshot.timestamp < openingTime;
}

export function normalizeName(label) {
  if (typeof label !== 'string') return '';
  const bare = label.endsWith('.gl1') ? label.slice(0, -4) : label;
  if (!bare || bare.length > 63 || /[^a-z0-9-]/.test(bare) || bare.startsWith('-') || bare.endsWith('-')) return '';
  return bare;
}

export function registryAbiUrl(abiVersion = '5.0') {
  if (!['5.0', '5.1'].includes(abiVersion)) throw new TypeError('Unsupported GL1Names ABI version.');
  return new URL(abiVersion === '5.1' ? './abi/GL1Names.v5.1.json' : './abi/GL1Names.json', import.meta.url);
}

/**
 * Required configuration: address of a locally deployed GL1Names.
 * Methods accept bare labels, matching Solidity. ownerOf returns null only for
 * ERC721NonexistentToken; resolve preserves the zero address returned on-chain.
 * Select abiVersion '5.1' for a matching deployment with reverseResolve(address).
 * Its reverse lookup returns a full .gl1 name or an empty string.
 * Use snapshot() for related reads at the same block, including its timestamp.
 * A token can still have an owner after expiry. Compare expiries(id) with the
 * snapshot timestamp (expired when timestamp > expiry). Zero resolution alone
 * does not establish availability; read available(label) for the grace policy.
 */
export async function createRegistry({
  address,
  rpcUrl = 'http://127.0.0.1:8545',
  expectedChainId = 31337n,
  abiVersion = '5.0',
  abiMetadata,
  provider,
  signal
} = {}) {
  if (typeof address !== 'string' || !/^0x[0-9a-f]{40}$/i.test(address) || address.toLowerCase() === ZERO_ADDRESS) {
    throw new TypeError('Configure a nonzero deployed registry address.');
  }
  const endpoint = provider === undefined ? new URL(rpcUrl) : null;
  if (endpoint && (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password)) {
    throw new TypeError('Use an HTTP RPC URL without embedded credentials.');
  }
  if (!endpoint && typeof provider?.request !== 'function') throw new TypeError('Use a provider with a request method.');
  uint(expectedChainId);
  const expected = BigInt(expectedChainId);
  let requestId = 0;
  function requestSignal() {
    const timeout = AbortSignal.timeout(10000);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
  const metadataUrl = registryAbiUrl(abiVersion);
  if (abiMetadata === undefined) {
    const response = await fetch(metadataUrl, { signal: requestSignal(), credentials: 'omit' });
    if (!response.ok) throw new Error('Registry ABI metadata could not be loaded.');
    abiMetadata = await response.json();
  }
  const { methodIdentifiers, eventIdentifiers, runtimeCodeSha256 } = abiMetadata;
  const transferTopic = eventIdentifiers?.['Transfer(address,address,uint256)'];
  const signatures = {
    available: 'available(string)', rentPrice: 'rentPrice(string,uint256)',
    idOf: 'idOf(string)', ownerOf: 'ownerOf(uint256)', balanceOf: 'balanceOf(address)', nameOf: 'nameOf(uint256)',
    resolve: 'resolve(string)', expiries: 'expiries(uint256)',
    registrationVersions: 'registrationVersions(uint256)', shortNamesReleaseAt: 'shortNamesReleaseAt()'
  };
  if (abiVersion === '5.1') signatures.reverseResolve = 'reverseResolve(address)';
  for (const signature of Object.values(signatures)) {
    if (!/^0x[0-9a-f]{8}$/.test(methodIdentifiers?.[signature])) throw new Error('Invalid registry ABI metadata.');
  }

  async function rpc(method, params, includeRevertData = false) {
    if (!endpoint) {
      const request = requestSignal();
      let onAbort;
      try {
        request.throwIfAborted();
        const timeout = new Promise((_, reject) => {
          onAbort = () => reject(request.reason);
          request.addEventListener('abort', onAbort, { once: true });
        });
        return await Promise.race([timeout, provider.request({ method, params })]);
      } catch (error) {
        if (!request.aborted && Number.isSafeInteger(error?.code)) {
          throw new RegistryRpcError(error.code, includeRevertData ? error.data : undefined);
        }
        throw new Error('Registry RPC unavailable or timed out.');
      } finally {
        request.removeEventListener('abort', onAbort);
      }
    }
    const id = ++requestId;
    let response;
    try {
      response = await fetch(endpoint.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: requestSignal(),
        credentials: 'omit',
        redirect: 'error'
      });
    } catch {
      throw new Error('Registry RPC unavailable or timed out.');
    }
    if (!response.ok) throw Object.assign(new Error('Registry RPC HTTP error ' + response.status + '.'), { status: response.status });
    let payload;
    try { payload = await response.json(); } catch { throw new Error('Invalid registry RPC response.'); }
    if (payload?.jsonrpc !== '2.0' || payload.id !== id) throw new Error('Invalid registry RPC response.');
    if (payload.error) {
      if (!Number.isSafeInteger(payload.error.code)) throw new Error('Invalid registry RPC error.');
      throw new RegistryRpcError(payload.error.code, includeRevertData ? payload.error.data : undefined);
    }
    if (!Object.hasOwn(payload, 'result')) throw new Error('Missing registry RPC result.');
    return payload.result;
  }

  async function verifyChain() {
    if (quantity(await rpc('eth_chainId', [])) !== expected) throw new Error('Unexpected registry chain ID.');
  }

  async function isCanonical({ blockNumber, blockHash }) {
    await verifyChain();
    const block = await rpc('eth_getBlockByNumber', ['0x' + blockNumber.toString(16), false]);
    return block != null && quantity(block.number) === blockNumber && block.hash?.toLowerCase() === blockHash;
  }

  async function deploymentAnchor(transactionHash) {
    if (typeof transactionHash !== 'string' || transactionHash.length !== 66 || !HASH.test(transactionHash)) {
      throw new Error('Configure the registry creation transaction hash before scanning history.');
    }
    await verifyChain();
    const receipt = await rpc('eth_getTransactionReceipt', [transactionHash]);
    if (receipt?.status !== '0x1' || receipt.to !== null || receipt.contractAddress?.toLowerCase() !== address.toLowerCase()
      || receipt.transactionHash?.toLowerCase() !== transactionHash.toLowerCase() || !HASH.test(receipt.blockHash)) {
      throw new Error('The configured registry creation receipt could not be verified.');
    }
    const anchor = { blockNumber: quantity(receipt.blockNumber), blockHash: receipt.blockHash.toLowerCase() };
    if (!await isCanonical(anchor)) throw new Error('The registry deployment block is no longer canonical.');
    return anchor;
  }

  async function incomingTransferIds(account, fromBlock, toBlock) {
    if (!HASH.test(transferTopic) || !ADDRESS.test(account) || account.length !== 42
      || typeof fromBlock !== 'bigint' || typeof toBlock !== 'bigint' || fromBlock < 0n
      || toBlock < fromBlock || toBlock - fromBlock >= TRANSFER_LOG_RANGE) throw new Error('Invalid registry Transfer filter.');
    const recipient = '0x' + account.slice(2).toLowerCase().padStart(64, '0');
    const logs = await rpc('eth_getLogs', [{ address, topics: [transferTopic, null, recipient],
      fromBlock: '0x' + fromBlock.toString(16), toBlock: '0x' + toBlock.toString(16) }]);
    if (!Array.isArray(logs)) throw new Error('Invalid registry log response.');
    if (logs.length > 512) throw new RegistryRpcError(-32005);
    return logs.map(log => {
      if (log?.removed || log?.address?.toLowerCase() !== address.toLowerCase() || log.data !== '0x'
        || log.topics?.length !== 4 || log.topics[0]?.toLowerCase() !== transferTopic || !/^0x0{24}[0-9a-f]{40}$/i.test(log.topics[1])
        || log.topics[2]?.toLowerCase() !== recipient || !HASH.test(log.topics[3]) || !HASH.test(log.blockHash)
        || quantity(log.blockNumber) < fromBlock || quantity(log.blockNumber) > toBlock) {
        throw new Error('Invalid registry Transfer event.');
      }
      return BigInt(log.topics[3]);
    });
  }

  async function snapshot(anchor) {
    await verifyChain();
    const tag = anchor ? '0x' + anchor.blockNumber.toString(16) : 'latest';
    const block = await rpc('eth_getBlockByNumber', [tag, false]);
    if (!block || !/^0x[0-9a-f]{64}$/i.test(block.hash)) throw new Error('Registry block unavailable.');
    const number = quantity(block.number);
    const timestamp = quantity(block.timestamp);
    if (anchor && (number !== anchor.blockNumber || block.hash.toLowerCase() !== anchor.blockHash)) {
      throw new Error('The previous registry snapshot is no longer canonical.');
    }
    // EIP-1898 pins code and calls to the same canonical block, including across reorgs.
    const blockRef = { blockHash: block.hash, requireCanonical: true };
    const code = await rpc('eth_getCode', [address, blockRef]);
    await verifyRegistryRuntime(code, runtimeCodeSha256, 'Registry RPC');
    await verifyChain();

    async function read(method, args) {
      const selector = methodIdentifiers[signatures[method]];
      let encoded;
      if (method === 'shortNamesReleaseAt') encoded = '';
      else if (method === 'balanceOf' || method === 'reverseResolve') {
        if (typeof args[0] !== 'string' || args[0].length !== 42 || !ADDRESS.test(args[0])) {
          throw new Error(method === 'balanceOf' ? 'Invalid balance owner address.' : 'Invalid reverse lookup address.');
        }
        encoded = args[0].slice(2).padStart(64, '0');
      } else if (['nameOf', 'ownerOf', 'expiries', 'registrationVersions'].includes(method)) encoded = uint(args[0]);
      else if (method === 'rentPrice') encoded = uint(64) + uint(args[1]) + encodeString(args[0]);
      else encoded = uint(32) + encodeString(args[0]);
      await verifyChain();
      let result;
      try {
        result = await rpc('eth_call', [{ to: address, data: selector + encoded }, blockRef], method === 'ownerOf');
      } catch (error) {
        const revertData = typeof error.data === 'string' ? error.data : error.data?.data;
        if (method === 'ownerOf' && error instanceof RegistryRpcError
          && typeof revertData === 'string' && revertData.toLowerCase() === NONEXISTENT_TOKEN + uint(args[0])) {
          await verifyChain();
          return null;
        }
        throw error;
      }
      await verifyChain();
      if (method === 'nameOf') return decodeName(result);
      if (method === 'reverseResolve') return decodeName(result, true);
      if (typeof result !== 'string' || !/^0x[0-9a-f]{64}$/i.test(result)) throw new Error('Invalid registry return data.');
      const value = BigInt(result);
      if (method === 'available') {
        if (value > 1n) throw new Error('Invalid registry boolean.');
        return value === 1n;
      }
      if (method === 'ownerOf' || method === 'resolve') {
        if (value >= 1n << 160n) throw new Error('Invalid registry address.');
        return '0x' + result.slice(-40).toLowerCase();
      }
      return value;
    }
    return Object.freeze({
      blockNumber: number, blockHash: block.hash.toLowerCase(), timestamp,
      ...Object.fromEntries(Object.keys(signatures).map(method => [method, (...args) => read(method, args)]))
    });
  }

  // Verify configuration eagerly, then repeat verification for every new snapshot.
  await snapshot();
  return Object.freeze({
    snapshot, isCanonical, deploymentAnchor, incomingTransferIds,
    identity: [expected.toString(), address.toLowerCase(), runtimeCodeSha256.toLowerCase()].join(':'),
    ...Object.fromEntries(Object.keys(signatures).map(method => [
      method, async (...args) => (await snapshot())[method](...args)
    ]))
  });
}
