import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { localRegistry } from '../src/js/registry.local.js';

const src = new URL('../src/js/', import.meta.url);
const abi = JSON.parse(readFileSync(new URL('abi/GL1Names.json', src)));
const methods = abi.methodIdentifiers;
const code = '0x6001';
abi.runtimeCodeSha256 = '0x' + createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex');
const chainId = '0x7a69';
const contract = localRegistry.address.toLowerCase();
const account = '0x' + 'a'.repeat(40);
const other = '0x' + 'b'.repeat(40);
const destination = '0x' + 'c'.repeat(40);
const hash = digit => '0x' + digit.repeat(64);
const word = value => BigInt(value).toString(16).padStart(64, '0');
const head = { number: '0x10', hash: hash('1'), timestamp: '0x100' };
const txHash = hash('2');
const label = 'lucas';
const parameters = { label, numYears: 1 };
const addressKey = 'helyx.local.set-address.v1:' + contract + ':' + account;
const commitKey = 'helyx.local.registration.v1:0x7a69:' + contract + ':' + account;
const modules = ['registration', 'set-address', 'renewal', 'transfer', 'registry', 'transaction-coordination', 'transaction-recovery'];

test('coordinate real write modules across simulated tabs', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'helyx-coordination-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  const sessions = new Map();
  globalThis.helyxCoordinationSessions = sessions;
  t.after(() => { delete globalThis.helyxCoordinationSessions; });
  async function openTab(name) {
    const path = join(folder, name);
    mkdirSync(path);
    for (const file of [...modules, 'registry.local', 'registry.production']) {
      copyFileSync(new URL(file + '.js', src), join(path, file + '.js'));
    }
    copyFileSync(new URL('commitment.js', src), join(path, 'commitment.js'));
    mkdirSync(join(path, 'vendor'));
    copyFileSync(new URL('vendor/keccak256.js', src), join(path, 'vendor', 'keccak256.js'));
    writeFileSync(join(path, 'wallet.js'),
      'export const getWalletSession = () => globalThis.helyxCoordinationSessions.get(' + JSON.stringify(name) + ');');
    const imports = await Promise.all(modules.map(file => import(pathToFileURL(join(path, file + '.js')).href)));
    return Object.assign({}, ...imports);
  }
  const first = await openTab('first');
  const second = await openTab('second');
  const storage = new Map();
  const activeLocks = new Set();
  const prompts = [];
  let walletResponse;
  let receipt;
  let receiptObserved;
  let latestTx;
  let history;
  let simulationFails;
  let failSave;
  let mutateOnWalletCode;
  let tip;
  const position = { blockNumber: head.number, blockHash: head.hash, transactionIndex: '0x0' };
  const successor = { number: '0x11', hash: hash('4'), parentHash: head.hash, timestamp: head.timestamp };
  const blockAt = tag => {
    const latest = receipt && tip === head ? successor : tip;
    const block = tag === 'latest' || tag === latest.number ? latest : tag === head.number ? head : null;
    return block === head && receipt ? { ...head, transactions: [txHash] } : block;
  };
  function provideSession(tab, sender) {
    const provider = { async request({ method, params }) {
      switch (method) {
        case 'eth_accounts': return [sender];
        case 'eth_chainId': return chainId;
        case 'eth_getBlockByNumber': return blockAt(params[0]);
        case 'eth_getCode': await mutateOnWalletCode?.(); return code;
        case 'eth_sendTransaction': {
          assert.ok(activeLocks.has('helyx:tx:31337:' + sender));
          assert.ok([...storage.values()].some(value => JSON.parse(value).account === sender), 'intent is durable before prompting');
          prompts.push({ tab, ...params[0] });
          const result = await walletResponse(tab);
          if (result === txHash) latestTx = { ...params[0], ...position, input: params[0].data, hash: txHash };
          return result;
        }
        default: return assert.fail('Unexpected wallet method ' + method);
      }
    } };
    sessions.set(tab, { provider, account: sender, chainId });
  }
  const locks = { async request(key, options, callback) {
    assert.deepEqual(options, { mode: 'exclusive', ifAvailable: true });
    assert.match(key, /^helyx:tx:31337:0x[0-9a-f]{40}$/);
    if (activeLocks.has(key)) return callback(null);
    activeLocks.add(key);
    try { return await callback({}); } finally { activeLocks.delete(key); }
  } };
  function replaceGlobal(name, value) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, name, prior);
      else delete globalThis[name];
    });
  }
  replaceGlobal('navigator', { locks });
  replaceGlobal('localStorage', {
    getItem: key => storage.get(key) ?? null,
    setItem(key, value) {
      if (failSave) throw new Error('Storage unavailable');
      storage.set(key, value);
    },
    removeItem: key => storage.delete(key)
  });
  const decline = () => { throw { code: 4001 }; };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).endsWith('/abi/GL1Names.json')) return { ok: true, json: async () => abi };
    assert.equal(String(url), localRegistry.rpcUrl + '/');
    const { id, method, params } = JSON.parse(options.body);
    const respond = result => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id, result }) });
    switch (method) {
      case 'eth_chainId': return respond(chainId);
      case 'eth_getBlockByNumber': return respond(blockAt(params[0]));
      case 'eth_getCode': return respond(code);
      case 'eth_getTransactionCount': return respond(tip === head ? '0x0' : '0x1');
      case 'eth_getBalance': return respond('0x1000');
      case 'eth_getTransactionByHash': return respond(params[0] === txHash ? latestTx : null);
      case 'eth_getTransactionReceipt':
        await receiptObserved?.();
        return respond(params[0] === txHash ? receipt : null);
      case 'eth_getLogs': {
        const [{ fromBlock, toBlock, blockHash }] = params;
        if (blockHash) return respond(history.filter(log => log.blockHash === blockHash));
        return respond(history.filter(log => BigInt(log.blockNumber) >= BigInt(fromBlock) && BigInt(log.blockNumber) <= BigInt(toBlock)));
      }
      case 'eth_call': {
        const selector = params[0].data.slice(0, 10);
        if (selector === methods['setAddr(string,address)'] && simulationFails) {
          throw new Error('Mock simulation failure');
        }
        if ([methods['setAddr(string,address)'], methods['renew(string,uint256,uint256)'],
          methods['safeTransferFrom(address,address,uint256)'], methods['cancelCommitment(bytes32)']].includes(selector)) return respond('0x');
        if ([methods['ownerOf(uint256)'], methods['resolve(string)']].includes(selector)) return respond('0x' + word(account));
        if (selector === methods['expiries(uint256)']) return respond('0x' + word(500));
        if (selector === methods['idOf(string)']) return respond('0xb39c69d9bdfcadf79b415157306eba32f393029bfec231cd5c189873801c44ee');
        if ([methods['rentPrice(string,uint256)'], methods['registrationVersions(uint256)'],
          methods['available(string)']].includes(selector)) return respond('0x' + word(1));
        return assert.fail('Unexpected call ' + selector);
      }
      default: return assert.fail('Unexpected local RPC method ' + method);
    }
  });
  const quoteAddress = () => first.quoteAddressChange(label, destination);
  const quoteRenewal = (tab = second) => tab.quoteRenewal(parameters);
  function minedReceipt(status, logs = []) {
    return { transactionHash: txHash, from: account, to: contract, ...position, status,
      logs: logs.map(log => ({ ...log, transactionIndex: position.transactionIndex })) };
  }

  async function scenario(name, run) {
    await t.test(name, async scenarioTest => {
      storage.clear();
      prompts.length = 0;
      walletResponse = decline;
      receipt = latestTx = receiptObserved = mutateOnWalletCode = null;
      history = [];
      simulationFails = failSave = false;
      tip = head;
      navigator.locks = locks;
      provideSession('first', account);
      provideSession('second', account);
      await run(scenarioTest);
      assert.equal(activeLocks.size, 0, 'the lock releases after the callback settles');
    });
  }

  await scenario('an open wallet prompt locks competing modules and tabs, but a different account can submit', async () => {
    const opened = Promise.withResolvers();
    const answer = Promise.withResolvers();
    walletResponse = tab => {
      if (tab !== 'first') return decline();
      opened.resolve();
      return answer.promise;
    };
    const address = await quoteAddress();
    const sameTab = await quoteRenewal(first);
    const otherTab = await quoteRenewal();
    const firstResult = assert.rejects(first.submitAddressChange(address), /declined/);
    await Promise.race([opened.promise, firstResult.then(() => assert.fail('Wallet prompt did not open'))]);
    try {
      assert.equal(JSON.parse(storage.get(addressKey)).hash, null);
      await assert.rejects(first.submitRenewal(sameTab), /operation is in progress/);
      await assert.rejects(second.submitRenewal(otherTab), /operation is in progress/);
      await assert.rejects(second.submitCommitment(parameters), /operation is in progress/);
      assert.equal(prompts.length, 1);
      provideSession('second', other);
      await assert.rejects(second.submitRenewal(await quoteRenewal()), /declined/);
      assert.equal(prompts.length, 2);
      assert.equal(prompts.at(-1).from, other);
    } finally {
      answer.reject({ code: 4001 });
      await firstResult;
    }
    assert.equal(storage.size, 0);
    provideSession('second', account);
    await assert.rejects(second.submitRenewal(otherTab), /declined/);
    assert.equal(prompts.length, 3);
  });

  await scenario('failed simulation or intent storage releases the lock without opening the wallet', async () => {
    const quote = await quoteAddress();
    simulationFails = true;
    await assert.rejects(first.submitAddressChange(quote), /RPC unavailable/);
    simulationFails = false;
    failSave = true;
    await assert.rejects(first.submitAddressChange(quote), /Cannot persist/);
    assert.equal(prompts.length, 0);
    assert.equal(storage.size, 0);
    failSave = false;
    await assert.rejects(second.submitRenewal(await quoteRenewal()), /declined/);
    assert.equal(prompts.length, 1);
  });

  await scenario('a timed-out wallet read releases the lock without saving intent or opening a prompt', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const entered = Promise.withResolvers();
    const walletRead = Promise.withResolvers();
    const address = await quoteAddress();
    const renewal = await quoteRenewal();
    mutateOnWalletCode = () => { entered.resolve(); return walletRead.promise; };
    const submission = assert.rejects(first.submitAddressChange(address), /verification timed out \(eth_getCode\)/);
    await Promise.race([entered.promise, submission.then(() => assert.fail('Wallet read did not start'))]);
    await assert.rejects(second.submitRenewal(renewal), second.TransactionLockBusyError);
    t.mock.timers.tick(10000);
    await submission;
    assert.equal(storage.size, 0);
    assert.equal(prompts.length, 0);
    mutateOnWalletCode = null;
    await assert.rejects(second.submitRenewal(renewal), /declined/);
    walletRead.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prompts.length, 1, 'a late verification response cannot submit');
    assert.equal(storage.size, 0);
  });

  await scenario('reload retains an unresolved intent without a hash even if the account nonce is unchanged', async () => {
    walletResponse = () => { throw new Error('Wallet transport lost'); };
    await assert.rejects(first.submitAddressChange(await quoteAddress()), /outcome unknown/);
    const saved = storage.get(addressKey);
    assert.equal(JSON.parse(saved).hash, null);
    const reloaded = await openTab('reloaded');
    provideSession('reloaded', account);
    assert.equal((await reloaded.recoverAddressChange()).state, 'unknown');
    await assert.rejects(reloaded.submitRenewal(await reloaded.quoteRenewal(parameters)), /saved address update is still pending/);
    const transfer = await reloaded.quoteTransfer(label, destination);
    await assert.rejects(reloaded.submitTransfer(transfer), /saved address update is still pending/);
    assert.equal(storage.get(addressKey), saved);
    assert.equal(prompts.length, 1);
  });

  for (const [name, response, state, detail] of [
    ['rejected', () => { throw { code: -32603, data: { originalError: { code: '4001' } } }; }, 'rejected', /4001/],
    ['already pending', () => { throw { code: -32002 }; }, 'unknown', /-32002.*already has a request pending/],
    ['invalid parameters', () => { throw { code: -32603, data: { originalError: { code: -32602, message: 'PRIVATE' } } }; },
      'unknown', /-32602.*invalid transaction parameters/],
    ['unauthorized', () => { throw { code: 4100 }; }, 'unknown', /4100.*unauthorized/],
    ['unsupported', () => { throw { code: 4200 }; }, 'unknown', /4200.*does not support/],
    ['internal', () => { throw { code: -32603 }; }, 'unknown', /-32603.*internal RPC error/],
    ['unknown', () => { throw { code: 'PRIVATE', message: 'PRIVATE' }; }, 'unknown', /unrecognized error/],
    ['missing hash', () => undefined, 'unknown', /no transaction hash/],
    ['invalid hash', () => 'PRIVATE', 'unknown', /invalid transaction hash/]
  ]) {
    await scenario('commit diagnostics preserve the outcome for ' + name, async () => {
      walletResponse = response;
      const stages = [];
      const result = await first.submitCommitment(parameters, stage => stages.push(stage));
      assert.deepEqual(stages, ['wallet']);
      assert.equal(result.state, state);
      assert.match(result.detail, detail);
      assert.equal(Boolean(result.signingUnauthorized), name === 'unauthorized');
      assert.doesNotMatch(result.detail, /PRIVATE/);
      const saved = storage.get(commitKey);
      assert.doesNotMatch(saved, /PRIVATE/);
      assert.equal(JSON.parse(saved).commitState, state === 'rejected' ? 'rejected' : 'uncertain');
      assert.equal(JSON.parse(saved).commitTxHash, null);
      assert.equal((await second.checkPendingCommitment()).detail, result.detail);
      await assert.rejects(second.submitCommitment(parameters), /existing pending registration/);
      if (state === 'unknown') await assert.rejects(second.discardPendingRegistration(), /live or unresolved/);
      const { commitDiscovery, ...intent } = JSON.parse(storage.get(commitKey));
      assert.deepEqual(intent, JSON.parse(saved));
      if (state === 'unknown') assert.equal(commitDiscovery.anchorBlockNumber, head.number);
      if (name === 'unauthorized') {
        await assert.rejects(second.submitRenewal(await quoteRenewal()), /saved registration is still pending/);
        assert.deepEqual(JSON.parse(storage.get(commitKey)), { ...intent, commitDiscovery });
      }
      assert.equal(prompts.length, 1);
    });
  }

  await scenario('an unresolved commit wallet request keeps its durable intent and lock', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const opened = Promise.withResolvers();
    const response = Promise.withResolvers();
    const stages = [];
    walletResponse = () => { opened.resolve(); return response.promise; };
    const submission = first.submitCommitment(parameters, stage => stages.push(stage));
    await Promise.race([opened.promise, submission.then(() => assert.fail('Commit prompt did not open'))]);
    try {
      t.mock.timers.tick(60000);
      assert.deepEqual(stages, ['wallet']);
      assert.equal(JSON.parse(storage.get(commitKey)).commitState, 'requesting');
      await assert.rejects(second.submitCommitment(parameters), second.TransactionLockBusyError);
    } finally {
      response.resolve(txHash);
      assert.equal((await submission).state, 'pending');
    }
    assert.deepEqual(stages, ['wallet', 'blockchain']);
    assert.equal(prompts.length, 1);
  });

  await scenario('commit preflight reports unauthorized without opening the wallet', async () => {
    mutateOnWalletCode = () => { throw { code: -32603, data: { originalError: { code: 4100 } } }; };
    await assert.rejects(first.submitCommitment(parameters), { code: 4100, message: /during eth_getCode.*No transaction was requested/ });
    assert.equal(JSON.parse(storage.get(commitKey)).commitState, 'prepared');
    assert.equal(prompts.length, 0);
  });

  await scenario('a storage failure after wallet approval preserves the durable intent and blocks other writes', async () => {
    walletResponse = () => {
      failSave = true;
      return txHash;
    };
    await assert.rejects(first.submitAddressChange(await quoteAddress()), /Cannot persist/);
    const saved = storage.get(addressKey);
    assert.equal(JSON.parse(saved).hash, null);
    failSave = false;
    await assert.rejects(second.submitRenewal(await quoteRenewal()), /saved address update is still pending/);
    assert.equal(storage.get(addressKey), saved);
    assert.equal(prompts.length, 1);
  });

  await scenario('terminal records unblock other modules and recovery cannot delete a newer record', async () => {
    walletResponse = () => txHash;
    assert.equal((await first.submitAddressChange(await quoteAddress())).state, 'pending');
    const quote = await quoteRenewal();
    await assert.rejects(second.submitRenewal(quote), /saved address update is still pending/);
    const old = JSON.parse(storage.get(addressKey));
    const newer = JSON.stringify({ ...old, hash: hash('a') });
    receipt = minedReceipt('0x0');
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    receiptObserved = () => { started.resolve(); return release.promise; };
    const recovery = assert.rejects(first.recoverAddressChange(), /saved operation changed/);
    await Promise.race([started.promise, recovery.then(() => assert.fail('Recovery did not read the receipt'))]);
    try {
      await assert.rejects(second.submitRenewal(quote), /operation is in progress/);
      // Simulate a newer record written by a client outside the current lock protocol.
      storage.set(addressKey, newer);
    } finally {
      release.resolve();
      await recovery;
    }
    assert.equal(storage.get(addressKey), newer);
    storage.set(addressKey, JSON.stringify(old));
    walletResponse = decline;
    await assert.rejects(second.submitRenewal(quote), /declined/);
    assert.equal(storage.get(addressKey), JSON.stringify(old), 'other writes leave the terminal result for its own UI');
    assert.equal(prompts.length, 2);
    assert.equal((await first.recoverAddressChange()).state, 'reverted');
    assert.equal(storage.size, 0);
  });

  await scenario('without Web Locks, write submissions fail closed and read-only Resolve still works', async () => {
    navigator.locks = undefined;
    assert.equal((await second.recoverAddressChange()).state, 'none');
    await assert.rejects(first.submitAddressChange(await quoteAddress()), /needs Web Locks/);
    await assert.rejects(second.submitRenewal(await quoteRenewal()), /needs Web Locks/);
    const registry = await first.createRegistry(localRegistry);
    assert.equal(await (await registry.snapshot()).resolve(label), account);
    assert.equal(prompts.length, 0);
    assert.equal(storage.size, 0);
  });

  async function mineCommitment() {
    const topic = abi.eventIdentifiers['NameCommitted(address,bytes32,uint256)'];
    walletResponse = () => {
      const { commitment } = JSON.parse(storage.get(commitKey));
      const event = { address: contract, topics: [topic, '0x' + word(account), commitment],
        data: '0x' + word(BigInt(head.timestamp) + 86400n), blockNumber: head.number,
        blockHash: head.hash, logIndex: '0x0', transactionHash: txHash };
      history = [event];
      receipt = minedReceipt('0x1', history);
      return txHash;
    };
    assert.equal((await first.submitCommitment(parameters)).state, 'waiting');
  }

  await scenario('a mined commitment awaiting reveal stays intact and permits a later write', async () => {
    await mineCommitment();
    const saved = storage.get(commitKey);
    assert.match(JSON.parse(saved).secret, /^0x[0-9a-f]{64}$/);
    walletResponse = decline;
    await assert.rejects(second.submitRenewal(await quoteRenewal()), /declined/);
    assert.equal(prompts.length, 2);
    assert.equal(storage.get(commitKey), saved);
  });

  await scenario('an open reveal prompt holds the lock and an ambiguous reveal blocks writes after reload', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await mineCommitment();
    const { secret } = JSON.parse(storage.get(commitKey));
    tip = { ...successor, timestamp: '0x13c' };
    const quote = await first.quoteRegistration();
    const renewal = await quoteRenewal();
    const entered = Promise.withResolvers();
    const walletReply = Promise.withResolvers();
    walletResponse = () => { entered.resolve(); return walletReply.promise; };
    const submission = first.completeRegistration(quote);
    await Promise.race([entered.promise, submission.then(() => assert.fail('Reveal prompt did not open'))]);
    try {
      assert.ok(prompts.at(-1).data.startsWith(methods['register(string,uint256,bytes32)']));
      assert.deepEqual(JSON.parse(storage.get(commitKey)).reveal, { state: 'requesting', nonce: '0x1', price: '1',
        anchor: { anchorBlockNumber: tip.number, anchorBlockHash: tip.hash } });
      t.mock.timers.tick(60000);
      await assert.rejects(second.submitRenewal(renewal), second.TransactionLockBusyError);
    } finally {
      walletReply.reject(new Error('Wallet transport lost'));
      assert.equal((await submission).state, 'revealUnknown');
    }
    const saved = storage.get(commitKey);
    assert.equal(JSON.parse(saved).secret, secret);
    assert.equal(JSON.parse(saved).reveal.state, 'uncertain');
    await assert.rejects(second.submitRenewal(renewal), /saved registration is still pending/);
    const reloaded = await openTab('reloaded-reveal');
    provideSession('reloaded-reveal', account);
    assert.equal((await reloaded.checkPendingCommitment()).state, 'revealUnknown');
    await assert.rejects(reloaded.discardPendingRegistration(), /may still be submitted/);
    assert.equal(storage.get(commitKey), saved);
    assert.equal(prompts.length, 2);
  });

  await scenario('a changed wallet session during identity preflight prevents submission', async () => {
    const quote = await quoteAddress();
    mutateOnWalletCode = () => provideSession('first', other);
    await assert.rejects(first.submitAddressChange(quote), /Wallet|account/);
    assert.equal(prompts.length, 0);
    assert.equal(storage.size, 0);
  });

  await scenario('malformed records block other writes and remain available for manual review', async () => {
    storage.set(addressKey, '{');
    await assert.rejects(second.submitRenewal(await quoteRenewal()), /Could not verify the saved address update/);
    assert.equal(storage.get(addressKey), '{');
    assert.equal(prompts.length, 0);
  });
});

test('Genesis recovery isolates deployment records while locking the entire chain account', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'helyx-genesis-lock-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  const genesis = { chainId: '0x1d', contract, account, deploymentTxHash: hash('d') };
  async function load(name, deploymentTxHash) {
    const path = join(folder, name);
    mkdirSync(path);
    for (const file of ['transaction-coordination', 'transaction-recovery', 'registry.local']) {
      copyFileSync(new URL(file + '.js', src), join(path, file + '.js'));
    }
    const deployment = deploymentTxHash && { address: contract, deploymentTxHash, runtimeCodeSha256: abi.runtimeCodeSha256 };
    writeFileSync(join(path, 'registry.production.js'),
      readFileSync(new URL('registry.production.js', src), 'utf8').replace(/^  deployment$/m, '  deployment: ' + JSON.stringify(deployment)));
    return import(pathToFileURL(join(path, 'transaction-coordination.js')).href);
  }
  const first = await load('first', genesis.deploymentTxHash);
  const second = await load('second', genesis.deploymentTxHash);
  const otherDeployment = await load('other', hash('e'));
  const unconfigured = await load('unconfigured', null);
  const local = { chainId, contract, account };
  const storage = new Map();
  const held = new Set();
  const locks = {
    async request(key, options, action) {
      assert.deepEqual(options, { mode: 'exclusive', ifAvailable: true });
      if (held.has(key)) return action(null);
      held.add(key);
      try { return await action({ name: key }); } finally { held.delete(key); }
    }
  };
  for (const [name, value] of [['navigator', { locks }], ['localStorage', { getItem: key => storage.get(key) ?? null }]]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
  }

  const key = first.pendingOperationKey('address', genesis);
  assert.equal(key, second.pendingOperationKey('address', genesis));
  assert.equal(first.pendingOperationKey('address', local), addressKey);
  assert.equal(first.pendingOperationKey('registration', { contract, account }), commitKey);
  const next = { ...genesis, deploymentTxHash: hash('e') };
  assert.notEqual(key, otherDeployment.pendingOperationKey('address', next));
  assert.throws(() => first.pendingOperationKey('address', next), /deployment identity/);
  assert.throws(() => unconfigured.pendingOperationKey('address', genesis), /deployment identity/);
  await assert.rejects(unconfigured.withTransactionLock(genesis, () => assert.fail()), /deployment identity/);

  storage.set(key, '{"hash":"unresolved"}');
  await first.withTransactionLock(genesis, async () => {
    await assert.rejects(second.withTransactionLock(genesis, () => assert.fail('same Genesis account entered')),
      /another tab/);
    await assert.rejects(otherDeployment.withTransactionLock(next, () => assert.fail('same chain account entered')),
      /another tab/);
    await second.withTransactionLock({ ...genesis, account: other }, async () => {});
    await second.withTransactionLock(local, async () => {});
    await assert.rejects(first.assertNoOtherPendingTransactions(genesis, null, 'renewal'), /requires Genesis recovery/);
  });
  assert.equal(storage.get(key), '{"hash":"unresolved"}');
  assert.equal(held.size, 0);
});
