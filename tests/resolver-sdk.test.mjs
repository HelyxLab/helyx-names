import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const source = new URL('../src/js/', import.meta.url);
const address = '0x' + 'a'.repeat(40);
const contractAddress = '0x' + 'b'.repeat(40);
const rpcUrl = 'https://genesis.example/';
const block = { number: '0x10', hash: '0x' + 'f'.repeat(64), timestamp: '0x100' };
const word = value => BigInt(value).toString(16).padStart(64, '0');
const stringData = value => word(value.length) + Buffer.from(value).toString('hex').padEnd(64 * Math.ceil(value.length / 32), '0');

test('standalone SDK uses Genesis L1 and the existing GL1Names 5.1 interface', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'helyx-resolver-sdk-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, 'abi'));
  for (const file of ['registry.js', 'resolver-sdk.js']) await cp(new URL(file, source), join(folder, file));
  const abi = JSON.parse(await readFile(new URL('abi/GL1Names.v5.1.json', source), 'utf8'));
  // Synthetic runtime paired with the real build's selectors.
  abi.runtimeCodeSha256 = '0x' + createHash('sha256').update(Buffer.from('6001', 'hex')).digest('hex');
  await writeFile(join(folder, 'abi/GL1Names.v5.1.json'), JSON.stringify(abi));
  const { createGl1Resolver } = await import(pathToFileURL(join(folder, 'resolver-sdk.js')).href);
  const selectors = abi.methodIdentifiers;

  function mockRpc({ chainId = '0x1d', code = '0x6001' } = {}) {
    const calls = [];
    const state = { name: 'helyx.gl1', callError: false, resolved: address };
    const provider = { async request({ method, params }) {
      calls.push(method);
      const anchor = { blockHash: block.hash, requireCanonical: true };
      switch (method) {
        case 'eth_chainId': return chainId;
        case 'eth_getBlockByNumber':
          assert.deepEqual(params, ['latest', false]);
          return block;
        case 'eth_getCode':
          assert.deepEqual(params, [contractAddress, anchor]);
          return code;
        case 'eth_call': {
          const [{ to, data }, ref] = params;
          assert.equal(to, contractAddress);
          assert.deepEqual(ref, anchor);
          if (state.callError) throw Object.assign(new Error('Private provider diagnostics'), { code: -32000 });
          if (data === selectors['reverseResolve(address)'] + word(address)) return '0x' + word(32) + stringData(state.name);
          for (const label of ['helyx', 'missing', 'expired']) {
            if (data === selectors['resolve(string)'] + word(32) + stringData(label)) {
              return '0x' + word(label === 'helyx' ? state.resolved : 0n);
            }
          }
          return assert.fail(`Unexpected calldata: ${data}`);
        }
        default: return assert.fail(`Unexpected method: ${method}`);
      }
    } };
    return { calls, state, provider };
  }

  await t.test('HTTP lookups use bundled metadata in Node without a DOM or wallet', async sub => {
    const { provider, state } = mockRpc();
    sub.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(String(url), rpcUrl);
      assert.equal(options.method, 'POST');
      assert.equal(options.credentials, 'omit');
      const { method, params, id } = JSON.parse(options.body);
      const result = await provider.request({ method, params });
      return { ok: true, json: async () => ({ jsonrpc: '2.0', id, result }) };
    });
    assert.equal(typeof globalThis.document, 'undefined');
    const resolver = await createGl1Resolver({ contractAddress, rpcUrl });
    assert.deepEqual(Object.keys(resolver), ['resolveGl1', 'reverseResolveGl1']);
    assert.equal(await resolver.resolveGl1('helyx.gl1'), address);
    assert.equal(await resolver.resolveGl1('helyx'), address);
    assert.equal(await resolver.reverseResolveGl1(address), 'helyx.gl1');
    assert.equal(await resolver.resolveGl1('missing.gl1'), null);
    assert.equal(await resolver.resolveGl1('expired.gl1'), null);
    state.name = '';
    assert.equal(await resolver.reverseResolveGl1(address), null);
  });

  await t.test('provider lookups reject invalid inputs and propagate RPC or decoding errors', async () => {
    const { calls, state, provider } = mockRpc();
    const resolver = await createGl1Resolver({ contractAddress, provider });
    assert.equal(await resolver.reverseResolveGl1(address), 'helyx.gl1');
    const before = calls.length;
    await assert.rejects(resolver.resolveGl1('example.eth'), /valid lowercase/);
    await assert.rejects(resolver.reverseResolveGl1('0x01'), /20-byte EVM address/);
    assert.equal(calls.length, before);
    state.name = 'helyx.eth';
    await assert.rejects(resolver.reverseResolveGl1(address), /Invalid name returned/);
    state.callError = true;
    await assert.rejects(resolver.resolveGl1('helyx'), /RPC request failed/);
  });

  await t.test('configuration rejects invalid addresses, wrong chain IDs, and different bytecode', async () => {
    const { calls, provider } = mockRpc();
    for (const badAddress of ['0x01', '0x' + '0'.repeat(40)]) {
      await assert.rejects(createGl1Resolver({ contractAddress: badAddress, provider }), /nonzero deployed registry address/);
    }
    await assert.rejects(createGl1Resolver({ contractAddress }), /exactly one RPC URL or provider/);
    await assert.rejects(createGl1Resolver({ contractAddress, rpcUrl, provider }), /exactly one RPC URL or provider/);
    assert.deepEqual(calls, []);
    const wrong = mockRpc({ chainId: '0x7a69' });
    await assert.rejects(createGl1Resolver({ contractAddress, provider: wrong.provider }), /Unexpected registry chain ID/);
    assert.deepEqual(wrong.calls, ['eth_chainId']);
    const otherBuild = mockRpc({ code: '0x6002' });
    await assert.rejects(createGl1Resolver({ contractAddress, provider: otherBuild.provider }), /does not match the GL1Names build/);
  });
});
