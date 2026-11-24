import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { registryAbiUrl } from '../src/js/registry.js';

const sourceUrl = new URL('../src/js/transfer.js', import.meta.url);
const source = readFileSync(sourceUrl, 'utf8');
const abi = JSON.parse(readFileSync(new URL('../src/js/abi/GL1Names.json', import.meta.url)));
const address = digit => '0x' + digit.repeat(40);
const hashOf = digit => '0x' + digit.repeat(64);
const [owner, recipient, registryAddress, forwarded] = ['a', 'b', 'c', 'd'].map(address);
const hash = hashOf('1');
const blockHash = hashOf('2');
const position = { blockHash, blockNumber: '0x11', transactionIndex: '0x0' };
// Reference from cast keccak lucas. The high bit checks full uint256 precision.
const tokenWord = '0xb39c69d9bdfcadf79b415157306eba32f393029bfec231cd5c189873801c44ee';
const id = BigInt(tokenWord);
const otherOwnedId = 0x88c59a257436444c67e371f5aeb5139dec00694c5f830065baf3e226411a9f6an; // bravo.gl1
const indexedAddress = value => '0x' + value.slice(2).padStart(64, '0');
const topic = abi.eventIdentifiers['Transfer(address,address,uint256)'];
const selector = abi.methodIdentifiers['safeTransferFrom(address,address,uint256)'];
const input = selector + indexedAddress(owner).slice(2) + indexedAddress(recipient).slice(2) + tokenWord.slice(2);
const exports = ['getWalletSession', 'localRegistry', 'createRegistry', 'validateLocalTransactionContext', 'validateWalletTransactionContext',
  'validateRegistrationParameters', 'localRegistryRpc', 'registryAbiUrl', 'validateTransactionContext',
    'readTransactionSnapshot', 'transactionPreflightRpc', 'validateOperationRecoveryContext'];
const stub = 'data:text/javascript,' + encodeURIComponent(exports
  .map(name => 'export const ' + name + '=globalThis.transferFixture.' + name + ';').join('\n'));
const moduleUrl = 'data:text/javascript,' + encodeURIComponent(source
  .replace(/^import (.+) from '(.+?)';$/gm, (_, bindings, path) =>
    'import ' + bindings + ' from ' + JSON.stringify(['./transaction-coordination.js', './transaction-recovery.js', './vendor/keccak256.js'].includes(path) ? new URL(path, sourceUrl).href : stub) + ';')
  .replace('import.meta.url', JSON.stringify(sourceUrl.href)));

test('local safe transfers, receiver callbacks, and receipt recovery', async t => {
  let state, session, transaction, storage, failure, mined, sends, simulations, locked, successful, receiver;
  const provider = { async request({ method, params: [tx] }) {
    assert.equal(method, 'eth_sendTransaction');
    assert.deepEqual(tx, { from: owner, to: registryAddress, chainId: '0x7a69', nonce: '0x2', value: '0x0', data: input });
    const saved = JSON.parse([...storage.values()][0]);
    assert.equal(saved.hash, null);
    assert.equal(saved.tokenId, tokenWord);
    assert(!Object.hasOwn(saved, 'secret'));
    sends++;
    if (failure === 'declined') throw { code: 4001 };
    transaction = { ...tx, ...position, hash, input: tx.data };
    if (failure === 'unknown') throw new Error('Wallet response interrupted');
    return hash;
  } };
  function reset() {
    state = { owner, expiry: 1000n, now: 1000n, version: 1n, reportedId: id };
    session = { provider, account: owner };
    storage = new Map();
    transaction = null;
    failure = '';
    receiver = 'eoa';
    mined = true;
    successful = true;
    sends = 0;
    simulations = 0;
    locked = false;
  }
  reset();

  const transferLog = (from = owner, to = recipient) => ({
    ...position, transactionHash: hash, address: registryAddress,
    topics: [topic, indexedAddress(from), indexedAddress(to), tokenWord], data: '0x'
  });

  globalThis.transferFixture = {
    registryAbiUrl,
    getWalletSession: () => session,
    localRegistry: { rpcUrl: 'http://127.0.0.1:8545' },
    createRegistry: async () => ({ snapshot: async () => ({
      timestamp: state.now,
      idOf: async label => { assert.equal(label, 'lucas'); return state.reportedId; },
      ownerOf: async tokenId => tokenId === otherOwnedId ? owner
        : mined && transaction && successful ? (receiver === 'forwarding' ? forwarded : recipient) : state.owner,
      resolve: async () => receiver === 'forwarding' ? forwarded : recipient,
      expiries: async () => state.expiry,
      registrationVersions: async () => state.version
    }) }),
    validateLocalTransactionContext: async () => {
      if (failure === 'chain') throw new Error('Wrong chain');
      if (failure === 'runtime') throw new Error('Runtime code mismatch');
      return { account: session.account, contract: registryAddress, chainId: '0x7a69',
        anchorBlockNumber: '0x10', anchorBlockHash: blockHash };
    },
    validateWalletTransactionContext: async context => {
      if (failure === 'identity') throw new Error('Wallet and registry RPC histories differ');
      return context;
    },
    validateRegistrationParameters: ({ label }) => ({ label: label.replace(/\.gl1$/, '') }),
    localRegistryRpc: async (method, params) => {
      switch (method) {
        case 'eth_getTransactionCount': return typeof params[1] === 'object' && mined && transaction ? '0x3' : '0x2';
        case 'eth_call':
          simulations++;
          assert.equal(params[0].from, owner);
          assert.equal(params[0].data, input);
          if (receiver === 'rejecting') {
            throw Object.assign(new Error('Revert'), { data: abi.errorIdentifiers['ERC721InvalidReceiver(address)'] + indexedAddress(recipient).slice(2) });
          }
          if (failure === 'session') session = { ...session, account: forwarded };
          if (failure === 'version') state.version++;
          return '0x';
        case 'eth_getBlockByNumber': return {
          number: params[0] === 'latest' ? '0x12' : params[0],
          hash: ['latest', '0x12'].includes(params[0]) ? hashOf('3') : blockHash, parentHash: blockHash,
          timestamp: '0x' + state.now.toString(16), transactions: mined && transaction ? [transaction] : []
        };
        case 'eth_getTransactionByHash': return transaction;
        case 'eth_getTransactionReceipt':
          if (!mined) return null;
          return { ...position, transactionHash: hash, from: owner, to: registryAddress,
            blockHash: failure === 'canonical' ? hash : blockHash, status: successful ? '0x1' : '0x0',
            logs: [failure === 'event' ? transferLog(owner, forwarded) : transferLog(),
              ...(receiver === 'forwarding' ? [transferLog(recipient, forwarded)] : [])] };
        default: throw new Error('Unexpected mock RPC ' + method);
      }
    }
  };
  Object.assign(globalThis.transferFixture, {
    validateTransactionContext: globalThis.transferFixture.validateLocalTransactionContext,
    validateOperationRecoveryContext: globalThis.transferFixture.validateLocalTransactionContext,
    readTransactionSnapshot: async () => (await globalThis.transferFixture.createRegistry()).snapshot(),
    transactionPreflightRpc: (_, ...args) => globalThis.transferFixture.localRegistryRpc(...args)
  });
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => abi }));
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key)
  } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: {
    async request(key, options, callback) {
      if (locked) return callback(null);
      locked = true;
      try { return await callback({}); } finally { locked = false; }
    }
  } } });

  const api = await import(moduleUrl);
  const quote = value => api.quoteTransfer('lucas.gl1', value ?? recipient);
  for (const kind of ['eoa', 'accepting', 'forwarding']) {
    reset();
    receiver = kind;
    const accepted = await quote();
    assert.equal(accepted.tokenId, tokenWord);
    const result = await api.submitTransfer(accepted);
    assert.equal(result.state, 'success');
    const finalOwner = kind === 'forwarding' ? forwarded : recipient;
    assert.equal(result.owner, finalOwner);
    assert.equal(result.resolved, finalOwner);
    assert.equal(result.expiry, 1000n);
    assert.equal(storage.size, 0);
  }
  reset();
  session.account = forwarded;
  await assert.rejects(quote(), /current owner/);
  reset();
  const originalQuote = await quote();
  state.reportedId = otherOwnedId;
  await assert.rejects(quote(), /token ID does not match/);
  await assert.rejects(api.submitTransfer(originalQuote), /token ID does not match/);
  assert.equal(simulations, 0);
  assert.equal(sends, 0);
  assert.equal(storage.size, 0);

  reset();
  for (const value of ['', '0xab', address('0'), owner]) await assert.rejects(quote(value));
  for (const timestamp of [1001n, 1000n + 30n * 86400n, 1001n + 30n * 86400n]) {
    state.now = timestamp;
    await assert.rejects(quote(), /expired/);
  }
  for (const reason of ['chain', 'runtime', 'session', 'version', 'identity']) {
    reset();
    const accepted = await quote();
    failure = reason;
    await assert.rejects(api.submitTransfer(accepted));
    assert.equal(sends, 0);
  }
  reset();
  receiver = 'rejecting';
  await assert.rejects(api.submitTransfer(await quote()), /does not accept ERC-721/);
  assert.equal(sends, 0);

  reset();
  mined = false;
  const accepted = await quote();
  const competing = await Promise.allSettled([api.submitTransfer(accepted), api.submitTransfer(accepted)]);
  assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(sends, 1);
  await assert.rejects(api.submitTransfer(accepted), /already pending/);
  const reloaded = await import(moduleUrl + '#reload');
  assert.equal((await reloaded.recoverTransfer()).state, 'pending');
  mined = true;
  for (const reason of ['event', 'canonical']) {
    failure = reason;
    await assert.rejects(reloaded.recoverTransfer());
    assert.equal(storage.size, 1);
  }
  failure = '';
  assert.equal((await reloaded.recoverTransfer()).state, 'success');
  assert.equal(sends, 1);
  reset();
  failure = 'unknown';
  assert.equal((await api.submitTransfer(await quote())).state, 'unknown');
  const pendingRecord = [...storage.values()][0];
  assert.equal((await reloaded.recoverTransfer()).state, 'unknown');
  assert.deepEqual([...storage.values()], [pendingRecord]);
  assert.equal(sends, 1);
  reset();
  successful = false;
  assert.equal((await api.submitTransfer(await quote())).state, 'reverted');
  assert.equal(storage.size, 0);
  reset();
  failure = 'declined';
  await assert.rejects(api.submitTransfer(await quote()), /declined/);
  assert.equal(storage.size, 0);
});
