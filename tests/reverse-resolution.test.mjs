import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createRegistry, RegistryRpcError } from '../src/js/registry.js';
import { localRegistry } from '../src/js/registry.local.js';
import { keccak_256 } from '../src/js/vendor/keccak256.js';

const abi = file => JSON.parse(readFileSync(new URL('../src/js/abi/' + file, import.meta.url)));
const legacy = abi('GL1Names.json');
const current = abi('GL1Names.v5.1.json');
const word = value => BigInt(value).toString(16).padStart(64, '0');
const nameResult = name => '0x' + word(32) + word(name.length)
  + Buffer.from(name).toString('hex').padEnd(64 * Math.ceil(name.length / 32), '0');
const digest = input => '0x' + createHash('sha256').update(Buffer.from(input.slice(2), 'hex')).digest('hex');
const account = '0x' + 'aB'.repeat(20);
const updatedAddress = '0x' + 'b'.repeat(40);
const block = { hash: '0x' + 'f'.repeat(64), number: '0x42', timestamp: '0x123' };

test('reverse build metadata contains the public interface and preserves the active Anvil 5.0 fingerprint', () => {
  const identifiers = { function: 'methodIdentifiers', event: 'eventIdentifiers', error: 'errorIdentifiers' };
  for (const { type, name, inputs } of current.abi) {
    if (!Object.hasOwn(identifiers, type)) continue;
    const signature = name + '(' + inputs.map(input => input.type).join(',') + ')';
    const hash = Buffer.from(keccak_256(new TextEncoder().encode(signature))).toString('hex');
    assert.equal(current[identifiers[type]][signature], '0x' + (type === 'event' ? hash : hash.slice(0, 8)));
  }
  assert.equal(current.methodIdentifiers['reverseResolve(address)'], '0x9af8b7aa');
  assert.ok(current.methodIdentifiers['setPrimaryName(string)']);
  assert.ok(current.methodIdentifiers['clearPrimaryName()']);
  assert.ok(current.eventIdentifiers['PrimaryNameSet(address,uint256)']);
  assert.ok(current.eventIdentifiers['PrimaryNameCleared(address)']);
  assert.ok(current.errorIdentifiers['InvalidPrimaryName()']);
  assert.equal(legacy.runtimeCodeSha256, '0x1d974e1d69519f3d35860df07a5b3540f73ab004a01ce0c8300ab0b53ec92ce3');
  assert.match(current.runtimeCodeSha256, /^0x[0-9a-f]{64}$/);
  assert.notEqual(current.runtimeCodeSha256, legacy.runtimeCodeSha256);
});

test('reverse resolution uses the verified registry reader with explicit ABI selection', async t => {
  // Synthetic runtime and RPC responses. Each metadata fixture verifies its own runtime.
  const metadata = {
    'GL1Names.json': { ...legacy, runtimeCodeSha256: digest('0x6001') },
    'GL1Names.v5.1.json': { ...current, runtimeCodeSha256: digest('0x6002') }
  };
  const metadataReads = [];
  const requests = [];
  let response = { result: nameResult('helyx.gl1') };
  let wrongCode = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url);
    const file = target.pathname.split('/').at(-1);
    if (Object.hasOwn(metadata, file)) {
      metadataReads.push(file);
      return { ok: true, json: async () => metadata[file] };
    }
    assert.equal(target.href, localRegistry.rpcUrl + '/');
    const request = JSON.parse(options.body);
    const { method, params, id } = request;
    requests.push(request);
    const ok = result => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id, result }) });
    switch (method) {
      case 'eth_chainId': return ok('0x7a69');
      case 'eth_getBlockByNumber': return ok(block);
      case 'eth_getCode': return ok(!wrongCode && params[0] === updatedAddress ? '0x6002' : '0x6001');
      case 'eth_call': return { ok: true, json: async () => ({ jsonrpc: '2.0', id, ...response }) };
      default: assert.fail('Unexpected RPC method ' + method);
    }
  });

  const options = { address: updatedAddress, abiVersion: '5.1' };
  const registry = await createRegistry(options);
  const snapshot = await registry.snapshot();
  await t.test('snapshot and direct reads encode an address and decode canonical names', async () => {
    assert.equal(await snapshot.reverseResolve(account), 'helyx.gl1');
    assert.deepEqual(requests.find(request => request.method === 'eth_call').params, [
      { to: updatedAddress, data: '0x9af8b7aa' + account.slice(2).padStart(64, '0') },
      { blockHash: block.hash, requireCanonical: true }
    ]);
    const longest = 'x'.repeat(63) + '.gl1';
    response = { result: nameResult(longest) };
    assert.equal(await registry.reverseResolve(account), longest);
    response = { result: nameResult('') };
    assert.equal(await snapshot.reverseResolve('0x' + '0'.repeat(40)), '');
  });

  await t.test('invalid addresses do not issue an eth_call', async () => {
    const before = requests.length;
    for (const invalid of [null, 42n, '0x123', '0x' + 'g'.repeat(40), account + '\n']) {
      await assert.rejects(snapshot.reverseResolve(invalid), /Invalid reverse lookup address/);
    }
    assert.equal(requests.length, before);
  });

  await t.test('invalid names, ABI offsets, lengths and padding fail closed', async () => {
    const encoded = nameResult('helyx.gl1');
    for (const result of [
      '0x', nameResult('helyx'), nameResult('helyx.eth'), nameResult('.gl1'), nameResult('HEL YX.gl1'),
      nameResult('x'.repeat(64) + '.gl1'), '0x' + word(64) + encoded.slice(66),
      nameResult('') + word(0), encoded.slice(0, -1) + '1', encoded.slice(0, -2)
    ]) {
      response = { result };
      await assert.rejects(snapshot.reverseResolve(account), /Invalid name returned/);
    }
  });

  await t.test('RPC errors reject without exposing remote messages or error data', async () => {
    response = { error: { code: -32000, message: 'private fixture details', data: 'private fixture data' } };
    await assert.rejects(snapshot.reverseResolve(account), error => error instanceof RegistryRpcError
      && error.message === 'Registry RPC request failed (code -32000).' && error.data === undefined);
  });

  await t.test('fingerprint mismatch blocks direct reads and legacy bytecode cannot opt in', async () => {
    const count = requests.filter(request => request.method === 'eth_call').length;
    wrongCode = true;
    await assert.rejects(registry.reverseResolve(account), /does not match the GL1Names build/);
    await assert.rejects(createRegistry({ ...options, address: localRegistry.address }), /does not match the GL1Names build/);
    assert.equal(requests.filter(request => request.method === 'eth_call').length, count);
  });

  await t.test('the active Anvil 5.0 configuration still uses legacy metadata and forward reads', async () => {
    const reader = await createRegistry(localRegistry);
    assert.equal(metadataReads.at(-1), 'GL1Names.json');
    assert.equal(reader.reverseResolve, undefined);
    response = { result: '0x' + word(account) };
    assert.equal(await reader.resolve('helyx'), account.toLowerCase());
  });
});
