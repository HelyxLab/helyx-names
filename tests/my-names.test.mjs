import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readMyNames } from '../src/js/my-names.js';
import { createRegistry } from '../src/js/registry.js';

const abi = JSON.parse(readFileSync(new URL('../src/js/abi/GL1Names.json', import.meta.url)));
const methods = abi.methodIdentifiers;
const topic = abi.eventIdentifiers['Transfer(address,address,uint256)'];
const code = '0x6001';
abi.runtimeCodeSha256 = '0x' + createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex');
const address = digit => '0x' + digit.repeat(40);
const registryAddress = address('a');
const account = address('1');
const other = address('2');
const zero = address('0');
const hex = n => '0x' + BigInt(n).toString(16);
const word = n => BigInt(n).toString(16).padStart(64, '0');
const hash = n => '0x' + word(n);
const deploymentTxHash = hash(42);
const deployment = 410n;
const grace = 30n * 86400n;
const id = n => (1n << 200n) + BigInt(n);
const nameData = label => word(label.length) + Buffer.from(label).toString('hex').padEnd(Math.ceil(label.length / 32) * 64, '0');

test('My Names discovers and verifies ownership through the real registry adapter', async t => {
  let head, timestamp, alternateBlocks, events, tokens, logs, ownerChecks, limit, rpcError, onLog, badReceipt;
  const blockHash = height => hash(height + (alternateBlocks.has(height) ? 20000n : 10000n));
  function token(n, label, overrides) {
    tokens.set(id(n), { label, owner: account, expiry: timestamp + 1n, version: 1n, resolved: account, ...overrides });
  }
  function event(height, n, recipient = account, from = zero) {
    events.push({ blockNumber: hex(height), address: registryAddress, data: '0x', blockHash: blockHash(height),
      topics: [topic, hash(from), hash(recipient), hash(id(n))] });
  }

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).endsWith('/abi/GL1Names.json')) return { ok: true, json: async () => abi };
    assert.equal(String(url), 'http://127.0.0.1:8545/');
    const { id: requestId, method, params } = JSON.parse(options.body);
    const respond = value => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id: requestId, ...value }) });
    const result = value => respond({ result: value });
    switch (method) {
      case 'eth_chainId': return result('0x7a69');
      case 'eth_getBlockByNumber': {
        const height = params[0] === 'latest' ? head : BigInt(params[0]);
        return result({ number: hex(height), hash: blockHash(height), timestamp: hex(timestamp) });
      }
      case 'eth_getCode':
        assert.equal(params[0], registryAddress);
        assert.equal(params[1].requireCanonical, true);
        return result(code);
      case 'eth_getTransactionReceipt':
        assert.equal(params[0], deploymentTxHash);
        return result({ status: '0x1', transactionHash: deploymentTxHash, to: null, blockNumber: hex(deployment),
          blockHash: badReceipt ? hash(0) : blockHash(deployment), contractAddress: registryAddress });
      case 'eth_getLogs': {
        const [filter] = params;
        assert.deepEqual(filter.topics, [topic, null, hash(account)]);
        assert.equal(filter.address, registryAddress);
        const start = BigInt(filter.fromBlock), end = BigInt(filter.toBlock);
        assert.ok(start >= deployment && end <= head && end - start < 1024n);
        logs.push([start, end]);
        if (rpcError || end - start + 1n > limit) return respond({ error: { code: rpcError || -32005 } });
        const page = events.filter(log => BigInt(log.blockNumber) >= start && BigInt(log.blockNumber) <= end
          && log.topics[2] === filter.topics[2]);
        onLog?.();
        return result(page);
      }
      case 'eth_call': {
        assert.equal(params[0].to, registryAddress);
        assert.deepEqual(params[1], { blockHash: blockHash(head), requireCanonical: true });
        const { data } = params[0];
        const method = data.slice(0, 10);
        if (method === methods['balanceOf(address)']) {
          assert.equal(data.slice(10), word(account));
          return result(hash([...tokens.values()].filter(token => token.owner === account).length));
        }
        if (method === methods['idOf(string)'] || method === methods['resolve(string)']) {
          const label = Buffer.from(data.slice(138), 'hex').toString().replace(/\0+$/, '');
          assert.equal(data.slice(10), word(32) + nameData(label));
          const [tokenId, token] = [...tokens.entries()].find(([, item]) => item.label === label);
          if (method === methods['idOf(string)']) return result(hash(token.wrongId ?? tokenId));
          return result(hash(token.expiry >= timestamp ? token.resolved : zero));
        }
        const tokenId = BigInt('0x' + data.slice(10));
        const token = tokens.get(tokenId);
        if (method === methods['ownerOf(uint256)']) {
          ownerChecks.push(tokenId);
          return token ? result(hash(token.owner)) : respond({ error: { code: 3, data: '0x7e273289' + word(tokenId) } });
        }
        if (method === methods['nameOf(uint256)']) return result(token.rawName ?? '0x' + word(32) + nameData(token.label));
        if (method === methods['expiries(uint256)']) return result(hash(token.expiry));
        if (method === methods['registrationVersions(uint256)']) return result(hash(token.version));
        return assert.fail('Unexpected registry method ' + method);
      }
      default: return assert.fail('Unexpected RPC ' + method);
    }
  });

  async function load(previous, resume) {
    const registry = await createRegistry({ address: registryAddress });
    return readMyNames(registry, { account, deploymentTxHash, previous, resume });
  }
  async function scenario(name, action) {
    await t.test(name, async () => {
      head = 5000n;
      timestamp = 5_000_000n;
      alternateBlocks = new Set();
      events = [];
      tokens = new Map();
      logs = [];
      ownerChecks = [];
      limit = 1024n;
      badReceipt = false;
      rpcError = onLog = null;
      await action();
    });
  }

  await scenario('verified zero balance skips logs and deployment history', async () => {
    badReceipt = true;
    const state = await load();
    assert.equal(state.balance, 0n);
    assert.equal(state.complete, true);
    assert.deepEqual(logs, []);
  });

  await scenario('deduplicates incoming events, excludes outgoing tokens, and classifies ownership through grace', async () => {
    token(1, 's', { expiry: timestamp });
    token(2, 'ab', { expiry: timestamp - grace });
    token(3, 'expired', { expiry: timestamp - grace - 1n });
    token(4, 'outgoing', { owner: other });
    event(4991n, 4); event(4992n, 4, other, account);
    event(4993n, 1); event(4993n, 1); event(4994n, 2, account, other); event(4995n, 3);
    event(4996n, 5); // A token that no longer exists at the snapshot.
    const state = await load();
    assert.deepEqual([...state.owned], [id(1), id(2), id(3)]);
    assert.equal(new Set(ownerChecks).size, ownerChecks.length);
    assert.equal(state.complete, true);
    assert.deepEqual([...state.details.values()].map(row => [row.label, row.status, row.resolved]), [
      ['s', 'Active', account], ['ab', 'In grace period', zero], ['expired', 'Expired · available for re-registration', zero]
    ]);
    assert.equal(logs.length, 1);
  });

  await scenario('refresh revalidates cached IDs and reads renewal and same-ID re-registration from the latest block', async () => {
    token(1, 'alice'); token(2, 'bob', { expiry: timestamp - grace - 1n });
    event(4900n, 1); event(4950n, 2);
    const before = await load();
    head++;
    timestamp++;
    token(1, 'alice', { expiry: timestamp + 365n * 86400n });
    token(2, 'bob', { version: 2n, resolved: other });
    event(head, 2, zero, account); event(head, 2);
    const after = await load(before);
    assert.equal(after.complete, true);
    assert.equal(after.details.get(id(1)).expiry, timestamp + 365n * 86400n);
    assert.equal(after.details.get(id(2)).version, 2n);
    assert.equal(after.details.get(id(2)).resolved, other);
    assert.equal(logs.length, 1, 'revalidated cache accounts for the new snapshot without another scan');
  });

  await scenario('resumes a bounded scan and marks permanently truncated history incomplete', async () => {
    token(1, 'found'); token(2, 'old'); token(3, 'missing');
    event(5000n, 1); event(900n, 2);
    const before = await load();
    assert.equal(before.owned.size, 1);
    assert.equal(before.canContinue, true);
    assert.equal(logs.length, 4);
    const after = await load(before, true);
    assert.equal(logs[4][1], 904n);
    assert.equal(after.owned.size, 2);
    assert.equal(after.balance, 3n);
    assert.equal(after.complete, false);
    assert.equal(after.canContinue, false);
    assert.match(after.issue, /could not account for every name/);
  });

  await scenario('shrinks a rejected range and preserves the cursor on an RPC error', async () => {
    token(1, 'alice'); event(5000n, 1);
    rpcError = -32000;
    const partial = await load();
    assert.equal(partial.complete, false);
    assert.equal(partial.nextBlock, head);
    assert.match(partial.issue, /could not be read/);
    rpcError = null;
    limit = 512n;
    const after = await load(partial, true);
    assert.equal(after.complete, true);
    assert.deepEqual(logs.map(([from, to]) => to - from + 1n), [1024n, 1024n, 512n]);
  });

  await scenario('rejects an orphaned deployment and discards cached progress on reorg', async () => {
    token(1, 'alice'); event(5000n, 1);
    badReceipt = true;
    const unanchored = await load();
    assert.match(unanchored.issue, /creation receipt could not be verified/);
    assert.equal(unanchored.complete, false);
    assert.deepEqual(logs, []);
    badReceipt = false;
    const before = await load();
    alternateBlocks.add(head);
    token(1, 'alice', { owner: other }); token(2, 'bob');
    events = [];
    event(head, 2);
    const after = await load(before, true);
    assert.deepEqual([...after.owned], [id(2)]);
    assert.equal(after.complete, true);
    assert.notEqual(after.target.blockHash, before.target.blockHash);

    onLog = () => alternateBlocks.delete(head);
    await assert.rejects(load(), /snapshot changed/);
  });

  await scenario('malformed metadata and mismatched IDs remain unavailable without losing ownership', async () => {
    token(1, 'alice', { rawName: '0x' + word(64) + nameData('alice') }); token(2, 'bob', { wrongId: id(3) });
    event(5000n, 1); event(5000n, 2);
    const partial = await load();
    assert.equal(partial.complete, true);
    assert.deepEqual([...partial.details.values()], [null, null]);
    token(1, 'alice'); token(2, 'bob');
    const retry = await load(partial, true);
    assert.deepEqual([...retry.details.values()].map(row => row.label), ['alice', 'bob']);
    assert.equal(logs.length, 1);
  });

  await scenario('loads name details in pages and verifies a 63-character label', async () => {
    const longLabel = 'a'.repeat(63);
    for (let n = 1; n <= 7; n++) {
      token(n, n === 7 ? longLabel : 'name' + n);
      event(5000n, n);
    }
    const first = await load();
    assert.equal(first.complete, true);
    assert.equal(first.owned.size, 7);
    assert.equal(first.details.size, 6);
    const next = await load(first, true);
    assert.equal(next.details.get(id(7)).label, longLabel);
    assert.equal(logs.length, 1);
  });
});
