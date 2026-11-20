import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { localRegistry } from '../src/js/registry.local.js';

const url = new URL('../src/js/registration.js', import.meta.url);
const wallet = 'data:text/javascript,export const getWalletSession = () => globalThis.commitmentTestSession;';
const source = readFileSync(url, 'utf8')
  .replace("'./wallet.js'", JSON.stringify(wallet))
  .replace(/from '(\.\/[^']+)'/g, (_, path) => 'from ' + JSON.stringify(new URL(path, url).href))
  .replace('import.meta.url', JSON.stringify(url.href));
let moduleVersion = 0;
const load = () => import('data:text/javascript,' + encodeURIComponent(source) + '#' + ++moduleVersion);
const hash = n => '0x' + n.repeat(64);
const word = n => BigInt(n).toString(16).padStart(64, '0');
const quantity = n => '0x' + BigInt(n).toString(16);
const abi = JSON.parse(readFileSync(new URL('../src/js/abi/GL1Names.json', import.meta.url)));
const code = '0x6001';
abi.runtimeCodeSha256 = '0x' + createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex');
const contract = localRegistry.address.toLowerCase();
const account = '0x' + 'a'.repeat(40);
const commitment = hash('c');
const key = 'helyx.local.registration.v1:0x7a69:' + contract + ':' + account;
const record = { schema: 1, account, chainId: '0x7a69', contract, label: 'lucas', numYears: 1, secret: hash('a'),
  anchorBlockNumber: '0x1', anchorBlockHash: hash('1'), commitTxHash: hash('4'), revealTxHash: null,
  commitment, commitState: 'submitted', commitNonce: '0x0', reveal: null };
const commitBlock = { number: '0x2', hash: hash('2'), timestamp: quantity(1000) };
const accountTopic = '0x' + account.slice(2).padStart(64, '0');
const committed = abi.eventIdentifiers['NameCommitted(address,bytes32,uint256)'];
const cancelled = abi.eventIdentifiers['CommitmentCancelled(address,bytes32)'];
const log = (topic, block, index, data) => ({ address: contract, blockNumber: block.number, blockHash: block.hash,
  logIndex: quantity(index), topics: [topic, accountTopic, commitment], data, transactionHash: record.commitTxHash });
const commitLog = log(committed, commitBlock, 0, '0x' + word(87400));

test('commitment recovery verifies current state before reporting readiness or discarding', async t => {
  const storage = new Map();
  let head, logs, exists, commitStatus, revealStatus, locked, readError;
  globalThis.commitmentTestSession = { account, version: 1, provider: { async request({ method }) {
    if (method === 'eth_accounts') return [account];
    assert.equal(method, 'eth_chainId', 'test must never request a wallet transaction');
    return '0x7a69';
  } } };
  t.after(() => { delete globalThis.commitmentTestSession; });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    locks: { async request(_key, _options, callback) {
      if (locked) return callback(null);
      locked = true;
      try { return await callback({}); } finally { locked = false; }
    } }
  } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem: (k, v) => storage.set(k, v), getItem: k => storage.get(k) ?? null, removeItem: k => storage.delete(k)
  } });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).endsWith('/abi/GL1Names.json')) return { ok: true, json: async () => abi };
    const { id, method, params } = JSON.parse(options.body);
    const response = result => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id, result }) });
    switch (method) {
      case 'eth_chainId': return response('0x7a69');
      case 'eth_getCode': return response(code);
      case 'eth_getBlockByNumber':
        return response(params[0] === '0x1' ? { number: '0x1', hash: hash('1') } : params[0] === '0x2' ? commitBlock : head);
      case 'eth_getTransactionByHash':
        if (params[0] === hash('5') && revealStatus !== null) {
          return response({ hash: hash('5'), from: account, to: contract, chainId: record.chainId, value: '0x1',
            nonce: '0x1', blockHash: head.hash, input: abi.methodIdentifiers['register(string,uint256,bytes32)']
              + word(96) + word(1) + record.secret.slice(2) + word(5) + '6c75636173'.padEnd(64, '0') });
        }
        return response(params[0] === record.commitTxHash ? { hash: record.commitTxHash, from: account, to: contract,
          chainId: record.chainId, value: '0x0', nonce: record.commitNonce, blockHash: commitBlock.hash,
          input: abi.methodIdentifiers['commit(bytes32)'] + commitment.slice(2) } : null);
      case 'eth_getTransactionReceipt':
        if (params[0] === hash('5') && revealStatus) {
          const expires = BigInt(head.timestamp) + 365n * 86400n;
          return response({ transactionHash: hash('5'), from: account, to: contract, blockHash: head.hash,
            blockNumber: head.number, status: revealStatus, logs: [{
              address: contract, topics: [abi.eventIdentifiers['NameRegistered(uint256,string,address,uint256)'],
                '0x' + word(1), accountTopic], data: '0x' + word(64) + word(expires) + word(5) + '6c75636173'.padEnd(64, '0')
            }] });
        }
        return response(params[0] === record.commitTxHash && commitStatus ? {
          transactionHash: record.commitTxHash, from: account, to: contract, blockHash: commitBlock.hash,
          blockNumber: commitBlock.number, status: commitStatus, logs: [commitLog]
        } : null);
      case 'eth_getLogs':
        return response(Array.isArray(params[0].topics[0]) ? logs : params[0].topics[0] === committed ? [commitLog] : []);
      case 'eth_call': {
        const [call, blockRef] = params;
        if (call.data.startsWith(abi.methodIdentifiers['makeCommitment(address,string,uint256,bytes32)'])) return response(commitment);
        if (call.data.startsWith(abi.methodIdentifiers['idOf(string)'])) return response('0x' + word(1));
        if (['ownerOf(uint256)', 'resolve(string)'].some(method => call.data.startsWith(abi.methodIdentifiers[method]))) {
          return response(accountTopic);
        }
        if (call.data.startsWith(abi.methodIdentifiers['expiries(uint256)'])) return response('0x' + word(31537060));
        assert.deepEqual(call, { from: account, to: contract, data: abi.methodIdentifiers['cancelCommitment(bytes32)'] + commitment.slice(2) });
        assert.deepEqual(blockRef, { blockHash: head.hash, requireCanonical: true });
        if (exists && !readError) return response('0x');
        return { ok: true, json: async () => ({ jsonrpc: '2.0', id, error: { code: 3,
          data: readError ? '0x' : abi.errorIdentifiers['InvalidCommitment()'] } }) };
      }
      default: assert.fail('Unexpected RPC ' + method);
    }
  });

  const store = overrides => storage.set(key, JSON.stringify({ ...record, ...overrides }));
  async function scenario(name, callback) {
    await t.test(name, async () => {
      head = { number: '0x3', hash: hash('3'), timestamp: quantity(1060) };
      logs = [commitLog];
      exists = true;
      commitStatus = '0x1';
      revealStatus = null;
      readError = locked = false;
      storage.clear();
      store();
      await callback(await load());
    });
  }

  await scenario('immature, mature and exact expiry boundary remain protected; expired attempts can be discarded', async api => {
    for (const [now, state] of [[1059, 'waiting'], [1060, 'committed'], [87400, 'committed'], [87401, 'expired']]) {
      head.timestamp = quantity(now);
      assert.equal((await api.checkPendingCommitment()).state, state);
      if (state !== 'expired') await assert.rejects(api.discardPendingRegistration(), /still live or unresolved/);
    }
    await api.discardPendingRegistration();
    assert.equal((await api.checkPendingCommitment()).state, 'none');
    await api.preparePendingRegistration({ label: 'next-name', numYears: 1 });
    assert.equal((await api.checkPendingCommitment()).state, 'prepared');
  });
  await scenario('same-block cancellation survives reload and re-commit invalidates stale cleanup', async api => {
    const cancelLog = log(cancelled, commitBlock, 1, '0x');
    logs = [cancelLog, commitLog];
    exists = false;
    assert.equal((await (await load()).checkPendingCommitment()).state, 'cancelled');
    logs.push(log(committed, head, 0, '0x' + word(87460)));
    exists = true;
    assert.equal((await api.checkPendingCommitment()).state, 'waiting');
    await assert.rejects(api.discardPendingRegistration(), /still live or unresolved/);
    logs.push(log(cancelled, head, 1, '0x'));
    exists = false;
    await api.discardPendingRegistration();
    assert.equal(storage.has(key), false);
  });
  await scenario('pending and reverted commits are distinguished across reload', async api => {
    commitStatus = null;
    assert.equal((await api.checkPendingCommitment()).state, 'pending');
    await assert.rejects(api.discardPendingRegistration(), /still live or unresolved/);
    commitStatus = '0x0';
    assert.equal((await (await load()).checkPendingCommitment()).state, 'reverted');
    await api.discardPendingRegistration();
    assert.equal(storage.has(key), false);
  });
  await scenario('ambiguous reveal retains the secret even after the commitment deadline', async api => {
    head.timestamp = quantity(87401);
    store({ reveal: { state: 'uncertain', nonce: '0x1', price: '1' } });
    assert.equal((await (await load()).checkPendingCommitment()).state, 'revealUnknown');
    await assert.rejects(api.discardPendingRegistration(), /may still be submitted/);
    assert.equal(JSON.parse(storage.get(key)).secret, record.secret);
    await assert.rejects(api.preparePendingRegistration({ label: 'next-name', numYears: 1 }), /existing pending registration/);
  });
  await scenario('failed state probes and held Web Locks prevent cleanup', async api => {
    head.timestamp = quantity(87401);
    readError = true;
    await assert.rejects(api.discardPendingRegistration(), /Invalid local registration RPC response/);
    locked = true;
    await assert.rejects(api.discardPendingRegistration(), /another tab/);
    assert.equal(storage.has(key), true);
  });
  await scenario('a mined reveal is recovered on reload and clears only after confirmation', async api => {
    store({ reveal: { state: 'submitted', nonce: '0x1', price: '1' }, revealTxHash: hash('5') });
    revealStatus = '';
    assert.equal((await api.checkPendingCommitment()).state, 'revealPending');
    await assert.rejects(api.discardPendingRegistration(), /may still be submitted/);
    revealStatus = '0x1';
    const progress = await (await load()).checkPendingCommitment();
    assert.equal(progress.state, 'registered');
    assert.equal(progress.resolved, account);
    assert.equal(storage.has(key), false);
  });
});
