import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { localRegistry } from '../src/js/registry.local.js';

const src = new URL('../src/js/', import.meta.url);
const abi = JSON.parse(readFileSync(new URL('abi/GL1Names.v5.1.json', src)));
const word = value => BigInt(value).toString(16).padStart(64, '0');
const hash = digit => '0x' + digit.repeat(64);
const contract = localRegistry.address.toLowerCase();
const chainId = '0x7a69';
const account = '0x' + 'a'.repeat(40);
const owner = '0x' + 'b'.repeat(40);
const originalHash = hash('1');
const block = { number: '0x10', hash: hash('2'), timestamp: '0x100', parentHash: hash('0') };
const successor = { number: '0x11', hash: hash('3'), parentHash: block.hash, timestamp: '0x101', transactions: [] };
const tokenId = '0xb39c69d9bdfcadf79b415157306eba32f393029bfec231cd5c189873801c44ee'; // keccak256("lucas")
const setData = '0xab66abd5' + word(32) + word(5) + Buffer.from('lucas').toString('hex').padEnd(64, '0');
const clearData = '0xff669b10';

test('primary name writes use the real local transaction and recovery modules', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'helyx-primary-'));
  const sessions = new Map();
  globalThis.primaryNameTestSessions = sessions;
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
    delete globalThis.primaryNameTestSessions;
  });
  const mockRuntime = '0x6001';
  const metadata = { ...abi, runtimeCodeSha256: '0x' + createHash('sha256').update(Buffer.from(mockRuntime.slice(2), 'hex')).digest('hex') };
  const deploymentTxHash = hash('d');
  async function openTab(name, abiVersion = '5.1') {
    const dir = join(folder, name);
    cpSync(src, dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    const config = join(dir, 'registry.local.js');
    let localConfig = readFileSync(config, 'utf8').replace("abiVersion: '5.0'", "abiVersion: '" + abiVersion + "'");
    if (name === 'genesis') {
      localConfig = localConfig.replace("walletNetworkMode = 'local'", "walletNetworkMode = 'production'")
        .replace('privateGenesisTestAccounts = Object.freeze([])', 'privateGenesisTestAccounts = Object.freeze([' + JSON.stringify(account) + '])');
    }
    writeFileSync(config, localConfig);
    if (name === 'genesis') {
      const config = join(dir, 'registry.production.js');
      writeFileSync(config, readFileSync(config, 'utf8').replace(/^  deployment$/m, '  deployment: ' + JSON.stringify({
        address: contract, deploymentTxHash, runtimeCodeSha256: metadata.runtimeCodeSha256
      })));
    }
    writeFileSync(join(dir, 'wallet.js'),
      'export const getWalletSession = () => globalThis.primaryNameTestSessions.get(' + JSON.stringify(name) + ');');
    const primary = await import(pathToFileURL(join(dir, 'primary-name.js')).href);
    const address = await import(pathToFileURL(join(dir, 'set-address.js')).href);
    return { ...primary, ...address };
  }
  const first = await openTab('first');
  const second = await openTab('second');
  const old = await openTab('legacy', '5.0');
  const genesis = await openTab('genesis');
  const storage = new Map();
  const prompts = [];
  const rpcCalls = [];
  const locks = new Set();
  let receipt, tx, finalized, forward, runtimeCode, send, indexHash, walletRuntime;

  function mockGlobal(name, value) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, name, prior);
      else delete globalThis[name];
    });
  }
  mockGlobal('location', { origin: 'http://127.0.0.1:8766' });
  mockGlobal('top', globalThis);
  mockGlobal('localStorage', {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key)
  });
  mockGlobal('navigator', { locks: { async request(key, options, action) {
    assert.deepEqual(options, { mode: 'exclusive', ifAvailable: true });
    if (locks.has(key)) return action(null);
    locks.add(key);
    try { return await action({}); } finally { locks.delete(key); }
  } } });

  function blockAt(tag, full = false) {
    if (tag === successor.number || (tag === 'latest' && finalized)) return finalized ? successor : null;
    if (tag === 'latest' || tag === block.number) return { ...block, transactions: receipt ? [full ? tx : indexHash ?? tx.hash] : [] };
    return null;
  }
  function sessionFor(tab, sender = account, network = chainId) {
    const provider = { async request({ method, params }) {
      switch (method) {
        case 'eth_accounts': return [sender];
        case 'eth_chainId': return network;
        case 'eth_getBlockByNumber': return blockAt(params[0]);
        case 'eth_getCode': return walletRuntime;
        case 'eth_sendTransaction': {
          assert.ok(locks.has('helyx:tx:31337:' + sender));
          const [transaction] = params;
          const saved = JSON.parse([...storage.values()][0]);
          assert.equal(saved.hash, null);
          assert.equal(saved.account, sender);
          assert.equal(saved.anchorBlockHash, block.hash);
          assert.equal(saved.nonce, transaction.nonce);
          prompts.push(transaction);
          tx = { ...transaction, input: transaction.data, hash: originalHash, blockHash: null, blockNumber: null };
          return send();
        }
        default: assert.fail('Unexpected wallet method ' + method);
      }
    } };
    sessions.set(tab, { provider, account: sender, chainId: network });
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).endsWith('/abi/GL1Names.v5.1.json')) return { ok: true, json: async () => metadata };
    const isGenesis = ['evm.genesisl1.firsttensor.com', 'evm.vicky.gl1infra.online'].includes(url.hostname);
    if (!isGenesis) assert.equal(String(url), localRegistry.rpcUrl + '/');
    const { id, method, params } = JSON.parse(options.body);
    rpcCalls.push({ method, params });
    const ok = result => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id, result }) });
    switch (method) {
      case 'eth_chainId': return ok(isGenesis ? '0x1d' : chainId);
      case 'eth_blockNumber': return ok(successor.number);
      case 'eth_getBlockByNumber': return ok(blockAt(...params));
      case 'eth_getCode': return ok(runtimeCode);
      case 'eth_getTransactionCount': return ok(receipt ? '0x3' : '0x2');
      case 'eth_getTransactionByHash': return ok(tx?.hash === params[0] ? tx : null);
      case 'eth_getTransactionReceipt': return ok(receipt?.transactionHash === params[0] ? receipt : null);
      case 'eth_call': {
        const [{ data }, blockRef] = params;
        assert.deepEqual(blockRef, { blockHash: block.hash, requireCanonical: true });
        assert.equal(data, abi.methodIdentifiers['resolve(string)'] + setData.slice(10));
        return ok('0x' + word(forward));
      }
      default: assert.fail('Unexpected RPC method ' + method);
    }
  });
  function mine({ complete = true, status = '0x1' } = {}) {
    tx = { ...tx, blockHash: block.hash, blockNumber: block.number, transactionIndex: '0x0' };
    const topics = tx.input === clearData
      ? [abi.eventIdentifiers['PrimaryNameCleared(address)'], '0x' + word(account)]
      : [abi.eventIdentifiers['PrimaryNameSet(address,uint256)'], '0x' + word(account), tokenId];
    receipt = { status, from: account, to: contract, transactionHash: tx.hash, transactionIndex: tx.transactionIndex,
      blockHash: block.hash, blockNumber: block.number };
    receipt.logs = status === '0x1' ? [{ address: contract, topics, data: '0x',
      transactionHash: tx.hash, transactionIndex: tx.transactionIndex, blockHash: block.hash, blockNumber: block.number }] : [];
    finalized = complete;
    return tx.hash;
  }
  function record() {
    return JSON.parse([...storage.values()][0]);
  }
  async function scenario(name, callback) {
    await t.test(name, async () => {
      storage.clear();
      prompts.length = rpcCalls.length = 0;
      receipt = tx = indexHash = null;
      finalized = false;
      runtimeCode = walletRuntime = mockRuntime;
      forward = account;
      send = () => originalHash;
      sessionFor('first');
      sessionFor('second');
      await callback();
      assert.equal(locks.size, 0);
    });
  }

  await scenario('Set succeeds for a resolved non-owner with no ownership reads', async () => {
    assert.notEqual(owner, account);
    send = () => mine();
    assert.equal((await first.setPrimaryName('lucas.gl1')).state, 'success');
    assert.deepEqual(prompts, [{ from: account, to: contract, chainId, nonce: '0x2', value: '0x0', data: setData }]);
    const calls = rpcCalls.filter(call => call.method === 'eth_call');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].params[0].data.startsWith(abi.methodIdentifiers['resolve(string)']));
    assert.equal(storage.size, 0);
  });

  await scenario('Clear succeeds on the unconditional event, including with no selection', async () => {
    send = () => mine();
    assert.equal((await first.clearPrimaryName()).state, 'success');
    assert.equal(prompts[0].data, clearData);
    assert.equal(rpcCalls.filter(call => call.method === 'eth_call').length, 0);
    assert.equal(storage.size, 0);
  });

  await scenario('invalid labels, an expired or unregistered name, and another resolver block signing', async () => {
    await assert.rejects(first.setPrimaryName('invalid.eth'), /Invalid .gl1 label/);
    for (const resolved of [owner, '0x' + '0'.repeat(40)]) {
      forward = resolved;
      await assert.rejects(first.setPrimaryName('lucas'), /active .gl1 name that resolves/);
    }
    assert.equal(prompts.length, 0);
    assert.equal(storage.size, 0);
  });

  await scenario('Anvil 5.0 is the default and wrong app or wallet bytecode blocks signing', async () => {
    assert.equal(localRegistry.abiVersion, '5.0');
    await assert.rejects(old.setPrimaryName('lucas'), /configured Local Anvil 5.1/);
    await assert.rejects(old.clearPrimaryName(), /configured Local Anvil 5.1/);
    assert.equal(rpcCalls.length, 0);
    runtimeCode = '0x6002';
    await assert.rejects(first.setPrimaryName('lucas'), /does not match the GL1Names build/);
    runtimeCode = mockRuntime;
    walletRuntime = '0x6002';
    await assert.rejects(first.clearPrimaryName(), /does not match the GL1Names build/);
    assert.equal(storage.size, 0);
    assert.equal(prompts.length, 0);
  });

  await scenario('wallet rejection removes only the rejected request', async () => {
    send = () => { throw { code: 4001 }; };
    assert.equal((await first.clearPrimaryName()).state, 'rejected');
    assert.equal(storage.size, 0);
  });

  await scenario('the cross-tab lock covers the wallet prompt and an uncertain request blocks other writes', async () => {
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    send = () => { entered.resolve(); return response.promise; };
    const request = first.setPrimaryName('lucas');
    await Promise.race([entered.promise, request.then(() => assert.fail('Wallet prompt did not open'))]);
    try {
      await assert.rejects(second.clearPrimaryName(), /another tab/);
      await assert.rejects(second.submitAddressChange({}), /another tab/);
    } finally {
      response.reject(new Error('Wallet timed out'));
      assert.equal((await request).state, 'unknown');
    }
    const saved = record();
    assert.equal(saved.hash, null);
    await assert.rejects(second.clearPrimaryName(), /already pending/);
    await assert.rejects(second.submitAddressChange({}), /saved primary name update is still pending/);
    const candidate = mine();
    assert.equal((await second.recoverPrimaryName(candidate)).state, 'candidateConfirmed');
    assert.deepEqual(record(), saved);
    assert.equal(prompts.length, 1);
  });

  await scenario('a pending wallet hash recovers after reload and waits for local finality', async () => {
    assert.equal((await first.setPrimaryName('lucas')).state, 'pending');
    const saved = record();
    assert.equal(saved.hash, originalHash);
    assert.equal(saved.submittedNonce, '0x2');
    mine({ complete: false });
    assert.equal((await second.recoverPrimaryName()).state, 'finalityPending');
    assert.deepEqual(record(), saved);
    finalized = true;
    assert.equal((await second.recoverPrimaryName()).state, 'success');
    assert.equal(storage.size, 0);
    assert.equal(prompts.length, 1);
  });

  await scenario('a verified same-nonce replacement retains the original wallet hash until settlement', async () => {
    await first.setPrimaryName('lucas');
    const saved = record();
    tx.hash = hash('5');
    const replacement = mine({ complete: false });
    const waiting = await second.recoverPrimaryName();
    assert.equal(waiting.state, 'finalityPending');
    assert.equal(waiting.hash, replacement);
    assert.deepEqual(record(), saved);
    finalized = true;
    const settled = await second.recoverPrimaryName();
    assert.equal(settled.state, 'success');
    assert.equal(settled.hash, replacement);
    assert.equal(storage.size, 0);
    assert.equal(prompts.length, 1);
  });

  await scenario('a requested nonce and legacy flag cannot bind a replacement', async () => {
    let original;
    send = () => { original = tx; tx = null; return originalHash; };
    assert.equal((await first.setPrimaryName('lucas')).state, 'unknown');
    const saved = { ...record(), nonceVerified: true };
    const [key] = storage.keys();
    storage.set(key, JSON.stringify(saved));
    tx = { ...original, hash: hash('5') };
    assert.equal((await second.recoverPrimaryName(mine())).state, 'candidateConfirmed');
    assert.deepEqual(record(), saved);
  });

  for (const [field, value] of Object.entries({ from: owner, to: owner, nonce: '0x4', input: clearData })) {
    await scenario('a wrong transaction ' + field + ' cannot settle a saved intent', async () => {
      await first.setPrimaryName('lucas');
      const saved = record();
      mine();
      tx[field] = value;
      await assert.rejects(second.recoverPrimaryName(), /does not match the saved intent/);
      assert.deepEqual(record(), saved);
    });
  }

  await scenario('bad receipts or missing, wrong, or duplicate events keep the original write pending', async () => {
    await first.clearPrimaryName();
    const saved = record();
    mine();
    receipt.from = owner;
    await assert.rejects(second.recoverPrimaryName(), /Invalid transaction receipt/);
    receipt.from = account;
    indexHash = hash('4');
    await assert.rejects(second.recoverPrimaryName(), /canonical receipt position/);
    indexHash = null;
    const [log] = receipt.logs;
    for (const logs of [[], [{ ...log, topics: [log.topics[0], '0x' + word(owner)] }], [log, log]]) {
      receipt.logs = logs;
      await assert.rejects(second.recoverPrimaryName(), /primary name event missing or ambiguous/);
      assert.deepEqual(record(), saved);
    }
    receipt.logs = [log];
    assert.equal((await second.recoverPrimaryName()).state, 'success');
    assert.equal(storage.size, 0);
  });

  for (const [sender, network] of [[owner, chainId], [account, '0x1d']]) {
    await scenario('a wallet account or network switch keeps the original returned hash', async () => {
      send = () => {
        sessionFor('first', sender, network);
        return originalHash;
      };
      await assert.rejects(first.clearPrimaryName(), /Wallet changed/);
      assert.equal(record().account, account);
      assert.equal(record().hash, originalHash);
      mine();
      assert.equal((await second.recoverPrimaryName()).state, 'success');
      assert.equal(storage.size, 0);
    });
  }
  for (const [label, input] of [['lucas', setData], [null, clearData]]) {
    await scenario('Genesis primary name ' + (label ? 'set' : 'clear') + ' needs the corroborated event', async () => {
      sessionFor('genesis', account, '0x1d');
      const storageKey = ['helyx.genesis', '0x1d', contract, deploymentTxHash, account, 'primaryName'].join(':');
      storage.set(storageKey, JSON.stringify({ account, contract, chainId: '0x1d', deploymentTxHash, label, nonce: '0x2',
        hash: originalHash, anchorBlockNumber: block.number, anchorBlockHash: block.hash }));
      tx = { from: account, to: contract, chainId: '0x1d', nonce: '0x2', hash: originalHash, input, value: '0x0' };
      mine();
      Object.assign(receipt, { gasUsed: '0x8000', contractAddress: null });
      Object.assign(receipt.logs[0], { removed: false, logIndex: '0x0' });
      const logs = receipt.logs;
      receipt.logs = [];
      await assert.rejects(genesis.recoverPrimaryName(), /event missing/);
      assert.ok(storage.has(storageKey));
      receipt.logs = logs;
      const result = await genesis.recoverPrimaryName();
      assert.equal(result.state, 'success');
      assert.equal(storage.size, 0);
      assert.equal(prompts.length, 0);
    });
  }

});
