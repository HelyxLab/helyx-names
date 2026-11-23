import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { localRegistry } from '../src/js/registry.local.js';
import { calculateCommitment } from '../src/js/commitment.js';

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
const key = 'helyx.local.registration.v1:0x7a69:' + contract + ':' + account;
const inputs = { account, chainId: '0x7a69', contract, label: 'lucas', numYears: 1, secret: hash('a') };
const record = { schema: 1, ...inputs,
  anchorBlockNumber: '0x1', anchorBlockHash: hash('1'), commitTxHash: hash('4'), revealTxHash: null,
  commitment: calculateCommitment(inputs), commitState: 'submitted', commitNonce: '0x0', reveal: null };
const commitBlock = { number: '0x2', hash: hash('2'), timestamp: quantity(1000), transactions: [record.commitTxHash] };
const position = block => ({ blockNumber: block.number, blockHash: block.hash, transactionIndex: '0x0' });
const accountTopic = '0x' + account.slice(2).padStart(64, '0');
const committed = abi.eventIdentifiers['NameCommitted(address,bytes32,uint256)'];
const cancelled = abi.eventIdentifiers['CommitmentCancelled(address,bytes32)'];
const log = (topic, block, index, data) => ({ address: contract, ...position(block),
  logIndex: quantity(index), topics: [topic, accountTopic, record.commitment], data, transactionHash: record.commitTxHash });
const commitLog = log(committed, commitBlock, 0, '0x' + word(87400));

test('commitment recovery verifies current state before reporting readiness or discarding', async t => {
  const storage = new Map();
  const rpcBodies = [];
  let head, previous, logs, exists, commitStatus, revealStatus, revealBlock, locked, readError, annualPrice, walletRequest, priceAfterBalance, walletError;
  let minedCommitment;
  globalThis.commitmentTestSession = { account, version: 1, provider: { async request({ method, params }) {
    if (method === 'eth_accounts') return [account];
    if (method === 'eth_chainId') return '0x7a69';
    if (method === 'eth_getBlockByNumber') return head;
    if (method === 'eth_getCode') return code;
    assert.equal(method, 'eth_sendTransaction');
    walletRequest = params[0];
    throw walletError(params[0]);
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
    rpcBodies.push(options.body);
    const { id, method, params } = JSON.parse(options.body);
    const response = result => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id, result }) });
    switch (method) {
      case 'eth_chainId': return response('0x7a69');
      case 'eth_getTransactionCount': return response(typeof params[1] === 'object' && !commitStatus ? '0x0' : '0x1');
      case 'eth_getBalance':
        annualPrice = priceAfterBalance ?? annualPrice;
        return response('0x1000');
      case 'eth_getCode': return response(code);
      case 'eth_getBlockByNumber': {
        const block = params[0] === '0x1' ? { number: '0x1', hash: hash('1') }
          : params[0] === '0x2' ? commitBlock : params[0] === 'latest' || params[0] === head.number ? head : previous.get(params[0]) ?? null;
        return response(revealStatus && block?.hash === revealBlock.hash ? { ...block, transactions: [hash('5')] } : block);
      }
      case 'eth_getTransactionByHash':
        if (params[0] === hash('5') && revealStatus !== null) {
          return response({ hash: hash('5'), from: account, to: contract, chainId: record.chainId, value: '0x1',
            nonce: '0x1', ...position(revealBlock), input: abi.methodIdentifiers['register(string,uint256,bytes32)']
              + word(96) + word(1) + record.secret.slice(2) + word(5) + '6c75636173'.padEnd(64, '0') });
        }
        return response(params[0] === record.commitTxHash ? { hash: record.commitTxHash, from: account, to: contract,
          chainId: record.chainId, value: '0x0', nonce: record.commitNonce, ...position(commitBlock),
          input: abi.methodIdentifiers['commit(bytes32)'] + minedCommitment.slice(2) } : null);
      case 'eth_getTransactionReceipt':
        if (params[0] === hash('5') && revealStatus) {
          const expires = BigInt(revealBlock.timestamp) + 365n * 86400n;
          return response({ transactionHash: hash('5'), from: account, to: contract, ...position(revealBlock),
            status: revealStatus, logs: [{
              ...position(revealBlock), transactionHash: hash('5'), address: contract,
              topics: [abi.eventIdentifiers['NameRegistered(uint256,string,address,uint256)'],
                '0x' + word(1), accountTopic], data: '0x' + word(64) + word(expires) + word(5) + '6c75636173'.padEnd(64, '0')
            }] });
        }
        return response(params[0] === record.commitTxHash && commitStatus ? {
          transactionHash: record.commitTxHash, from: account, to: contract, ...position(commitBlock), status: commitStatus,
          logs: [{ ...commitLog, topics: [committed, accountTopic, minedCommitment] }]
        } : null);
      case 'eth_getLogs': {
        const [{ fromBlock, toBlock, blockHash }] = params;
        if (blockHash) return response(logs.filter(log => log.blockHash === blockHash));
        return response(logs.filter(log => BigInt(log.blockNumber) >= BigInt(fromBlock) && BigInt(log.blockNumber) <= BigInt(toBlock)));
      }
      case 'eth_call': {
        const [call, blockRef] = params;
        if (call.data.startsWith(abi.methodIdentifiers['idOf(string)'])) return response('0x' + word(1));
        if (call.data.startsWith(abi.methodIdentifiers['available(string)'])) return response('0x' + word(1));
        if (call.data.startsWith(abi.methodIdentifiers['rentPrice(string,uint256)'])) {
          return response('0x' + word(annualPrice * BigInt('0x' + call.data.slice(74, 138))));
        }
        if (['ownerOf(uint256)', 'resolve(string)'].some(method => call.data.startsWith(abi.methodIdentifiers[method]))) {
          return response(accountTopic);
        }
        if (call.data.startsWith(abi.methodIdentifiers['expiries(uint256)'])) return response('0x' + word(31537060));
        assert.deepEqual(call, { from: account, to: contract, data: abi.methodIdentifiers['cancelCommitment(bytes32)'] + minedCommitment.slice(2) });
        assert.deepEqual(blockRef, { blockHash: head.hash, requireCanonical: true });
        if (exists && !readError) return response('0x');
        return { ok: true, json: async () => ({ jsonrpc: '2.0', id, error: { code: 3,
          data: readError ? '0x' : abi.errorIdentifiers['InvalidCommitment()'] } }) };
      }
      default: assert.fail('Unexpected RPC ' + method);
    }
  });

  const store = overrides => storage.set(key, JSON.stringify({ ...record, ...overrides }));
  function advanceHead(digit, timestamp) {
    previous.set(head.number, head);
    head = { number: quantity(BigInt(head.number) + 1n), hash: hash(digit), parentHash: head.hash, timestamp: quantity(timestamp) };
  }
  async function scenario(name, callback) {
    await t.test(name, async scenarioContext => {
      head = { number: '0x3', hash: hash('3'), parentHash: commitBlock.hash, timestamp: quantity(1060) };
      previous = new Map();
      logs = [commitLog];
      minedCommitment = record.commitment;
      exists = true;
      commitStatus = '0x1';
      revealStatus = null;
      revealBlock = head;
      readError = locked = false;
      annualPrice = 7n;
      walletRequest = priceAfterBalance = null;
      walletError = () => ({ code: 4001 });
      rpcBodies.length = 0;
      storage.clear();
      store();
      await callback(await load(), scenarioContext);
    });
  }

  await scenario('immature, mature and exact expiry boundary remain protected; expired attempts can be discarded', async api => {
    for (const [now, state] of [[1059, 'waiting'], [1060, 'committed'], [87400, 'committed'], [87401, 'finalityPending']]) {
      head.timestamp = quantity(now);
      assert.equal((await api.checkPendingCommitment()).state, state);
      if (state !== 'expired') await assert.rejects(api.discardPendingRegistration(), /still live or unresolved/);
    }
    advanceHead('6', 87402);
    assert.equal((await api.checkPendingCommitment()).state, 'expired');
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
    head = { ...head, hash: hash('6') }; // Replace the checkpoint block after the same-block cancellation.
    logs.push(log(committed, head, 0, '0x' + word(87460)));
    exists = true;
    assert.equal((await api.checkPendingCommitment()).state, 'finalityPending');
    await assert.rejects(api.discardPendingRegistration(), /still live or unresolved/);
    advanceHead('7', 1061);
    logs.push(log(cancelled, head, 0, '0x'));
    exists = false;
    assert.equal((await api.checkPendingCommitment()).state, 'finalityPending');
    await assert.rejects(api.discardPendingRegistration(), /still live or unresolved/);
    advanceHead('8', 1062);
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
  await scenario('a digest mismatch preserves both a hashless Commit and a pending Reveal', async api => {
    const signingAnchor = { anchorBlockNumber: head.number, anchorBlockHash: head.hash };
    for (const overrides of [
      { commitTxHash: null, commitState: 'uncertain', commitment: hash('f') },
      { secret: hash('b'), reveal: { state: 'uncertain', nonce: '0x1', price: '1', anchor: signingAnchor } }
    ]) {
      store(overrides);
      const saved = storage.get(key);
      await assert.rejects(api.checkPendingCommitment(), /Stored commitment does not match/);
      if (overrides.reveal) await assert.rejects(api.verifyRevealTransaction(hash('c')), /Stored commitment does not match/);
      else await assert.rejects(api.discardPendingRegistration(), /Stored commitment does not match/);
      assert.equal(storage.get(key), saved);
      assert.equal(walletRequest, null);
    }
  });
  await scenario('a local hashing failure preserves the record and never opens the wallet', async api => {
    const saved = storage.get(key);
    const encoder = globalThis.TextEncoder;
    try {
      globalThis.TextEncoder = class { constructor() { throw new Error('Local encoder unavailable'); } };
      await assert.rejects(api.checkPendingCommitment(), /Local encoder unavailable/);
      assert.equal(storage.get(key), saved);
      storage.delete(key);
      await assert.rejects(api.submitCommitment({ label: 'lucas', numYears: 1 }), /Local encoder unavailable/);
      assert.equal(JSON.parse(storage.get(key)).commitState, 'prepared');
      assert.equal(walletRequest, null);
    } finally {
      globalThis.TextEncoder = encoder;
    }
  });
  await scenario('ambiguous reveal retains the secret even after the commitment deadline', async api => {
    head.timestamp = quantity(87401);
    store({ reveal: { state: 'uncertain', nonce: '0x1', price: '1',
      anchor: { anchorBlockNumber: head.number, anchorBlockHash: head.hash } } });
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
    store({ reveal: { state: 'submitted', nonce: '0x1', price: '1',
      anchor: { anchorBlockNumber: head.number, anchorBlockHash: head.hash } }, revealTxHash: hash('5') });
    revealStatus = '';
    assert.equal((await api.checkPendingCommitment()).state, 'revealPending');
    await assert.rejects(api.discardPendingRegistration(), /may still be submitted/);
    revealStatus = '0x1';
    assert.equal((await api.checkPendingCommitment()).state, 'revealFinalityPending');
    assert.equal(JSON.parse(storage.get(key)).secret, record.secret);
    advanceHead('6', 1061);
    const progress = await (await load()).checkPendingCommitment();
    assert.equal(progress.state, 'registered');
    assert.equal(progress.resolved, account);
    assert.equal(storage.has(key), false);
  });
  await scenario('an old reveal without a signing anchor remains unresolved', async api => {
    store({ reveal: { state: 'submitted', nonce: '0x1', price: '1' }, revealTxHash: hash('5') });
    revealStatus = '0x1';
    const progress = await api.checkPendingCommitment();
    assert.equal(progress.state, 'revealUnknown');
    assert.match(progress.detail, /no signing anchor/);
    assert.equal(JSON.parse(storage.get(key)).secret, record.secret);
  });
  await scenario('reveal uses the saved duration and requires a fresh price confirmation', async () => {
    minedCommitment = calculateCommitment({ ...inputs, numYears: 5 });
    logs = [{ ...commitLog, topics: [committed, accountTopic, minedCommitment] }];
    store({ numYears: 5, commitment: minedCommitment });
    const reloaded = await load();
    assert.equal((await reloaded.checkPendingCommitment()).numYears, 5);
    const quote = await reloaded.quoteRegistration();
    assert.equal(quote.numYears, 5);
    assert.equal(quote.price, '35');
    annualPrice = 9n;
    await assert.rejects(reloaded.completeRegistration(quote),
      error => error instanceof reloaded.RegistrationQuoteChangedError && error.quote.price === '45');
    assert.equal(walletRequest, null);
    priceAfterBalance = 8n;
    await assert.rejects(reloaded.completeRegistration(await reloaded.quoteRegistration()),
      error => error instanceof reloaded.RegistrationQuoteChangedError && error.quote.price === '40');
    assert.equal(walletRequest, null);
    const refreshedQuote = await reloaded.quoteRegistration();
    rpcBodies.length = 0;
    const declined = await reloaded.completeRegistration(refreshedQuote);
    assert.equal(declined.state, 'revealRejected');
    assert.ok(rpcBodies.some(body => JSON.parse(body).method === 'eth_getBalance'));
    assert.ok(rpcBodies.every(body => !body.includes(record.secret.slice(2)) && JSON.parse(body).method !== 'eth_estimateGas'));
    assert.deepEqual(walletRequest, { from: account, to: contract, chainId: record.chainId, nonce: '0x1',
      value: quantity(40), data: abi.methodIdentifiers['register(string,uint256,bytes32)']
        + word(96) + word(5) + record.secret.slice(2) + word(5) + '6c75636173'.padEnd(64, '0') });
    const saved = JSON.parse(storage.get(key));
    assert.equal(saved.numYears, 5);
    assert.equal(saved.secret, record.secret);
    assert.equal(saved.commitTxHash, record.commitTxHash);
    assert.equal(saved.reveal.state, 'rejected');
    const recovered = await (await load()).checkPendingCommitment();
    assert.equal(recovered.state, 'committed');
    assert.equal(recovered.revealRejected, true);
  });

  await scenario('a malformed wallet error that echoes Reveal calldata stays private and unresolved', async (api, t) => {
    const diagnostics = ['log', 'info', 'warn', 'error', 'debug'].map(method => t.mock.method(console, method, () => {}));
    walletError = transaction => ({
      get code() { throw new Error('Wallet failure echoed ' + transaction.data); }
    });
    const quote = await api.quoteRegistration();
    assert.deepEqual(await api.completeRegistration(quote), {
      state: 'revealUnknown', label: record.label, numYears: record.numYears
    });
    const saved = JSON.parse(storage.get(key));
    assert.equal(saved.secret, record.secret);
    assert.equal(saved.commitTxHash, record.commitTxHash);
    assert.equal(saved.revealTxHash, null);
    assert.equal(saved.reveal.state, 'uncertain');
    assert.deepEqual(saved.reveal.anchor, { anchorBlockNumber: head.number, anchorBlockHash: head.hash });
    await assert.rejects(api.completeRegistration(quote), /no unresolved reveal/);
    await assert.rejects(api.discardPendingRegistration(), /may still be submitted/);
    assert.ok(diagnostics.every(mock => mock.mock.callCount() === 0));
    assert.deepEqual(JSON.parse(storage.get(key)), saved);
  });
});
