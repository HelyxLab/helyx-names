import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { registryAbiUrl } from '../src/js/registry.js';

const sourceUrl = new URL('../src/js/renewal.js', import.meta.url);
const source = readFileSync(sourceUrl, 'utf8');
const abi = JSON.parse(readFileSync(new URL('../src/js/abi/GL1Names.json', import.meta.url)));
const word = n => BigInt(n).toString(16).padStart(64, '0');
const year = 365n * 86400n;
const grace = 30n * 86400n;
const owner = '0x' + 'a'.repeat(40);
const thirdParty = '0x' + 'b'.repeat(40);
const contract = '0x' + 'c'.repeat(40);
const hash = '0x' + 'd'.repeat(64);
const blockHash = '0x' + 'e'.repeat(64);
const selector = abi.methodIdentifiers['renew(string,uint256,uint256)'];
const event = abi.eventIdentifiers['NameRenewed(uint256,string,uint256)'];
const stub = 'data:text/javascript,' + encodeURIComponent(
  ['getWalletSession', 'localRegistry', 'createRegistry', 'validateLocalTransactionContext', 'validateWalletTransactionContext',
    'validateRegistrationParameters', 'localRegistryRpc', 'registryAbiUrl', 'validateTransactionContext',
    'readTransactionSnapshot', 'transactionPreflightRpc', 'validateOperationRecoveryContext'].map(name => 'export const ' + name + '=globalThis.fixture.' + name + ';').join('\n')
);
const moduleSource = source
  .replace(/^import (.+) from '(.+?)';$/gm, (_, bindings, path) =>
    'import ' + bindings + ' from ' + JSON.stringify(['./transaction-coordination.js', './transaction-recovery.js'].includes(path) ? new URL(path, sourceUrl).href : stub) + ';')
  .replace('import.meta.url', JSON.stringify(sourceUrl.href));
const moduleUrl = 'data:text/javascript,' + encodeURIComponent(moduleSource);

test('local renewal quotes, payments, receipts and recovery', async t => {
  let state, session, tx, receipt, sends, fail, mined, locked, storage;
  const position = { blockHash, blockNumber: '0x11', transactionIndex: '0x0' };
  const provider = { async request({ method, params }) {
    assert.equal(method, 'eth_sendTransaction');
    const record = JSON.parse([...storage.values()][0]);
    assert.equal(record.hash, null);
    assert(!Object.hasOwn(record, 'secret'));
    assert.equal(params[0].chainId, '0x7a69');
    assert.equal(params[0].from, session.account);
    assert.equal(params[0].value, '0x' + (state.price * BigInt(record.numYears)).toString(16));
    assert.equal(params[0].data, selector + word(96) + word(record.numYears) + word(state.version)
      + word(5) + '6c75636173'.padEnd(64, '0'));
    sends++;
    tx = { ...params[0], ...position, input: params[0].data, hash };
    if (fail === 'reject') { tx = null; throw { code: 4001 }; }
    if (fail === 'unknown') throw Error('Wallet transport interrupted');
    return hash;
  } };
  function reset(account = owner) {
    state = { owner, now: 1000000n, expiry: 1000000n + year, version: 1n, price: 15n * 10n ** 18n };
    session = { provider, account };
    tx = null; receipt = '0x1'; sends = 0; fail = ''; mined = true; locked = false;
    storage = new Map();
  }
  reset();
  globalThis.fixture = {
    registryAbiUrl,
    getWalletSession: () => session,
    localRegistry: { rpcUrl: 'http://127.0.0.1:8545' },
    createRegistry: async () => ({ snapshot: async () => ({
      timestamp: state.now, idOf: async () => 7n, ownerOf: async () => state.owner,
      expiries: async () => state.expiry, registrationVersions: async () => state.version,
      rentPrice: async (_, years) => state.price * BigInt(years)
    }) }),
    validateLocalTransactionContext: async () => {
      if (fail === 'chain') throw Error('Wrong chain');
      return { account: session.account, contract, chainId: '0x7a69', anchorBlockNumber: '0x10', anchorBlockHash: blockHash };
    },
    validateWalletTransactionContext: async context => {
      if (fail === 'identity') throw Error('Wallet and registry RPC histories differ');
      return context;
    },
    validateRegistrationParameters: ({ label, numYears }) => {
      if (!Number.isInteger(numYears) || numYears < 1 || numYears > 10) throw Error('Invalid duration');
      return { label: label.replace(/\.gl1$/, ''), numYears };
    },
    localRegistryRpc: async (method, params) => {
      switch (method) {
        case 'eth_getTransactionCount': return typeof params[1] === 'object' && mined && tx ? '0x3' : '0x2';
        case 'eth_getBalance': return fail === 'funds' ? '0x0' : '0x1000000000000000000';
        case 'eth_call':
          assert.equal(params[0].from, session.account);
          if (fail === 'simulate') throw Error('Revert');
          if (fail === 'session') session = { ...session };
          return '0x';
        case 'eth_getBlockByNumber': return {
          number: params[0] === 'latest' ? '0x12' : params[0],
          hash: ['latest', '0x12'].includes(params[0]) ? '0x' + '3'.repeat(64) : blockHash, parentHash: blockHash,
          timestamp: '0x' + state.now.toString(16), transactions: mined && tx ? [tx] : []
        };
        case 'eth_getTransactionByHash': return tx;
        case 'eth_getTransactionReceipt': {
          if (!mined) return null;
          const record = JSON.parse([...storage.values()][0]);
          const expiry = BigInt(record.expiry) + BigInt(record.numYears) * year;
          return { ...position, transactionHash: hash, from: session.account, to: contract,
            blockHash: fail === 'canonical' ? hash : blockHash, status: receipt,
            logs: [{ ...position, transactionHash: hash, address: contract, topics: [fail === 'event' ? hash : event, '0x' + word(7)],
              data: '0x' + word(64) + word(expiry) + word(5) + '6c75636173'.padEnd(64, '0') }] };
        }
        default: throw Error('Unexpected mock RPC ' + method);
      }
    }
  };
  Object.assign(globalThis.fixture, {
    validateTransactionContext: globalThis.fixture.validateLocalTransactionContext,
    validateOperationRecoveryContext: globalThis.fixture.validateLocalTransactionContext,
    readTransactionSnapshot: async () => (await globalThis.fixture.createRegistry()).snapshot(),
    transactionPreflightRpc: (_, ...args) => globalThis.fixture.localRegistryRpc(...args)
  });
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => abi }));
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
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
  const quote = (numYears = 1) => api.quoteRenewal({ label: 'lucas.gl1', numYears });

  for (const account of [owner, thirdParty]) {
    reset(account);
    const accepted = await quote();
    assert.equal(accepted.owner, owner);
    assert.equal(accepted.account, account);
    assert.equal((await api.submitRenewal(accepted)).state, 'success');
    assert.equal(storage.size, 0);
  }

  reset();
  await assert.rejects(quote(10), /beyond ten years/);
  for (let years = 1; years <= 9; years++) assert.equal((await quote(years)).numYears, years);
  await assert.rejects(quote(0), /duration/);
  await assert.rejects(quote(11), /duration/);
  state.now = state.expiry;
  assert.equal((await quote(10)).inGrace, false);
  state.now = state.expiry + grace;
  assert.equal((await quote(10)).inGrace, true);
  assert.equal((await api.submitRenewal(await quote(10))).state, 'success');
  state.now++;
  await assert.rejects(quote(), /past its renewal window/);

  for (const field of ['price', 'version', 'expiry']) {
    reset();
    const accepted = await quote();
    state[field]++;
    await assert.rejects(api.submitRenewal(accepted), /quote changed/);
    assert.equal(sends, 0);
  }
  for (const failure of ['funds', 'simulate', 'chain', 'session', 'identity']) {
    reset();
    const accepted = await quote();
    fail = failure;
    await assert.rejects(api.submitRenewal(accepted));
    assert.equal(sends, 0);
  }
  reset();
  const accepted = await quote();
  mined = false;
  const results = await Promise.allSettled([api.submitRenewal(accepted), api.submitRenewal(accepted)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(sends, 1);
  assert.equal((await api.recoverRenewal()).state, 'pending');
  await assert.rejects(api.submitRenewal(accepted), /already pending/);
  mined = true;
  for (const failure of ['event', 'canonical']) {
    fail = failure;
    await assert.rejects(api.recoverRenewal());
    assert.equal(storage.size, 1);
  }
  fail = '';
  const reloaded = await import(moduleUrl + '#reload');
  assert.equal((await reloaded.recoverRenewal()).state, 'success');
  assert.equal(sends, 1);

  reset();
  fail = 'unknown';
  await assert.rejects(api.submitRenewal(await quote()), /unresolved/);
  const unresolved = await reloaded.recoverRenewal();
  assert.equal(unresolved.state, 'unknown');
  assert.match(unresolved.detail, /submitted nonce could not be verified/);
  assert.equal(storage.size, 1);
  assert.equal(sends, 1);
  reset();
  receipt = '0x0';
  assert.equal((await api.submitRenewal(await quote())).state, 'reverted');
  assert.equal(storage.size, 0);
  reset();
  fail = 'reject';
  await assert.rejects(api.submitRenewal(await quote()), /declined/);
  assert.equal(storage.size, 0);
});
