import { createRegistry, normalizeName, registryAbiUrl } from './registry.js';

const zeroAddress = '0x' + '0'.repeat(40);
const abiVersion = '5.1';
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Connect to a deployed GL1Names 5.1 registry on Genesis L1. Lookups return null when unset. */
export async function createGl1Resolver({ contractAddress, rpcUrl, provider } = {}) {
  if ((rpcUrl === undefined) === (provider === undefined)) {
    throw new TypeError('Supply exactly one RPC URL or provider.');
  }
  let endpoint;
  if (rpcUrl !== undefined) {
    const url = new URL(rpcUrl);
    if (url.username || url.password) {
      throw new TypeError('Use an RPC URL without embedded credentials.');
    }
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackHosts.has(url.hostname))) {
      throw new TypeError('Use HTTPS for remote RPC endpoints. HTTP is allowed only for localhost, 127.0.0.1, or [::1].');
    }
    endpoint = url.href;
  }

  // Browsers fetch the existing ABI. Node can also load it from a local checkout.
  let abiMetadata;
  const metadataUrl = registryAbiUrl(abiVersion);
  if (metadataUrl.protocol === 'file:' && globalThis.process?.versions?.node) {
    const { readFile } = await import('node:fs/promises');
    abiMetadata = JSON.parse(await readFile(metadataUrl, 'utf8'));
  }
  const registry = await createRegistry({ address: contractAddress, rpcUrl: endpoint, provider, abiMetadata,
    abiVersion, expectedChainId: 29n });

  return Object.freeze({
    async resolveGl1(name) {
      const label = normalizeName(name);
      if (!label) throw new TypeError('Enter a valid lowercase .gl1 name or bare label.');
      const address = await registry.resolve(label);
      return address === zeroAddress ? null : address;
    },
    async reverseResolveGl1(address) {
      if (typeof address !== 'string' || !/^0x[0-9a-f]{40}$/i.test(address)) {
        throw new TypeError('Enter a 20-byte EVM address.');
      }
      return (await registry.reverseResolve(address)) || null;
    }
  });
}
