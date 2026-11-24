import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createRecoveryBudget, hasLocalFinality } from '../src/js/transaction-recovery.js';
import { localRegistry } from '../src/js/registry.local.js';

const source = new URL('../src/js/', import.meta.url);
const abi = JSON.parse(readFileSync(new URL('abi/GL1Names.json', source)));
const code = '0x6001';
abi.runtimeCodeSha256 = '0x' + createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex');
const methods = abi.methodIdentifiers;
const events = abi.eventIdentifiers;
const chainId = '0x7a69';
const contract = localRegistry.address.toLowerCase();
const account = '0x' + 'a'.repeat(40);
const recipient = '0x' + 'b'.repeat(40);
const word = value => BigInt(value).toString(16).padStart(64, '0');
const hex = value => '0x' + BigInt(value).toString(16);
const hashOf = digit => '0x' + digit.repeat(64);
const year = 365n * 86400n;
const params = { label: 'lucas', numYears: 1 };
const labelData = word(5) + '6c75636173'.padEnd(64, '0');
const modules = ['registration', 'set-address', 'renewal', 'transfer', 'registry',
  'transaction-coordination', 'transaction-recovery'];

test('Local Anvil finality policy does not evaluate Genesis L1', async () => {
  assert.equal(await hasLocalFinality(() => assert.fail('Production finality must stay disabled'),
    { chainId: '0x1d' }, { number: '0x10', hash: hashOf('1') }), false);
});

test('canonical recovery across the real write modules', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'helyx-recovery-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  const sessions = new Map();
  globalThis.recoverySessions = sessions;
  t.after(() => { delete globalThis.recoverySessions; });
  async function openTab(name) {
    const path = join(folder, name);
    mkdirSync(path);
    for (const file of [...modules, 'registry.local', 'registry.production']) {
      copyFileSync(new URL(file + '.js', source), join(path, file + '.js'));
    }
    copyFileSync(new URL('commitment.js', source), join(path, 'commitment.js'));
    mkdirSync(join(path, 'vendor'));
    copyFileSync(new URL('vendor/keccak256.js', source), join(path, 'vendor', 'keccak256.js'));
    writeFileSync(join(path, 'wallet.js'),
      'export const getWalletSession = () => globalThis.recoverySessions.get(' + JSON.stringify(name) + ');');
    const imports = await Promise.all(modules.map(file => import(pathToFileURL(join(path, file + '.js')).href)));
    return Object.assign({}, ...imports);
  }
  const first = await openTab('first');
  const second = await openTab('second');
  const storage = new Map();
  const txs = new Map();
  const receipts = new Map();
  const sends = [];
  let blocks, minedNonce, nextHash, locked, expiry, owner, resolved, walletResponse, rpcHook, storageWrite, logReads, openingTime;
  const head = () => blocks.at(-1);
  const blockFor = tag => tag === 'latest' ? head() : blocks.find(block => block.number === tag);
  function reset() {
    storage.clear(); txs.clear(); receipts.clear(); sends.length = 0;
    blocks = [{ number: '0x10', hash: hashOf('1'), timestamp: '0x100', transactions: [] }];
    minedNonce = 0n;
    nextHash = 10n;
    locked = false;
    expiry = 500n;
    owner = account;
    resolved = undefined;
    walletResponse = rpcHook = storageWrite = null;
    logReads = 0;
    openingTime = 0n;
  }
  reset();
  function replaceGlobal(name, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  replaceGlobal('localStorage', {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => { storageWrite?.(key, value); storage.set(key, value); },
    removeItem: key => storage.delete(key)
  });
  replaceGlobal('navigator', { locks: { async request(_key, { ifAvailable }, action) {
    assert.equal(ifAvailable, true);
    if (locked) return action(null);
    locked = true;
    try { return await action({}); } finally { locked = false; }
  } } });
  for (const tab of ['first', 'second']) {
    sessions.set(tab, { account, chainId, provider: { async request({ method, params: args }) {
      if (method === 'eth_accounts') return [account];
      if (method === 'eth_chainId') return chainId;
      if (method === 'eth_getBlockByNumber') return blockFor(args[0]);
      if (method === 'eth_getCode') return code;
      assert.equal(method, 'eth_sendTransaction');
      assert.ok(locked && storage.size, 'wallet intent is saved under the lock');
      const hash = '0x' + word(nextHash++);
      const tx = { ...args[0], hash, input: args[0].data, blockHash: null };
      txs.set(hash, tx);
      if (tx.input.startsWith(methods['commit(bytes32)'])) {
        const saved = registration();
        assert.equal(tx.input, methods['commit(bytes32)'] + saved.commitment.slice(2));
        assert.ok(!tx.input.includes(saved.secret.slice(2)));
      }
      sends.push(tx);
      return walletResponse ? walletResponse(tx) : hash;
    } } });
  }
  function advance(seconds = 1n) {
    const prev = head();
    const number = BigInt(prev.number) + 1n;
    const block = { number: hex(number), hash: '0x' + word(number + nextHash * 100n),
      parentHash: prev.hash, timestamp: hex(BigInt(prev.timestamp) + seconds), transactions: [] };
    blocks.push(block);
    return block;
  }
  const token = '0xb39c69d9bdfcadf79b415157306eba32f393029bfec231cd5c189873801c44ee';
  const indexed = address => '0x' + word(address);
  function eventFor(tx, block) {
    const selector = tx.input.slice(0, 10);
    const log = { address: contract, blockHash: block.hash, blockNumber: block.number, logIndex: '0x0',
      transactionHash: tx.hash, transactionIndex: tx.transactionIndex, data: '0x' };
    if (selector === methods['commit(bytes32)']) return { ...log,
      topics: [events['NameCommitted(address,bytes32,uint256)'], indexed(account), '0x' + tx.input.slice(10)],
      data: '0x' + word(BigInt(block.timestamp) + 86400n) };
    if (selector === methods['register(string,uint256,bytes32)']) {
      const { label, numYears } = registration();
      const name = word(label.length) + Buffer.from(label).toString('hex').padEnd(64, '0');
      return { ...log, topics: [events['NameRegistered(uint256,string,address,uint256)'], token, indexed(account)],
        data: '0x' + word(64) + word(BigInt(block.timestamp) + year * BigInt(numYears)) + name };
    }
    if (selector === methods['renew(string,uint256,uint256)']) {
      expiry += year;
      return { ...log, topics: [events['NameRenewed(uint256,string,uint256)'], token],
        data: '0x' + word(64) + word(expiry) + labelData };
    }
    if (selector === methods['setAddr(string,address)']) return { ...log,
      topics: [events['AddrChanged(uint256,address)'], token], data: '0x' + tx.input.slice(74, 138) };
    if (selector === methods['safeTransferFrom(address,address,uint256)']) {
      owner = recipient;
      return { ...log, topics: [events['Transfer(address,address,uint256)'], indexed(account), indexed(recipient), token] };
    }
    return assert.fail('Unexpected operation ' + selector);
  }
  function mine(original, { replacement = true, status = '0x1', changes, event = true, gasUsed, finalize = true } = {}) {
    const hash = replacement ? '0x' + word(nextHash++) : original.hash;
    const block = advance();
    const tx = { ...original, ...changes, hash, blockHash: block.hash, blockNumber: block.number, transactionIndex: '0x0' };
    block.transactions.push(tx);
    txs.set(hash, tx);
    if (tx.from === account && BigInt(tx.nonce) >= minedNonce) minedNonce = BigInt(tx.nonce) + 1n;
    receipts.set(hash, { transactionHash: hash, blockHash: block.hash, blockNumber: block.number, transactionIndex: tx.transactionIndex,
      from: tx.from, to: tx.to, status, gasUsed, logs: event && status === '0x1' ? [eventFor(tx, block)] : [] });
    if (finalize) advance(0n);
    return tx;
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).endsWith('/abi/GL1Names.json')) return { ok: true, json: async () => abi };
    assert.equal(String(url), localRegistry.rpcUrl + '/');
    const { id, method, params: args } = JSON.parse(options.body);
    const respond = result => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id, result }) });
    for (const value of storage.values()) {
      const { secret } = JSON.parse(value);
      if (secret) assert.ok(!options.body.includes(secret.slice(2)), 'Application RPC requests omit the secret');
    }
    await rpcHook?.(method, args);
    switch (method) {
      case 'eth_chainId': return respond(chainId);
      case 'eth_getBlockByNumber': return respond(blockFor(args[0]) ?? null);
      case 'eth_getCode': return respond(args[0] === account ? '0x' : code);
      case 'eth_getTransactionCount':
        if (args[1] !== 'pending') assert.deepEqual(args[1], { blockHash: head().hash, requireCanonical: true });
        return respond(hex(minedNonce));
      case 'eth_getBalance': return respond('0x1000');
      case 'eth_getTransactionByHash': return respond(txs.get(args[0]) ?? null);
      case 'eth_getTransactionReceipt': return respond(receipts.get(args[0]) ?? null);
      case 'eth_getLogs': {
        logReads++;
        const [filter] = args;
        return respond([...receipts.values()].flatMap(receipt => receipt.logs)
          .filter(log => [filter.topics[0]].flat().includes(log.topics[0])
            && (filter.blockHash ? log.blockHash === filter.blockHash
              : BigInt(log.blockNumber) >= BigInt(filter.fromBlock) && BigInt(log.blockNumber) <= BigInt(filter.toBlock))));
      }
      case 'eth_call': {
        const selector = args[0].data.slice(0, 10);
        if (selector === methods['shortNamesReleaseAt()']) {
          assert.equal(args[0].data, selector);
          assert.deepEqual(args[1], { blockHash: head().hash, requireCanonical: true });
          return respond('0x' + word(openingTime));
        }
        if (selector === methods['ownerOf(uint256)']) return respond(indexed(owner));
        if (selector === methods['resolve(string)']) return respond(indexed(resolved ?? owner));
        if (selector === methods['expiries(uint256)']) return respond('0x' + word(expiry));
        if (selector === methods['idOf(string)']) return respond(token);
        if ([methods['rentPrice(string,uint256)'], methods['registrationVersions(uint256)'],
          methods['available(string)']].includes(selector)) return respond('0x' + word(1));
        return respond('0x');
      }
      default: return assert.fail('Unexpected RPC ' + method);
    }
  });
  const registration = () => JSON.parse([...storage.values()].find(value => JSON.parse(value).secret));
  const renew = async () => first.submitRenewal(await first.quoteRenewal(params));
  async function matureCommitment() {
    assert.equal((await first.submitCommitment(params)).state, 'pending');
    mine(sends.at(-1), { replacement: false });
    advance(60n);
    return first.quoteRegistration();
  }
  async function scenario(name, action) {
    await t.test(name, async testContext => {
      reset();
      await action(testContext);
      assert.equal(locked, false);
    });
  }
  const operations = [
    ['commit', () => first.submitCommitment(params), () => second.checkPendingCommitment(), 'pending', 'waiting'],
    ['reveal', async () => first.completeRegistration(await matureCommitment()), () => second.checkPendingCommitment(), 'revealPending', 'registered'],
    ['Set Address', async () => first.submitAddressChange(await first.quoteAddressChange(params.label, recipient)),
      () => second.recoverAddressChange(), 'pending', 'success'],
    ['Renew', renew, () => second.recoverRenewal(), 'pending', 'success'],
    ['Transfer', async () => first.submitTransfer(await first.quoteTransfer(params.label, recipient)),
      () => second.recoverTransfer(), 'pending', 'success']
  ];

  await scenario('Clear Address uses the shared owner, expiry, pending and receipt checks', async () => {
    const zero = '0x' + '0'.repeat(40);
    await assert.rejects(first.quoteAddressChange(params.label, zero), /zero address/);
    const quote = await first.quoteClearAddress(params.label);
    owner = recipient;
    await assert.rejects(first.submitAddressChange(quote), /current name owner/);
    owner = account;
    expiry = 1n;
    await assert.rejects(first.submitAddressChange(quote), /expired/);
    expiry = 500n;
    assert.equal(sends.length, 0);

    assert.equal((await first.submitAddressChange(quote)).state, 'pending');
    assert.equal(sends[0].input, methods['setAddr(string,address)'] + word(64) + word(0) + labelData);
    const saved = [...storage.entries()];
    assert.equal(JSON.parse(saved[0][1]).address, zero);
    await assert.rejects(second.submitAddressChange(quote), /already pending/);
    const tx = mine(sends[0], { replacement: false, finalize: false });
    const log = receipts.get(tx.hash).logs[0];
    log.data = indexed(recipient);
    await assert.rejects(second.recoverAddressChange(), /Matching AddrChanged event missing/);
    assert.deepEqual([...storage.entries()], saved);
    log.data = '0x' + word(0);
    resolved = zero;
    assert.equal((await second.recoverAddressChange()).state, 'finalityPending');
    advance();
    const settled = await second.recoverAddressChange();
    assert.equal(settled.state, 'success');
    assert.equal(settled.clearing, true);
    assert.equal(settled.resolved, zero);
    assert.equal(storage.size, 0);
    assert.equal(sends.length, 1);
    await assert.rejects(first.quoteClearAddress(params.label), /no address to clear/);
  });

  await scenario('Clear Address shares wallet rejection and finalized revert handling', async () => {
    const quote = await first.quoteClearAddress(params.label);
    walletResponse = () => { throw { code: 4001 }; };
    await assert.rejects(first.submitAddressChange(quote), /declined/);
    assert.equal(storage.size, 0);
    walletResponse = null;
    assert.equal((await first.submitAddressChange(quote)).state, 'pending');
    mine(sends.at(-1), { replacement: false, status: '0x0' });
    assert.equal((await second.recoverAddressChange()).state, 'reverted');
    assert.equal(storage.size, 0);
  });

  for (const [name, submit, recover, , confirmed] of operations) {
    await scenario(name + ' keeps an included operation and blocks other writes until finality', async () => {
      await submit();
      const tx = mine(sends.at(-1), { replacement: false, finalize: false });
      const [key] = storage.keys();
      const waiting = name === 'reveal' ? 'revealFinalityPending' : 'finalityPending';
      assert.equal((await recover()).state, waiting);
      const saved = JSON.parse(storage.get(key));
      assert.equal((name === 'reveal' ? saved.reveal.submittedNonce : saved.commitSubmittedNonce ?? saved.submittedNonce), tx.nonce);
      if (name === 'commit' || name === 'reveal') {
        assert.ok(saved.secret);
        const quote = await second.quoteRenewal(params);
        await assert.rejects(second.submitRenewal(quote), /saved registration is still pending/);
      } else {
        await assert.rejects(second.submitCommitment(params), /still pending or unresolved/);
      }
      advance();
      assert.equal((await recover()).state, confirmed);
      assert.equal(storage.has(key), name === 'commit');
      assert.equal(sends.length, name === 'reveal' ? 2 : 1);
    });
  }

  for (const operation of ['reveal', 'Renew', 'cancellation']) {
    await scenario(operation + ' retains recovery evidence after provisional inclusion is displaced', async () => {
      const [, submit, recover, pending, confirmed] = operations.find(([name]) => name === (operation === 'reveal' ? 'reveal' : 'Renew'));
      await submit();
      const original = sends.at(-1);
      const priorExpiry = expiry;
      const cancellation = operation === 'cancellation';
      mine(original, cancellation
        ? { changes: { to: account, input: '0x', value: '0x0' }, event: false, gasUsed: '0x5208', finalize: false }
        : { replacement: false, finalize: false });
      assert.equal((await recover()).state, operation === 'reveal' ? 'revealFinalityPending' : 'finalityPending');
      const saved = [...storage.entries()];
      blocks.pop();
      advance().hash = hashOf('f');
      minedNonce = BigInt(original.nonce);
      expiry = priorExpiry;
      assert.equal((await recover()).state, pending);
      assert.deepEqual([...storage.entries()], saved);
      mine(original, { replacement: false });
      assert.equal((await recover()).state, confirmed);
      assert.equal(storage.size, 0);
      assert.equal(sends.length, operation === 'reveal' ? 2 : 1);
    });
  }

  await scenario('a legacy renewal with inconsistent or unavailable successor data remains pending', async () => {
    await renew();
    const [key] = storage.keys();
    const legacy = JSON.parse(storage.get(key));
    delete legacy.submittedNonce;
    storage.set(key, JSON.stringify(legacy));
    mine(sends.at(-1), { status: '0x0', replacement: false, finalize: false });
    assert.equal((await second.recoverRenewal()).state, 'finalityPending');
    const child = advance();
    rpcHook = (method, [height]) => {
      if (method === 'eth_getBlockByNumber' && height === child.number) throw new Error('Finality RPC unavailable');
    };
    assert.equal((await second.recoverRenewal()).state, 'finalityPending');
    rpcHook = null;
    const parent = child.parentHash;
    child.parentHash = hashOf('f');
    assert.equal((await second.recoverRenewal()).state, 'finalityPending');
    assert.ok(storage.has(key));
    child.parentHash = parent;
    assert.equal((await second.recoverRenewal()).state, 'reverted');
    assert.equal(storage.size, 0);
  });

  function holdWalletResponse(operation) {
    const entered = Promise.withResolvers();
    const reply = Promise.withResolvers();
    walletResponse = tx => {
      if (operation === 'reveal' && tx.input.startsWith(methods['commit(bytes32)'])) return tx.hash;
      entered.resolve(tx);
      return reply.promise;
    };
    return { entered: entered.promise, reply };
  }

  for (const [name, submit, recover, , confirmed] of operations) {
    const hashField = name === 'commit' ? 'commitTxHash' : name === 'reveal' ? 'revealTxHash' : 'hash';

    await scenario(name + ' saves the first delayed wallet hash for the original account after a session switch', async () => {
      const { entered, reply } = holdWalletResponse(name);
      const originalSession = sessions.get('first');
      const submission = assert.rejects(submit(), /Wallet changed/);
      try {
        const tx = await Promise.race([entered, submission.then(() => assert.fail('Wallet prompt was never reached'))]);
        const [key, saved] = [...storage.entries()][0];
        const otherKey = key.slice(0, -account.length) + recipient;
        const otherRecord = JSON.stringify({ account: recipient });
        storage.set(otherKey, otherRecord);
        sessions.set('first', { ...originalSession, account: recipient });
        mine(tx, { replacement: false });
        let hashWrites = 0;
        storageWrite = (writtenKey, value) => {
          assert.equal(writtenKey, key);
          assert.equal(JSON.parse(value)[hashField], tx.hash);
          assert.equal(locked, true);
          hashWrites++;
        };
        rpcHook = method => assert.notEqual(method, 'eth_getTransactionReceipt', 'stale session cannot settle');
        // Simulate a provider emitting two completions for the same request.
        reply.resolve({ then(resolve) { resolve(tx.hash); resolve(hashOf('f')); } });
        await submission;
        assert.equal(hashWrites, 1);
        const persisted = JSON.parse(storage.get(key));
        const expected = { ...JSON.parse(saved), [hashField]: tx.hash };
        if (name === 'commit') expected.commitState = 'submitted';
        if (name === 'reveal') expected.reveal.state = 'submitted';
        assert.deepEqual(persisted, expected);
        assert.equal(storage.get(otherKey), otherRecord);

        storageWrite = rpcHook = null;
        assert.equal((await recover()).state, confirmed);
        assert.equal(storage.get(otherKey), otherRecord);
        assert.equal(sends.length, name === 'reveal' ? 2 : 1);
      } finally {
        sessions.set('first', originalSession);
        reply.resolve(null);
      }
    });

    await scenario(name + ' keeps the original intent if writing the wallet hash fails', async () => {
      const { entered, reply } = holdWalletResponse(name);
      const submission = assert.rejects(submit(), /Cannot save commitment progress|Storage quota exceeded|Cannot persist address update/);
      try {
        const tx = await Promise.race([entered, submission.then(() => assert.fail('Wallet prompt was never reached'))]);
        const saved = [...storage.entries()];
        storageWrite = () => { throw new Error('Storage quota exceeded'); };
        reply.resolve(tx.hash);
        await submission;
        assert.deepEqual([...storage.entries()], saved);
        storageWrite = null;
        await assert.rejects(second.submitCommitment(params), /existing pending registration|still pending or unresolved/);
        assert.equal(sends.length, name === 'reveal' ? 2 : 1);
      } finally {
        reply.resolve(null);
      }
    });
  }

  for (const remove of [false, true]) {
    await scenario('a late wallet hash cannot overwrite a ' + (remove ? 'removed' : 'changed') + ' renewal record', async () => {
      const { entered, reply } = holdWalletResponse('Renew');
      const submission = assert.rejects(renew(), /saved operation changed/);
      try {
        const tx = await Promise.race([entered, submission.then(() => assert.fail('Wallet prompt was never reached'))]);
        const [key, saved] = [...storage.entries()][0];
        const changed = JSON.stringify({ ...JSON.parse(saved), hash: hashOf('e') });
        if (remove) storage.delete(key);
        else storage.set(key, changed);
        reply.resolve(tx.hash);
        await submission;
        assert.equal(storage.get(key), remove ? undefined : changed);
        assert.equal(sends.length, 1);
      } finally {
        reply.resolve(null);
      }
    });
  }

  await scenario('short-name input accepts 1–63 ASCII characters and rejects malformed boundaries', () => {
    for (const label of ['a', 'a0', 'a-b', 'a'.repeat(63)]) {
      assert.equal(first.normalizeName(label + '.gl1'), label);
      assert.equal(first.normalizeName(label), label);
    }
    for (const input of ['', '-', 'a-', '-a', 'A', 'é', 'a.gl1\n', 'a\n', 'a.gl1.gl1', 'a'.repeat(64)]) {
      assert.equal(first.normalizeName(input), '');
    }
  });

  for (const label of ['a', 'a0']) {
    await scenario(label + ' can Commit at the opening block and recover and Reveal with its saved secret', async () => {
      const request = { label: label + '.gl1', numYears: 2 };
      await assert.rejects(first.submitCommitment(request), /reserved until the on-chain release/);
      openingTime = BigInt(head().timestamp) + 1n;
      await assert.rejects(first.submitCommitment(request), /reserved until the on-chain release/);
      assert.equal(sends.length, 0);
      assert.equal(storage.size, 0);

      const openingBlock = advance();
      assert.equal(BigInt(openingBlock.timestamp), openingTime);
      assert.equal((await first.submitCommitment(request)).state, 'pending');
      const saved = registration();
      assert.equal(saved.anchorBlockHash, openingBlock.hash);
      assert.equal(saved.label, label);
      mine(sends.at(-1), { replacement: false });
      assert.equal((await second.checkPendingCommitment()).state, 'waiting');
      assert.equal(registration().secret, saved.secret);
      assert.equal(registration().commitment, saved.commitment);
      advance(60n);
      const quote = await second.quoteRegistration();
      assert.equal(quote.numYears, 2);
      assert.equal((await second.completeRegistration(quote)).state, 'revealPending');
      const reveal = mine(sends.at(-1), { replacement: false });
      assert.equal((await first.verifyRevealTransaction(reveal.hash)).state, 'registered');
      assert.equal(storage.size, 0);
      assert.equal(sends.length, 2);
    });
  }

  await scenario('short-name submission fails closed if the opening read fails or its block is replaced', async () => {
    openingTime = BigInt(head().timestamp);
    const request = { label: 'a', numYears: 1 };
    rpcHook = (method, [call]) => {
      if (method === 'eth_call' && call.data === methods['shortNamesReleaseAt()']) throw new Error('RPC unavailable');
    };
    await assert.rejects(first.submitCommitment(request), /Registry RPC unavailable/);
    assert.equal(storage.size, 0);
    rpcHook = (method, [, tag]) => {
      if (method === 'eth_getTransactionCount' && tag === 'pending') {
        blocks[blocks.length - 1] = { ...head(), hash: hashOf('f'), timestamp: hex(openingTime - 1n) };
      }
    };
    await assert.rejects(first.submitCommitment(request), /reset or reorganized/);
    assert.equal(sends.length, 0);
  });

  for (const [name, submit, recover, pending, confirmed] of operations) {
    await scenario(name + ' verifies a mined speed-up', async () => {
      assert.equal((await submit()).state, pending);
      const original = sends.at(-1);
      const replacement = mine(original);
      if (name !== 'Renew') txs.delete(original.hash); // Renew leaves the old tx visible without a receipt.
      const result = await recover();
      assert.equal(result.state, confirmed);
      assert.equal(result.hash, replacement.hash);
      if (name === 'commit') assert.equal(registration().commitTxHash, replacement.hash);
      else assert.equal(storage.size, 0);
    });
    await scenario(name + ' binds the wallet-edited nonce and recovers a speed-up at that nonce', async () => {
      let requestedNonce;
      walletResponse = tx => {
        if (name === 'reveal' && tx.input.startsWith(methods['commit(bytes32)'])) return tx.hash;
        requestedNonce = tx.nonce;
        tx.nonce = hex(BigInt(requestedNonce) + 1n);
        return tx.hash;
      };
      assert.equal((await submit()).state, pending);
      const original = sends.at(-1);
      const saved = name === 'commit' ? registration() : name === 'reveal' ? registration().reveal : JSON.parse([...storage.values()][0]);
      assert.equal(saved.commitNonce ?? saved.nonce, requestedNonce);
      assert.equal(saved.commitSubmittedNonce ?? saved.submittedNonce, original.nonce);
      const replacement = mine(original);
      txs.delete(original.hash);
      assert.equal((await recover()).state, confirmed);
      if (name === 'commit') assert.equal(registration().commitTxHash, replacement.hash);
      else assert.equal(storage.size, 0);
    });
  }

  const manualOperations = [second.verifyRevealTransaction, second.recoverAddressChange, second.recoverRenewal, second.recoverTransfer];
  for (const [index, verify] of manualOperations.entries()) {
    const [name, submit, recover, pending, confirmed] = operations[index + 1];
    await scenario(name + ' manually recovers an older speed-up at the verified wallet-edited nonce', async () => {
      walletResponse = tx => {
        if (!tx.input.startsWith(methods['commit(bytes32)'])) tx.nonce = hex(BigInt(tx.nonce) + 1n);
        return tx.hash;
      };
      assert.equal((await submit()).state, pending);
      const original = sends.at(-1);
      const [saved] = storage.values();
      const wrongNonce = mine(original, { changes: { nonce: hex(BigInt(original.nonce) - 1n) }, status: '0x0' });
      await assert.rejects(verify(wrongNonce.hash), /does not match the saved intent/);
      assert.deepEqual([...storage.values()], [saved]);
      for (let index = 0; index < 12; index++) advance();
      const replacement = mine(original);
      txs.delete(original.hash);
      for (let index = 0; index < 17; index++) advance();
      assert.match((await recover()).state, /unknown/i);
      rpcHook = (method, [, full]) => {
        if (method === 'eth_getBlockByNumber') assert.equal(full, false, 'manual verification skips the historical scan');
      };
      const result = await verify(replacement.hash);
      assert.equal(result.state, confirmed);
      assert.equal(result.hash, replacement.hash);
      assert.equal(storage.size, 0);
      assert.equal(sends.length, name === 'reveal' ? 2 : 1);
    });
  }

  await scenario('pasting an identical paid renewal can show chain evidence without unlocking a hashless payment', async () => {
    const quote = await first.quoteRenewal(params);
    walletResponse = () => undefined;
    await assert.rejects(first.submitRenewal(quote), /no valid hash/);
    const [saved] = storage.values();
    const request = sends.at(-1);
    const mined = mine(request, { changes: { nonce: '0x2' } });
    const reverted = mine(request, { status: '0x0' });
    const withoutEvent = mine(request, { changes: { nonce: '0x3' }, event: false });
    assert.equal((await second.recoverRenewal(request.hash)).state, 'candidatePending');
    await assert.rejects(second.recoverRenewal(withoutEvent.hash), /Matching NameRenewed event missing/);
    assert.equal((await second.recoverRenewal(mined.hash)).state, 'candidateConfirmed');
    assert.equal((await second.recoverRenewal(reverted.hash)).state, 'candidateReverted');
    assert.deepEqual([...storage.values()], [saved]);
    await assert.rejects(second.submitRenewal(quote), /already pending/);
    assert.equal(sends.length, 1);
  });

  await scenario('the original wallet hash can bind an edited nonce for later manual cancellation', async () => {
    let original;
    walletResponse = tx => {
      original = { ...tx, nonce: '0x2' };
      txs.delete(tx.hash);
      return tx.hash;
    };
    assert.equal((await renew()).state, 'unknown');
    txs.set(original.hash, original);
    assert.equal((await second.recoverRenewal(original.hash)).state, 'candidatePending');
    assert.equal(JSON.parse([...storage.values()][0]).submittedNonce, '0x2');
    const cancelled = mine(original, { changes: { to: account, input: '0x', value: '0x0' }, event: false, gasUsed: '0x5208' });
    assert.equal((await second.recoverRenewal(cancelled.hash)).state, 'transactionCancelled');
    assert.equal(storage.size, 0);
    assert.equal(sends.length, 1);
  });

  for (const outcome of ['reverted', 'cancelled']) {
    await scenario('manual Reveal recovery preserves the secret after a verified ' + outcome + ' transaction', async () => {
      const quote = await matureCommitment();
      const { secret } = registration();
      await first.completeRegistration(quote);
      const original = sends.at(-1);
      const candidate = outcome === 'cancelled'
        ? mine(original, { changes: { to: account, input: '0x', value: '0x0' }, event: false, gasUsed: '0x5208' })
        : mine(original, { status: '0x0' });
      const result = await second.verifyRevealTransaction(candidate.hash);
      assert.equal(result.state, outcome === 'cancelled' ? 'revealCancelled' : 'revealReverted');
      assert.equal(registration().secret, secret);
      assert.equal(registration().reveal, null);
      assert.equal(sends.length, 2);
    });
  }

  await scenario('manual verification rejects malformed, unlinked cancellation, and noncanonical candidates', async () => {
    walletResponse = () => undefined;
    await assert.rejects(renew(), /no valid hash/);
    const [saved] = storage.values();
    const original = sends.at(-1);
    const cancellation = mine(original, { changes: { to: account, input: '0x', value: '0x0' }, event: false, gasUsed: '0x5208' });
    await assert.rejects(second.recoverRenewal('0x1234'), /64 hexadecimal digits/);
    await assert.rejects(second.recoverRenewal(original.hash + '\n'), /64 hexadecimal digits/);
    await assert.rejects(second.recoverRenewal(cancellation.hash), /does not match the saved intent/);
    await assert.rejects(second.recoverRenewal(hashOf('f')), /was not found/);
    const mined = mine(original, { finalize: false });
    rpcHook = method => { if (method === 'eth_getTransactionReceipt') throw new Error('RPC unavailable'); };
    await assert.rejects(second.recoverRenewal(mined.hash), /RPC unavailable/);
    rpcHook = null;
    blocks.pop();
    nextHash++;
    advance();
    assert.notEqual(head().hash, mined.blockHash);
    await assert.rejects(second.recoverRenewal(mined.hash), /no canonical receipt/);
    assert.deepEqual([...storage.values()], [saved]);
    assert.equal(sends.length, 1);
  });

  await scenario('an unlinked Reveal candidate stays unresolved without sending its secret to the RPC', async () => {
    const quote = await matureCommitment();
    walletResponse = () => undefined;
    assert.equal((await first.completeRegistration(quote)).state, 'revealUnknown');
    const [saved] = storage.values();
    const { secret } = registration();
    const mined = mine(sends.at(-1));
    rpcHook = (_method, args) => assert.ok(!JSON.stringify(args).includes(secret.slice(2)));
    assert.equal((await second.verifyRevealTransaction(mined.hash)).state, 'candidateConfirmed');
    assert.deepEqual([...storage.values()], [saved]);
    await assert.rejects(second.discardPendingRegistration(), /may still be submitted/);
    assert.equal(sends.length, 2);
  });

  await scenario('manual Reveal verification rechecks the signing anchor before clearing the secret', async () => {
    await first.completeRegistration(await matureCommitment());
    const [saved] = storage.values();
    const { anchorBlockNumber } = registration().reveal.anchor;
    const mined = mine(sends.at(-1));
    rpcHook = method => {
      if (method === 'eth_getTransactionReceipt') {
        const index = blocks.findIndex(block => block.number === anchorBlockNumber);
        blocks[index] = { ...blocks[index], hash: hashOf('f') };
      }
    };
    await assert.rejects(second.verifyRevealTransaction(mined.hash), /Local chain reset, reorganized/);
    assert.deepEqual([...storage.values()], [saved]);
    assert.equal(sends.length, 2);
  });

  for (const [name, submit, recover] of operations.filter(([name]) => ['Set Address', 'Transfer'].includes(name))) {
    await scenario(name + ' remains unresolved after a matching transaction at the requested nonce', async () => {
      walletResponse = tx => {
        txs.set(tx.hash, { ...tx, nonce: hex(BigInt(tx.nonce) + 1n) });
        return undefined;
      };
      if (name === 'Set Address') await assert.rejects(submit(), /Invalid transaction hash/);
      else assert.equal((await submit()).state, 'unknown');
      const original = sends.at(-1);
      const [saved] = storage.values();
      mine(original);
      assert.equal((await recover()).state, 'unknown');
      assert.deepEqual([...storage.values()], [saved]);
      assert.notEqual(txs.get(original.hash).nonce, original.nonce);
      await assert.rejects(second.submitCommitment(params), /saved .* is still pending/);
      assert.equal(sends.length, 1);
    });
  }

  await scenario('a legacy requested nonce and a missing original hash cannot establish a replacement', async () => {
    walletResponse = tx => { txs.delete(tx.hash); return tx.hash; };
    const [, submit, recover] = operations.find(([name]) => name === 'Set Address');
    assert.equal((await submit()).state, 'unknown');
    const [saved] = storage.values();
    assert.equal(JSON.parse(saved).nonce, sends.at(-1).nonce);
    assert.equal(JSON.parse(saved).submittedNonce, undefined);
    mine(sends.at(-1));
    assert.equal((await recover()).state, 'unknown');
    assert.deepEqual([...storage.values()], [saved]);
    assert.equal(sends.length, 1);
  });

  await scenario('a legacy verification marker still permits canonical cancellation', async () => {
    assert.equal((await renew()).state, 'pending');
    const [key] = storage.keys();
    const saved = JSON.parse(storage.get(key));
    assert.equal(saved.submittedNonce, saved.nonce);
    delete saved.submittedNonce;
    storage.set(key, JSON.stringify({ ...saved, nonceVerified: true }));
    const original = sends.at(-1);
    txs.delete(original.hash);
    mine(original, { changes: { to: account, input: '0x', value: '0x0' }, event: false, gasUsed: '0x5208' });
    assert.equal((await second.recoverRenewal()).state, 'transactionCancelled');
    assert.equal(storage.size, 0);
  });

  await scenario('a wallet-returned hash with a mismatched envelope does not bind a nonce', async () => {
    walletResponse = tx => {
      txs.set(tx.hash, { ...tx, nonce: '0x1', value: '0x2' });
      return tx.hash;
    };
    await assert.rejects(renew(), /does not match the saved intent/);
    const [saved] = storage.values();
    assert.equal(JSON.parse(saved).hash, sends.at(-1).hash);
    assert.equal(JSON.parse(saved).submittedNonce, undefined);
    await assert.rejects(second.recoverRenewal(), /does not match the saved intent/);
    await assert.rejects(second.submitCommitment(params), /Could not verify the saved renewal/);
    assert.deepEqual([...storage.values()], [saved]);
    assert.equal(sends.length, 1);
  });

  await scenario('a failed lookup and a changed anchor cannot persist a newly observed nonce', async () => {
    let original;
    walletResponse = tx => {
      original = { ...tx, nonce: '0x1' };
      txs.delete(tx.hash);
      return tx.hash;
    };
    assert.equal((await renew()).state, 'unknown');
    const [saved] = storage.values();
    txs.set(original.hash, original);
    rpcHook = method => {
      if (method === 'eth_getTransactionReceipt') throw new Error('RPC unavailable');
    };
    await assert.rejects(second.recoverRenewal(), /RPC unavailable/);
    assert.deepEqual([...storage.values()], [saved]);

    rpcHook = method => {
      if (method === 'eth_getTransactionReceipt') blocks[0] = { ...blocks[0], hash: hashOf('f') };
    };
    await assert.rejects(second.recoverRenewal(), /reset, reorganized/);
    assert.deepEqual([...storage.values()], [saved]);
    assert.equal(sends.length, 1);
  });

  await scenario('a wallet session change during nonce verification preserves the durable intent', async () => {
    const session = sessions.get('second');
    let original;
    walletResponse = tx => {
      original = tx;
      txs.delete(tx.hash);
      return tx.hash;
    };
    assert.equal((await renew()).state, 'unknown');
    const [saved] = storage.values();
    txs.set(original.hash, original);
    rpcHook = method => {
      if (method === 'eth_getTransactionReceipt') sessions.set('second', { ...session });
    };
    try {
      await assert.rejects(second.recoverRenewal(), /Wallet changed/);
      assert.deepEqual([...storage.values()], [saved]);
      assert.equal(sends.length, 1);
    } finally {
      sessions.set('second', session);
    }
  });

  async function uncertainCommit() {
    walletResponse = () => undefined;
    assert.equal((await first.submitCommitment(params)).state, 'unknown');
    assert.equal(registration().commitTxHash, null);
    return sends.at(-1);
  }

  await scenario('manual verification finds an exact canonical Commit older than 16 blocks', async () => {
    const tx = await uncertainCommit();
    const { secret, commitNonce } = registration();
    const mined = mine(tx, { replacement: false });
    advance(60n);
    for (let index = 0; index < 17; index++) advance();
    const result = await second.verifyCommitmentTransaction(mined.hash);
    assert.equal(result.state, 'committed');
    assert.equal(registration().commitTxHash, mined.hash);
    assert.equal(registration().commitNonce, commitNonce);
    assert.equal(registration().commitSubmittedNonce, undefined);
    assert.equal(registration().secret, secret);
    assert.equal((await first.checkPendingCommitment()).hash, mined.hash);
    assert.equal(sends.length, 1);
  });

  await scenario('a discovered Commit hash cannot establish the wallet nonce after a reorganization', async () => {
    const original = await uncertainCommit();
    const mined = mine(original, { replacement: false });
    assert.equal((await second.checkPendingCommitment()).hash, mined.hash);
    const [saved] = storage.values();
    assert.equal(JSON.parse(saved).commitSubmittedNonce, undefined);
    blocks.pop();
    txs.delete(original.hash);
    mine(original, { changes: { to: account, input: '0x', value: '0x0' }, event: false, gasUsed: '0x5208' });
    await assert.rejects(second.checkPendingCommitment(), /not found/);
    await assert.rejects(second.discardPendingRegistration(), /not found/);
    assert.deepEqual([...storage.values()], [saved]);
    assert.equal(sends.length, 1);
  });

  await scenario('automatic discovery verifies a hashless Commit beyond 16 blocks without its secret', async () => {
    const original = await uncertainCommit();
    const { secret } = registration();
    const mined = mine(original, { replacement: false });
    advance(60n);
    for (let index = 0; index < 17; index++) advance();
    let queries = 0;
    rpcHook = (method, args) => {
      assert.ok(!JSON.stringify(args).includes(secret.slice(2)));
      if (method === 'eth_getLogs' && args[0].topics[0] === events['NameCommitted(address,bytes32,uint256)']) {
        assert.deepEqual(args[0].topics, [events['NameCommitted(address,bytes32,uint256)'], indexed(account), registration().commitment]);
        assert.equal(args[0].address, contract);
        queries++;
      }
    };
    const result = await second.checkPendingCommitment();
    assert.equal(result.hash, mined.hash);
    assert.equal(result.state, 'committed');
    assert.equal(queries, 1);
    assert.equal(registration().secret, secret);
    assert.equal(registration().commitTxHash, mined.hash);
    assert.equal(registration().commitSubmittedNonce, undefined);
    assert.equal(sends.length, 1);
  });

  await scenario('automatic discovery ignores unrelated logs and verifies the sender, commitment and nonce of candidates', async () => {
    const original = await uncertainCommit();
    const wrongSender = mine(original, { changes: { from: recipient } });
    const wrongCommitment = mine(original, { changes: { input: methods['commit(bytes32)'] + 'b'.repeat(64) } });
    receipts.get(wrongCommitment.hash).logs[0].topics[2] = registration().commitment;
    const unrelated = mine(original, { changes: { nonce: '0x1' } });
    const wrongTopic = receipts.get(unrelated.hash).logs[0];
    wrongTopic.topics[2] = hashOf('f');
    const mined = mine(original, { replacement: false });
    const lookups = [];
    rpcHook = (method, [hash]) => { if (method === 'eth_getTransactionByHash') lookups.push(hash); };
    assert.equal((await second.checkPendingCommitment()).hash, mined.hash);
    assert.deepEqual(lookups, [wrongSender.hash, wrongCommitment.hash, mined.hash]);
    assert.equal(sends.length, 1);
  });

  await scenario('automatic discovery rejects an orphan receipt and keeps the original attempt', async () => {
    const original = await uncertainCommit();
    const saved = registration();
    const mined = mine(original, { finalize: false });
    const orphan = blocks.pop();
    nextHash++;
    assert.notEqual(advance().hash, orphan.hash);
    await assert.rejects(second.checkPendingCommitment(), /no canonical receipt/);
    assert.deepEqual(registration(), saved);
    blocks.pop();
    blocks.push(orphan);
    const minedNumber = mined.blockNumber;
    mined.blockNumber = hex(BigInt(minedNumber) + 1n);
    await assert.rejects(second.checkPendingCommitment(), /receipt block numbers disagree/);
    assert.deepEqual(registration(), saved);
    mined.blockNumber = minedNumber;
    // A matching index entry cannot substitute for the receipt event.
    const receipt = receipts.get(mined.hash);
    const hint = receipt.logs[0];
    let reads = 0;
    Object.defineProperty(receipt, 'logs', { get: () => ++reads === 1 ? [hint] : [] });
    await assert.rejects(second.checkPendingCommitment(), /Matching commitment event missing/);
    assert.deepEqual(registration(), saved);
  });

  await scenario('automatic discovery resumes after reload and restarts when a checkpoint is reorganized', async () => {
    const original = await uncertainCommit();
    for (let index = 0; index < 2050; index++) advance();
    const progress = await first.checkPendingCommitment();
    assert.deepEqual(progress.discovery, { block: hex(2063), complete: false });
    const oldCheckpoint = registration().commitDiscovery;
    const reloaded = await openTab('discovery-reload');
    sessions.set('discovery-reload', sessions.get('second'));
    const from = [];
    rpcHook = (method, [filter]) => { if (method === 'eth_getLogs' && filter.fromBlock) from.push(filter.fromBlock); };
    assert.equal((await reloaded.checkPendingCommitment()).discovery.complete, true);
    assert.deepEqual(from, [hex(2064)]);

    blocks = blocks.filter(block => BigInt(block.number) < BigInt(oldCheckpoint.anchorBlockNumber));
    nextHash++;
    const mined = mine(original, { replacement: false });
    assert.notEqual(head().hash, oldCheckpoint.anchorBlockHash);
    assert.equal((await reloaded.checkPendingCommitment()).hash, mined.hash);
    assert.equal(from[1], '0x10');
    assert.equal(registration().commitDiscovery, undefined);
  });

  await scenario('a reorganization during a search prevents advancing its checkpoint', async () => {
    await uncertainCommit();
    advance();
    const saved = registration();
    rpcHook = method => {
      if (method === 'eth_getLogs') {
        blocks.pop();
        nextHash++;
        advance();
      }
    };
    await assert.rejects(second.checkPendingCommitment(), /reset, reorganized/);
    assert.deepEqual(registration(), saved);
  });

  await scenario('discovery respects the candidate cap and resumes past checked log indices', async () => {
    const original = await uncertainCommit();
    for (let index = 1; index <= 7; index++) mine(original, { changes: { nonce: hex(index) } });
    const mined = mine(original, { replacement: false });
    const firstCheck = await second.checkPendingCommitment();
    assert.equal(firstCheck.state, 'unknown');
    assert.equal(firstCheck.discovery.complete, false);
    assert.equal(registration().commitDiscovery.logIndex, '0x0');
    assert.equal((await second.checkPendingCommitment()).hash, mined.hash);
  });

  await scenario('failed and timed-out discovery requests keep the checkpoint and lock out competing tabs', async t => {
    await uncertainCommit();
    await first.checkPendingCommitment();
    const saved = registration();
    advance();
    rpcHook = method => { if (method === 'eth_getLogs') throw new Error('RPC failure'); };
    await assert.rejects(second.checkPendingCommitment(), /RPC unavailable/);
    assert.deepEqual(registration(), saved);

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    rpcHook = method => {
      if (method === 'eth_getLogs') { entered.resolve(); return response.promise; }
    };
    const stopped = assert.rejects(first.checkPendingCommitment(), /budget reached/);
    await Promise.race([entered.promise, stopped.then(() => assert.fail('Discovery did not start'))]);
    await assert.rejects(second.checkPendingCommitment(), second.TransactionLockBusyError);
    t.mock.timers.tick(5000);
    await stopped;
    response.resolve();
    assert.deepEqual(registration(), saved);
    rpcHook = null;
    assert.equal((await second.checkPendingCommitment()).discovery.complete, true);
    assert.equal(registration().commitState, 'uncertain');
    await assert.rejects(second.discardPendingRegistration(), /still live or unresolved/);
    assert.equal(sends.length, 1);
  });

  for (const [field, value] of Object.entries({
    from: recipient, input: '0x01', to: recipient, nonce: '0x1', chainId: '0x1d', value: '0x1'
  })) {
    await scenario('manual verification rejects a Commit with incorrect ' + field, async () => {
      const tx = await uncertainCommit();
      const saved = [...storage.values()];
      const candidate = mine(tx, { changes: { [field]: value }, event: false });
      await assert.rejects(second.verifyCommitmentTransaction(candidate.hash), /does not match the saved intent/);
      assert.deepEqual([...storage.values()], saved);
      assert.equal(sends.length, 1);
    });
  }

  await scenario('manual verification reports a matching pending transaction or revert without adopting it', async () => {
    const tx = await uncertainCommit();
    const saved = [...storage.values()];
    assert.equal((await second.verifyCommitmentTransaction(tx.hash)).state, 'candidatePending');
    assert.deepEqual([...storage.values()], saved);
    mine(tx, { replacement: false, status: '0x0' });
    assert.equal((await second.verifyCommitmentTransaction(tx.hash)).state, 'candidateReverted');
    assert.deepEqual([...storage.values()], saved);
    await assert.rejects(second.discardPendingRegistration(), /still live or unresolved/);
    assert.equal(registration().commitTxHash, null);
    assert.equal(sends.length, 1);
  });

  await scenario('manual verification rejects missing, failed and orphaned receipts without changing the record', async () => {
    const tx = await uncertainCommit();
    const saved = [...storage.values()];
    await assert.rejects(second.verifyCommitmentTransaction('0x1234'), /64 hexadecimal digits/);
    await assert.rejects(second.verifyCommitmentTransaction(tx.hash + '\n'), /64 hexadecimal digits/);
    await assert.rejects(second.verifyCommitmentTransaction(hashOf('e')), /was not found/);
    rpcHook = method => { if (method === 'eth_getTransactionReceipt') throw new Error('RPC failure'); };
    await assert.rejects(second.verifyCommitmentTransaction(tx.hash), /RPC unavailable/);
    rpcHook = null;
    const mined = mine(tx, { replacement: false, event: false, finalize: false });
    await assert.rejects(second.verifyCommitmentTransaction(mined.hash), /Matching commitment event missing/);
    const orphan = blocks.pop();
    nextHash++;
    assert.notEqual(advance().hash, orphan.hash);
    await assert.rejects(second.verifyCommitmentTransaction(mined.hash), /no canonical receipt/);
    blocks[0] = { ...blocks[0], hash: hashOf('f') };
    await assert.rejects(second.verifyCommitmentTransaction(mined.hash), /Local chain reset/);
    assert.deepEqual([...storage.values()], saved);
    assert.equal(sends.length, 1);
  });

  await scenario('manual Commit verification cannot examine or settle a pending reveal', async () => {
    await first.completeRegistration(await matureCommitment());
    const saved = [...storage.values()];
    await assert.rejects(second.verifyCommitmentTransaction(sends.at(-1).hash), /pending Commit with no reveal/);
    assert.deepEqual([...storage.values()], saved);
    assert.equal(sends.length, 2);
  });

  await scenario('manual verification ignores a result when the wallet session changes', async () => {
    const tx = await uncertainCommit();
    const saved = [...storage.values()];
    const mined = mine(tx, { replacement: false });
    const originalSession = sessions.get('second');
    rpcHook = method => {
      if (method === 'eth_getTransactionReceipt') sessions.set('second', { ...originalSession });
    };
    try {
      await assert.rejects(second.verifyCommitmentTransaction(mined.hash), /Wallet changed/);
      assert.deepEqual([...storage.values()], saved);
    } finally {
      sessions.set('second', originalSession);
    }
  });

  await scenario('manual verification holds the shared lock and cannot overwrite a newer record', async () => {
    const tx = await uncertainCommit();
    const mined = mine(tx, { replacement: false });
    const [key] = storage.keys();
    const entry = Promise.withResolvers();
    const resume = Promise.withResolvers();
    rpcHook = method => {
      if (method === 'eth_getTransactionReceipt') { entry.resolve(); return resume.promise; }
    };
    const checked = assert.rejects(first.verifyCommitmentTransaction(mined.hash), /saved operation changed/);
    await Promise.race([entry.promise, checked.then(() => assert.fail('Receipt check did not start'))]);
    const newer = JSON.stringify({ ...registration(), commitFailure: [-32002] });
    try {
      await assert.rejects(second.verifyCommitmentTransaction(mined.hash), second.TransactionLockBusyError);
      storage.set(key, newer);
    } finally {
      resume.resolve();
      await checked;
    }
    assert.equal(storage.get(key), newer);
    assert.equal(sends.length, 1);
  });

  await scenario('a canonical wallet cancellation preserves the reveal secret', async () => {
    const quote = await matureCommitment();
    const { secret } = registration();
    walletResponse = tx => { tx.nonce = hex(BigInt(tx.nonce) + 1n); return tx.hash; };
    await first.completeRegistration(quote);
    const original = sends.at(-1);
    assert.equal(registration().reveal.submittedNonce, original.nonce);
    assert.notEqual(registration().reveal.nonce, original.nonce);
    txs.delete(original.hash);
    const cancellation = mine(original, { changes: { to: account, input: '0x', value: '0x0' }, event: false, gasUsed: '0x5208' });
    const result = await second.checkPendingCommitment();
    assert.equal(result.state, 'revealCancelled');
    assert.equal(result.hash, cancellation.hash);
    assert.equal(registration().secret, secret);
    assert.equal(registration().reveal, null);
  });

  await scenario('a hashless renewal with an edited nonce survives an unrelated revert and blocks retries', async () => {
    walletResponse = tx => {
      txs.set(tx.hash, { ...tx, nonce: '0x1' });
      throw new Error('Wallet transport interrupted');
    };
    await assert.rejects(renew(), /unresolved/);
    const [saved] = storage.values();
    const original = sends.at(-1);
    mine(original, { status: '0x0' });
    const recovered = await second.recoverRenewal();
    assert.equal(recovered.state, 'unknown');
    assert.match(recovered.detail, /submitted nonce could not be verified/);
    assert.deepEqual([...storage.values()], [saved]);
    assert.equal(txs.get(original.hash).nonce, '0x1');
    assert.equal(txs.get(original.hash).blockHash, null);
    await assert.rejects(second.submitRenewal(await second.quoteRenewal(params)), /already pending/);
    await assert.rejects(second.submitCommitment(params), /saved renewal is still pending/);
    assert.equal(sends.length, 1);
  });

  await scenario('a verified same-nonce renewal revert is terminal', async () => {
    assert.equal((await renew()).state, 'pending');
    const original = sends.at(-1);
    txs.delete(original.hash);
    const replacement = mine(original, { status: '0x0' });
    const recovered = await second.recoverRenewal();
    assert.equal(recovered.state, 'reverted');
    assert.equal(recovered.hash, replacement.hash);
    assert.equal(storage.size, 0);
  });

  await scenario('an unbound hashless reveal revert preserves the secret and reveal intent', async () => {
    const quote = await matureCommitment();
    const { secret } = registration();
    walletResponse = () => { throw new Error('Wallet transport interrupted'); };
    assert.equal((await first.completeRegistration(quote)).state, 'revealUnknown');
    mine(sends.at(-1), { status: '0x0' });
    assert.equal((await second.checkPendingCommitment()).state, 'revealUnknown');
    assert.equal(registration().secret, secret);
    assert.equal(registration().reveal.state, 'uncertain');
  });

  await scenario('a canonically verified reveal revert preserves the secret and clears only the reveal intent', async () => {
    const quote = await matureCommitment();
    const { secret } = registration();
    assert.equal((await first.completeRegistration(quote)).state, 'revealPending');
    mine(sends.at(-1), { replacement: false, status: '0x0' });
    assert.equal((await second.checkPendingCommitment()).state, 'revealReverted');
    assert.equal(registration().secret, secret);
    assert.equal(registration().reveal, null);
  });

  await scenario('inconsistent block and log positions leave a renewal recoverable', async () => {
    await renew();
    const tx = mine(sends.at(-1), { replacement: false });
    const saved = [...storage.entries()];
    const block = blockFor(tx.blockNumber);
    const receipt = receipts.get(tx.hash);
    for (const transactions of [[], [hashOf('f'), tx.hash]]) {
      block.transactions = transactions;
      await assert.rejects(second.recoverRenewal(), /canonical receipt position/);
      assert.deepEqual([...storage.entries()], saved);
    }
    block.transactions = [tx.hash];
    tx.transactionIndex = '0x1';
    await assert.rejects(second.recoverRenewal(), /receipt indices disagree/);
    assert.deepEqual([...storage.entries()], saved);
    tx.transactionIndex = '0x0';
    receipt.logs[0].transactionIndex = '0x1';
    await assert.rejects(second.recoverRenewal(), /Receipt log position/);
    assert.deepEqual([...storage.entries()], saved);
    receipt.logs[0].transactionIndex = '0x0';
    assert.equal((await second.recoverRenewal()).state, 'success');
    assert.equal(storage.size, 0);
    assert.equal(sends.length, 1);
  });

  await scenario('a stale receipt on a different branch does not hide a canonical replacement', async () => {
    await renew();
    const original = sends.at(-1);
    const replacement = mine(original);
    const orphanHash = hashOf('e');
    txs.set(original.hash, { ...original, blockHash: orphanHash });
    receipts.set(original.hash, {
      ...receipts.get(replacement.hash), transactionHash: original.hash, blockHash: orphanHash
    });
    assert.equal((await second.recoverRenewal()).hash, replacement.hash);
    assert.equal(storage.size, 0);
  });

  for (const [field, value] of Object.entries({ from: recipient, nonce: '0x1', input: '0x00', to: recipient, value: '0x2' })) {
    await scenario('wrong ' + field + ' leaves the payment unresolved', async () => {
      await renew();
      const original = sends.at(-1);
      txs.delete(original.hash);
      mine(original, { changes: { [field]: value }, event: false });
      minedNonce = 2n; // An advanced nonce alone cannot settle the intent.
      const saved = [...storage.values()][0];
      assert.equal((await second.recoverRenewal()).state, 'unknown');
      const [{ replacementCursor, ...intent }] = [...storage.values()].map(JSON.parse);
      assert.deepEqual(intent, JSON.parse(saved));
      if (replacementCursor) assert.ok(['from', 'nonce'].includes(field));
    });
  }

  await scenario('a hashless cancellation cannot prove the wallet used the saved nonce', async () => {
    walletResponse = () => { throw new Error('Wallet transport interrupted'); };
    await assert.rejects(renew(), /unresolved/);
    mine(sends.at(-1), { changes: { to: account, input: '0x', value: '0x0' }, event: false, gasUsed: '0x5208' });
    assert.equal((await second.recoverRenewal()).state, 'unknown');
    assert.equal(storage.size, 1);
  });

  await scenario('unrelated logs cannot select a replacement hash or replace the expected receipt event', async () => {
    await renew();
    const original = sends.at(-1);
    for (const nonce of ['0x0', '0x1']) mine(original, { changes: { from: recipient, nonce } });
    const replacement = mine(original, { event: false });
    const saved = [...storage.values()][0];
    await assert.rejects(second.recoverRenewal(), /Matching NameRenewed event missing/);
    assert.deepEqual([...storage.values()], [saved]);
    const receipt = receipts.get(replacement.hash);
    receipt.logs = [eventFor(replacement, blockFor(replacement.blockNumber))];
    assert.equal((await second.recoverRenewal()).hash, replacement.hash);
    assert.equal(logReads, 0, 'discovery inspects canonical transactions and their receipts');
  });

  await scenario('verified-nonce search resumes across reload and finds a replacement more than 16 blocks old', async () => {
    await renew();
    const original = sends.at(-1);
    const [key] = storage.keys();
    txs.delete(original.hash);
    for (let index = 0; index < 24; index++) advance();
    const replacement = mine(original);
    for (let index = 0; index < 17; index++) advance();
    const reads = [];
    rpcHook = (method, [tag, full]) => {
      if (method === 'eth_getBlockByNumber' && full) reads.push(BigInt(tag));
    };
    const firstBatch = await second.recoverRenewal();
    assert.equal(firstBatch.state, 'unknown');
    assert.match(firstBatch.detail, /through block 27.*remains unresolved/);
    assert.equal(reads.length, 12);
    assert.equal(reads[0], 16n);
    const saved = JSON.parse(storage.get(key));
    assert.deepEqual(saved.replacementCursor, { hash: original.hash, nonce: original.nonce,
      blockNumber: hex(27), blockHash: blockFor(hex(27)).hash });
    await assert.rejects(second.submitCommitment(params), /saved renewal is still pending/);
    assert.deepEqual(JSON.parse(storage.get(key)), saved);
    const reloaded = await openTab('reloaded-replacement');
    sessions.set('reloaded-replacement', sessions.get('second'));
    reads.length = 0;
    assert.match((await reloaded.recoverRenewal()).detail, /through block 39/);
    assert.equal(reads.length, 12);
    assert.equal(reads[0], 28n);
    assert.equal(JSON.parse(storage.get(key)).hash, original.hash);
    const settled = await reloaded.recoverRenewal();
    assert.equal(settled.hash, replacement.hash);
    assert.equal(settled.state, 'success');
    assert.equal(storage.size, 0);
    assert.equal(sends.length, 1);
  });

  await scenario('slow RPC saves a verified prefix beyond the old deadline and resumes at the next block', async t => {
    await renew();
    const original = sends.at(-1);
    const [key] = storage.keys();
    const saved = JSON.parse(storage.get(key));
    txs.delete(original.hash);
    for (let index = 0; index < 14; index++) advance();
    const replacement = mine(original);
    const fullReads = [];
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    rpcHook = (method, [tag, full]) => {
      now += 750;
      if (method === 'eth_getBlockByNumber' && full) fullReads.push(BigInt(tag));
    };

    const partial = await second.recoverRenewal();
    assert.equal(partial.state, 'unknown');
    assert.match(partial.detail, /verified through block.*remains unresolved/);
    assert.ok(fullReads.length * 750 > 5000, 'full block reads alone exceeded the former budget');
    assert.ok(fullReads.length < 12, 'observed latency limited the batch');
    const { replacementCursor, ...intent } = JSON.parse(storage.get(key));
    const last = fullReads.at(-1);
    assert.deepEqual(intent, saved);
    assert.deepEqual(replacementCursor, { hash: original.hash, nonce: original.nonce,
      blockNumber: hex(last), blockHash: blockFor(hex(last)).hash });

    rpcHook = (method, [tag, full]) => {
      if (method === 'eth_getBlockByNumber' && full) fullReads.push(BigInt(tag));
    };
    fullReads.length = 0;
    const settled = await first.recoverRenewal();
    assert.equal(fullReads[0], last + 1n);
    assert.equal(settled.hash, replacement.hash);
    assert.equal(settled.state, 'success');
    assert.equal(storage.size, 0);
    assert.equal(sends.length, 1);
  });

  for (const failure of ['missing block', 'RPC failure', 'checkpoint hash mismatch']) {
    await scenario('a ' + failure + ' after a contiguous prefix only saves a canonical checkpoint', async () => {
      await renew();
      const original = sends.at(-1);
      const [key] = storage.keys();
      const saved = JSON.parse(storage.get(key));
      txs.delete(original.hash);
      const tip = advance();
      const gap = advance();
      const replacement = mine(original);
      const tipIndex = blocks.indexOf(tip);
      const gapIndex = blocks.indexOf(gap);
      if (failure === 'missing block') blocks.splice(gapIndex, 1);
      rpcHook = (method, [tag, full]) => {
        if (method === 'eth_getBlockByNumber' && full && tag === gap.number && failure !== 'missing block') {
          if (failure === 'checkpoint hash mismatch') blocks[tipIndex] = { ...tip, hash: hashOf('e') };
          throw new Error('RPC failure');
        }
      };
      const partial = await second.recoverRenewal();
      assert.equal(partial.state, 'unknown');
      assert.match(partial.detail, /search paused/);
      const { replacementCursor, ...intent } = JSON.parse(storage.get(key));
      assert.deepEqual(intent, saved);
      assert.deepEqual(replacementCursor, failure === 'checkpoint hash mismatch' ? undefined : {
        hash: original.hash, nonce: original.nonce, blockNumber: tip.number, blockHash: tip.hash
      });

      if (failure === 'missing block') blocks.splice(gapIndex, 0, gap);
      blocks[tipIndex] = tip;
      const resumed = [];
      rpcHook = (method, [tag, full]) => {
        if (method === 'eth_getBlockByNumber' && full) resumed.push(tag);
      };
      assert.equal((await first.recoverRenewal()).hash, replacement.hash);
      assert.equal(resumed[0], replacementCursor ? gap.number : saved.anchorBlockNumber);
      assert.equal(sends.length, 1);
    });
  }

  await scenario('a timed-out scan saves only the verified prefix under the shared lock', async t => {
    await renew();
    const original = sends.at(-1);
    const [key] = storage.keys();
    const saved = JSON.parse(storage.get(key));
    txs.delete(original.hash);
    const tip = advance();
    const replacement = mine(original);
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    rpcHook = (method, [tag, full]) => {
      if (method === 'eth_getBlockByNumber' && full && tag === replacement.blockNumber) {
        entered.resolve();
        return response.promise;
      }
    };
    const recovery = first.recoverRenewal();
    await Promise.race([entered.promise, recovery.then(() => assert.fail('Historical block read did not start'))]);
    try {
      await assert.rejects(second.submitCommitment(params), second.TransactionLockBusyError);
      assert.deepEqual(JSON.parse(storage.get(key)), saved);
    } finally {
      now += 9000;
      t.mock.timers.tick(9000);
      const partial = await recovery;
      assert.equal(partial.state, 'unknown');
      assert.match(partial.detail, /search paused after verifying through block 17/);
      response.resolve();
    }
    const { replacementCursor, ...intent } = JSON.parse(storage.get(key));
    assert.deepEqual(intent, saved);
    assert.equal(replacementCursor.blockNumber, tip.number);
    assert.equal(replacementCursor.blockHash, tip.hash);

    const resumed = [];
    rpcHook = (method, [tag, full]) => {
      if (method === 'eth_getBlockByNumber' && full) resumed.push(tag);
    };
    assert.equal((await second.recoverRenewal()).hash, replacement.hash);
    assert.deepEqual(resumed, [replacement.blockNumber]);
    assert.equal(storage.size, 0);
    assert.equal(sends.length, 1);
  });

  await scenario('a complete scan without a match keeps the wallet hash and the payment blocked', async () => {
    await renew();
    const original = sends.at(-1);
    const [key] = storage.keys();
    const saved = JSON.parse(storage.get(key));
    txs.delete(original.hash);
    advance();
    minedNonce = BigInt(original.nonce) + 1n; // Fixture for nonce movement with no matching EVM transaction.

    assert.equal((await second.recoverRenewal()).state, 'unknown');
    const { replacementCursor, ...intent } = JSON.parse(storage.get(key));
    assert.deepEqual(intent, saved);
    assert.equal(replacementCursor.blockNumber, head().number);
    rpcHook = (method, [tag, full]) => {
      if (method === 'eth_getBlockByNumber') assert.equal(full, false, 'the verified head needs no rescan');
    };
    assert.equal((await first.recoverRenewal()).state, 'unknown');
    await assert.rejects(second.submitCommitment(params), /saved renewal is still pending/);
    assert.deepEqual(JSON.parse(storage.get(key)), { ...saved, replacementCursor });
    assert.equal(sends.length, 1);
  });

  await scenario('a displaced replacement cursor restarts from the signing anchor', async () => {
    await renew();
    const original = sends.at(-1);
    const [key] = storage.keys();
    txs.delete(original.hash);
    for (let index = 0; index < 13; index++) advance();
    const priorExpiry = expiry;
    mine(original);
    await second.recoverRenewal();
    const cursor = JSON.parse(storage.get(key)).replacementCursor;
    const oldAnchor = blocks[0];
    blocks = [oldAnchor];
    expiry = priorExpiry;
    const replacement = mine(original);
    while (BigInt(head().number) <= BigInt(cursor.blockNumber)) advance();
    assert.notEqual(blockFor(cursor.blockNumber).hash, cursor.blockHash);
    assert.deepEqual(blocks[0], oldAnchor);
    assert.equal((await second.recoverRenewal()).hash, replacement.hash);
    assert.equal(storage.size, 0);
  });

  for (const [name, submit, recover, , confirmed] of operations.slice(0, 2)) {
    await scenario(name + ' resumes the replacement search without changing its saved secret or wallet hash', async () => {
      await submit();
      const original = sends.at(-1);
      const { secret } = registration();
      txs.delete(original.hash);
      for (let index = 0; index < 13; index++) advance();
      const replacement = mine(original);
      assert.match((await recover()).detail, /through block/);
      const saved = registration();
      assert.equal(saved.secret, secret);
      if (name === 'commit') {
        assert.equal(saved.commitTxHash, original.hash);
        assert.equal(saved.replacementCursor.hash, original.hash);
      } else {
        assert.equal(saved.revealTxHash, original.hash);
        assert.equal(saved.reveal.replacementCursor.hash, original.hash);
      }
      const result = await recover();
      assert.equal(result.hash, replacement.hash);
      assert.equal(result.state, confirmed);
      if (name === 'commit') assert.equal(registration().replacementCursor, undefined);
      else assert.equal(storage.size, 0);
      assert.equal(sends.length, name === 'reveal' ? 2 : 1);
    });
  }

  await scenario('pruned data, rate limiting and invalid parent links do not advance the replacement cursor', async () => {
    await renew();
    const original = sends.at(-1);
    txs.delete(original.hash);
    for (let index = 0; index < 15; index++) advance();
    const replacement = mine(original, { finalize: false });
    await second.recoverRenewal();
    const saved = [...storage.values()][0];
    const next = blockFor(hex(28));
    const index = blocks.indexOf(next);
    blocks.splice(index, 1);
    assert.match((await second.recoverRenewal()).detail, /search paused/);
    blocks.splice(index, 0, next);
    rpcHook = (method, [tag, full]) => {
      if (method === 'eth_getBlockByNumber' && tag === next.number && full) throw new Error('Rate limited (429)');
    };
    assert.match((await second.recoverRenewal()).detail, /search paused/);
    rpcHook = null;
    const parent = next.parentHash;
    next.parentHash = hashOf('f');
    assert.match((await second.recoverRenewal()).detail, /search paused/);
    next.parentHash = parent;
    assert.deepEqual([...storage.values()], [saved]);
    assert.equal((await second.recoverRenewal()).state, 'finalityPending');
    assert.deepEqual([...storage.values()], [saved]);
    await assert.rejects(second.submitCommitment(params), /still pending or unresolved/);
    advance();
    assert.equal((await second.recoverRenewal()).hash, replacement.hash);
    assert.equal(storage.size, 0);
    assert.equal(sends.length, 1);
  });

  await scenario('duplicate candidates at a verified nonce cannot settle or advance the search', async () => {
    await renew();
    const original = sends.at(-1);
    txs.delete(original.hash);
    const replacement = mine(original);
    blockFor(replacement.blockNumber).transactions.push({ ...replacement });
    const saved = [...storage.values()];
    assert.match((await second.recoverRenewal()).detail, /Conflicting transactions/);
    assert.deepEqual([...storage.values()], saved);
    await assert.rejects(second.submitCommitment(params), /still pending or unresolved/);
    assert.equal(sends.length, 1);
  });

  await scenario('a wallet hash that never established a submitted nonce cannot start a historical scan', async () => {
    walletResponse = tx => { txs.delete(tx.hash); return tx.hash; };
    assert.equal((await renew()).state, 'unknown');
    mine(sends.at(-1));
    const saved = [...storage.values()];
    rpcHook = (method, [, full]) => {
      if (method === 'eth_getBlockByNumber') assert.equal(full, false);
    };
    assert.match((await second.recoverRenewal()).detail, /submitted nonce could not be verified/);
    assert.deepEqual([...storage.values()], saved);
  });

  await scenario('immediate reveal recovery rejects a same-chain reset and retains the secret', async () => {
    const quote = await matureCommitment();
    const { secret } = registration();
    walletResponse = tx => {
      blocks = [{ ...blocks[0], hash: hashOf('f') }];
      mine(tx, { replacement: false, status: '0x0' });
      return tx.hash;
    };
    await assert.rejects(first.completeRegistration(quote), /Local chain reset/);
    assert.equal(registration().secret, secret);
    assert.equal(registration().reveal.state, 'submitted');
  });

  await scenario('a reorganization preserving the commit anchor cannot settle a reveal from its replaced signing head', async () => {
    const quote = await matureCommitment();
    const { secret, anchorBlockHash } = registration();
    const signingHead = head();
    walletResponse = tx => {
      const { anchor } = registration().reveal;
      assert.deepEqual(anchor, { anchorBlockNumber: signingHead.number, anchorBlockHash: signingHead.hash });
      blocks.pop();
      assert.equal(blocks[0].hash, anchorBlockHash);
      mine(tx, { replacement: false, status: '0x0' });
      return tx.hash;
    };
    await assert.rejects(first.completeRegistration(quote), /Local chain reset/);
    await assert.rejects(second.checkPendingCommitment(), /Local chain reset/);
    assert.equal(registration().reveal.anchor.anchorBlockHash, signingHead.hash);
    assert.equal(registration().reveal.state, 'submitted');
    assert.equal(registration().secret, secret);
  });

  await scenario('long commitment history resumes in bounded batches across tabs and permits unrelated writes', async () => {
    await first.submitCommitment(params);
    const mined = mine(sends.at(-1), { replacement: false });
    for (let index = 0; index < 4100; index++) advance();
    const ranges = [];
    rpcHook = (method, [filter]) => {
      if (method === 'eth_getLogs' && filter.fromBlock) ranges.push([BigInt(filter.fromBlock), BigInt(filter.toBlock)]);
    };
    const { secret } = registration();
    assert.equal((await first.checkPendingCommitment()).state, 'historyPending');
    assert.deepEqual(ranges, [[17n, 2064n]]);
    assert.equal(registration().commitHistory.anchorBlockHash, blockFor(hex(2064)).hash);
    assert.equal((await second.submitRenewal(await second.quoteRenewal(params))).state, 'pending');
    assert.equal(ranges.length, 1, 'the shared gate checks only the mined commit');
    assert.equal((await second.checkPendingCommitment()).state, 'historyPending');
    assert.deepEqual(ranges.at(-1), [2065n, 4112n]);
    assert.equal((await first.checkPendingCommitment()).state, 'committed');
    assert.deepEqual(ranges.at(-1), [4113n, BigInt(head().number)]);
    assert.equal(registration().secret, secret);
    assert.equal(registration().commitTxHash, mined.hash);
  });

  await scenario('a reorganized history checkpoint restarts at the canonical commit receipt', async () => {
    await first.submitCommitment(params);
    mine(sends.at(-1), { replacement: false });
    for (let index = 0; index < 2100; index++) advance();
    assert.equal((await first.checkPendingCommitment()).state, 'historyPending');
    const saved = registration().commitHistory;
    const height = BigInt(head().number);
    blocks = blocks.filter(block => BigInt(block.number) < BigInt(saved.anchorBlockNumber));
    nextHash++;
    while (BigInt(head().number) < height) advance();
    const ranges = [];
    rpcHook = (method, [filter]) => {
      if (method === 'eth_getLogs' && filter.fromBlock) ranges.push(filter.fromBlock);
    };
    assert.equal((await second.checkPendingCommitment()).state, 'historyPending');
    assert.deepEqual(ranges, ['0x11']);
    assert.notEqual(registration().commitHistory.anchorBlockHash, saved.anchorBlockHash);
    assert.equal((await second.checkPendingCommitment()).state, 'committed');
  });

  await scenario('an unverified cached event cannot authorize reveal or discard', async () => {
    await matureCommitment();
    const [key] = storage.keys();
    const saved = registration();
    saved.commitHistory.last.logIndex = '0x1';
    storage.set(key, JSON.stringify(saved));
    await assert.rejects(second.quoteRegistration(), /Saved commitment event could not be verified/);
    await assert.rejects(second.discardPendingRegistration(), /Saved commitment event could not be verified/);
    assert.equal(registration().secret, saved.secret);
    assert.equal(sends.length, 1);
  });

  await scenario('replacement recovery and a competing renewal produce only one wallet payment', async () => {
    const oldQuote = await second.quoteRenewal(params);
    await renew();
    const replacement = mine(sends.at(-1));
    const entered = Promise.withResolvers();
    const reply = Promise.withResolvers();
    rpcHook = (method, [hash]) => {
      if (method === 'eth_getTransactionReceipt' && hash === replacement.hash) {
        entered.resolve();
        return reply.promise;
      }
    };
    const recovery = first.recoverRenewal();
    await Promise.race([entered.promise, recovery.then(() => assert.fail('Replacement lookup did not start'))]);
    try {
      await assert.rejects(second.submitRenewal(oldQuote), second.TransactionLockBusyError);
    } finally {
      reply.resolve();
      assert.equal((await recovery).state, 'success');
    }
    await assert.rejects(second.submitRenewal(oldQuote), /renewal quote changed/i);
    assert.equal(sends.length, 1);
    assert.equal(storage.size, 0);
  });

  await scenario('manual renewal verification holds the shared lock and cannot bypass a changed saved record', async () => {
    await renew();
    const [key] = storage.keys();
    const replacement = mine(sends.at(-1));
    const entered = Promise.withResolvers();
    const reply = Promise.withResolvers();
    rpcHook = (method, [hash]) => {
      if (method === 'eth_getTransactionReceipt' && hash === replacement.hash) { entered.resolve(); return reply.promise; }
    };
    const checked = assert.rejects(first.recoverRenewal(replacement.hash), /saved operation changed/);
    await Promise.race([entered.promise, checked.then(() => assert.fail('Receipt check did not start'))]);
    const changed = JSON.stringify({ ...JSON.parse(storage.get(key)), hash: hashOf('f') });
    try {
      await assert.rejects(second.submitCommitment(params), second.TransactionLockBusyError);
      storage.set(key, changed);
    } finally {
      reply.resolve();
      await checked;
    }
    assert.equal(storage.get(key), changed);
    assert.equal(sends.length, 1);
  });
});

test('recovery enforces a shared request cap and cuts off a stalled read', async t => {
  let calls = 0;
  const counted = createRecoveryBudget(async () => ++calls);
  for (let index = 0; index < 56; index++) await counted.request('read', []);
  await assert.rejects(counted.request('read', []), /request budget reached/);
  assert.equal(calls, 56);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = createRecoveryBudget(() => new Promise(() => {}));
  const failure = assert.rejects(stalled.request('read', []), /time budget reached/);
  t.mock.timers.tick(5000);
  await failure;
});

test('Genesis keeps the same deadline and read reserve when historical scanning starts', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const budget = createRecoveryBudget(async () => 'ok', '0x1d');
  now = 9000;
  const scan = budget.startHistoricalScan(28);
  await budget.read(28, () => undefined);
  await assert.rejects(scan.request('read', []), /request budget reached/);
  now = 10000;
  await assert.rejects(scan.request('read', []), /time budget reached/);
  now = 14999;
  assert.equal(await budget.request('read', []), 'ok');
  now = 15000;
  await assert.rejects(budget.request('read', []), /time budget reached/);
});

test('a stalled Genesis RPC is aborted at 15 seconds', async t => {
  t.mock.method(performance, 'now', () => 0);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const budget = createRecoveryBudget(() => undefined, '0x1d');
  let signal;
  const pending = budget.read(1, requestSignal => {
    signal = requestSignal;
    return new Promise(() => {});
  });
  const failure = assert.rejects(pending, /time budget reached/);
  t.mock.timers.tick(14999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await failure;
  assert.equal(signal.aborted, true);
});

test('Genesis recovery uses the real fixed-pair verifier with deterministic RPC fixtures', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'helyx-genesis-recovery-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  const deployment = { address: contract, deploymentTxHash: hashOf('d'), runtimeCodeSha256: abi.runtimeCodeSha256 };
  for (const file of [...modules, 'registry.local', 'genesis-verification', 'commitment']) {
    copyFileSync(new URL(file + '.js', source), join(folder, file + '.js'));
  }
  // Inject spent reads into the real signing budget for the exhaustion case.
  const registration = join(folder, 'registration.js');
  writeFileSync(registration, readFileSync(registration, 'utf8')
    .replace('createRecoveryBudget,', 'createRecoveryBudget as makeBudget,') + `
      function createRecoveryBudget(rpc, chain, options) {
        const budget = makeBudget(rpc, chain, options);
        if (options) globalThis.genesisSigningBudgetSetup?.(budget);
        return budget;
      }
    `);
  mkdirSync(join(folder, 'vendor'));
  copyFileSync(new URL('vendor/keccak256.js', source), join(folder, 'vendor', 'keccak256.js'));
  copyFileSync(new URL('primary-name.js', source), join(folder, 'primary-name.js'));
  writeFileSync(join(folder, 'registry.production.js'),
    readFileSync(new URL('registry.production.js', source), 'utf8').replace(/^  deployment$/m,
      '  deployment: { ...' + JSON.stringify(deployment) + ', blockNumber: 16n, blockHash: ' + JSON.stringify(hashOf('1')) + ' }'));
  const config = join(folder, 'registry.local.js');
  writeFileSync(config, readFileSync(config, 'utf8').replace("walletNetworkMode = 'local'", "walletNetworkMode = 'production'")
    .replace('privateGenesisTestAccounts = Object.freeze([])', 'privateGenesisTestAccounts = Object.freeze([' + JSON.stringify(account) + '])'));
  writeFileSync(join(folder, 'wallet.js'), 'export const getWalletSession = () => globalThis.genesisRecoverySession;');
  t.after(() => { delete globalThis.genesisRecoverySession; });
  const { recoverOperation, recoverTransaction, recheckRecovery, createRecoveryBudget: createGenesisBudget } =
    await import(pathToFileURL(join(folder, 'transaction-recovery.js')).href);
  async function loadApi(dir) {
    return Object.assign({}, ...await Promise.all([...modules, 'primary-name'].map(name =>
      import(pathToFileURL(join(dir, name + '.js')).href))));
  }
  async function publicBuild(signing) {
    const dir = folder + (signing ? '-public' : '-paused');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    cpSync(folder, dir, { recursive: true });
    writeFileSync(join(dir, 'registry.local.js'), readFileSync(config, 'utf8')
      .replace('Object.freeze([' + JSON.stringify(account) + '])', 'Object.freeze([])'));
    if (signing) {
      const production = join(dir, 'registry.production.js');
      writeFileSync(production, readFileSync(production, 'utf8').replace('writesEnabled: false', 'writesEnabled: true'));
    }
    return loadApi(dir);
  }
  const api = await loadApi(folder);
  const publicApi = await publicBuild(true);
  const pausedApi = await publicBuild(false);
  const privateOrigin = 'http://127.0.0.1:8766';
  const publicOrigin = 'https://helyxnames.helyxlab.workers.dev';
  const { calculateCommitment } = await import(pathToFileURL(join(folder, 'commitment.js')).href);
  const genesisAbi = { ...JSON.parse(readFileSync(new URL('abi/GL1Names.v5.1.json', source))), runtimeCodeSha256: abi.runtimeCodeSha256 };
  const methods = genesisAbi.methodIdentifiers;
  const event = name => genesisAbi.eventIdentifiers[name];
  const genesisChain = '0x1d';
  const originalHash = hashOf('a');
  const replacementHash = hashOf('b');
  const anchor = { number: '0x10', hash: hashOf('1'), parentHash: hashOf('0'), timestamp: '0x100', transactions: [] };
  const included = { number: '0x11', hash: hashOf('2'), parentHash: anchor.hash, timestamp: '0x101', transactions: [] };
  const descendant = { number: '0x12', hash: hashOf('3'), parentHash: included.hash, timestamp: '0x102', transactions: [] };
  const record = Object.freeze({ chainId: genesisChain, contract, account, deploymentTxHash: deployment.deploymentTxHash,
    anchorBlockNumber: anchor.number, anchorBlockHash: anchor.hash });
  const intent = Object.freeze({ hash: originalHash, input: '0x1234', value: 7n, nonce: '0x4' });
  const session = Object.freeze({ account, chainId: genesisChain, provider: { request() { assert.fail('Unexpected wallet RPC'); } } });
  const tx = { hash: originalHash, from: account, to: contract, input: intent.input, value: '0x7', nonce: '0x5', chainId: genesisChain,
    blockNumber: included.number, blockHash: included.hash, transactionIndex: '0x0' };
  const setMined = (changes = {}, status = '0x1') => {
    const mined = { ...tx, ...changes };
    const { blockHash, blockNumber, transactionIndex, from, to } = mined;
    const receipt = { transactionHash: mined.hash, blockHash, blockNumber, transactionIndex, from, to, status,
      gasUsed: to === account ? '0x5208' : '0x9000', contractAddress: null, logs: [] };
    if (status === '0x1' && to === contract) {
      receipt.logs.push({ transactionHash: mined.hash, blockHash, blockNumber, transactionIndex,
        address: contract, topics: [hashOf('9')], data: '0x', logIndex: '0x0', removed: false });
    }
    return {
      txs: new Map([[mined.hash, mined]]), receipts: new Map([[mined.hash, receipt]]),
      blocks: [anchor, { ...included, transactions: [mined] }, descendant]
    };
  };
  const storage = new Map();
  const locks = new Set();
  const tokenId = '0xb39c69d9bdfcadf79b415157306eba32f393029bfec231cd5c189873801c44ee';
  for (const [name, value] of [
    ['location', { origin: privateOrigin }],
    ['top', globalThis],
    ['isSecureContext', true],
    ['localStorage', { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key) }],
    ['navigator', { locks: { async request(key, options, callback) {
      assert.deepEqual(options, { mode: 'exclusive', ifAvailable: true });
      if (locks.has(key)) return callback(null);
      locks.add(key);
      try { return await callback({ name: key }); } finally { locks.delete(key); }
    } } }]
  ]) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  }
  let snapshot, hook, calls, historyLogs, commitProbe, delayRpc;

  const pair = ['evm.genesisl1.firsttensor.com', 'evm.vicky.gl1infra.online'];
  t.mock.method(globalThis, 'fetch', async (endpoint, options) => {
    if (endpoint.protocol === 'file:') {
      assert.ok(endpoint.pathname.endsWith('/abi/GL1Names.v5.1.json'));
      return { ok: true, json: async () => genesisAbi };
    }
    const { id, method, params } = JSON.parse(options.body);
    assert.ok(pair.includes(endpoint.hostname), 'Settlement must stay on the fixed pair');
    assert.ok(options.signal instanceof AbortSignal);
    const witness = endpoint.hostname === pair[1];
    calls.push({ method, params, witness });
    if (delayRpc) await delayRpc(method);
    let result;
    switch (method) {
      case 'eth_chainId': result = genesisChain; break;
      case 'eth_blockNumber': result = snapshot.blocks.at(-1).number; break;
      case 'eth_getBlockByNumber': {
        const [height, full] = params;
        const block = height === 'latest' ? snapshot.blocks.at(-1) : snapshot.blocks.find(block => block.number === height);
        result = block && { ...block, transactions: full ? block.transactions : block.transactions.map(tx => tx.hash) };
        break;
      }
      case 'eth_getTransactionByHash': result = snapshot.txs.get(params[0]); break;
      case 'eth_getTransactionReceipt': result = snapshot.receipts.get(params[0]); break;
      case 'eth_getTransactionCount': result = snapshot.receipts.size ? '0x6' : '0x5'; break;
      case 'eth_getBalance':
        assert.equal(params[0], account);
        assert.equal(params[1].requireCanonical, true);
        result = '0xa0'; break;
      case 'eth_getCode':
        assert.equal(params[1].requireCanonical, true);
        assert.ok(snapshot.blocks.some(block => block.hash === params[1].blockHash));
        result = params[0] === contract ? code : '0x';
        break;
      case 'eth_getLogs': {
        const [filter] = params;
        result = historyLogs.filter(log => filter.blockHash ? log.blockHash === filter.blockHash
          : BigInt(log.blockNumber) >= BigInt(filter.fromBlock) && BigInt(log.blockNumber) <= BigInt(filter.toBlock));
        break;
      }
      case 'eth_call': {
        const [call, ref] = params;
        assert.equal(call.to, contract);
        assert.equal(ref.requireCanonical, true);
        assert.ok(snapshot.blocks.some(block => block.hash === ref.blockHash));
        switch (call.data.slice(0, 10)) {
          case methods['idOf(string)']: result = tokenId; break;
          case methods['ownerOf(uint256)']:
          case methods['resolve(string)']: result = '0x' + word(account); break;
          case methods['expiries(uint256)']: result = '0x' + word(999); break;
          case methods['registrationVersions(uint256)']: result = '0x' + word(1); break;
          case methods['available(string)']: result = '0x' + word(1); break;
          case methods['rentPrice(string,uint256)']: result = '0x' + word(7); break;
          case methods['renew(string,uint256,uint256)']:
          case methods['safeTransferFrom(address,address,uint256)']:
          case methods['setAddr(string,address)']: result = '0x'; break;
          case methods['cancelCommitment(bytes32)']: result = commitProbe; break;
          default: assert.fail('Unexpected contract call ' + call.data.slice(0, 10));
        }
        break;
      }
      default: assert.fail('Unexpected recovery RPC ' + method);
    }
    result = hook?.(method, params, witness, result) ?? result;
    if (result instanceof Error) {
      return { ok: true, json: async () => ({ jsonrpc: '2.0', id, error: { code: 3, data: result.message } }) };
    }
    return { ok: true, json: async () => ({ jsonrpc: '2.0', id, result: result ?? null }) };
  });

  const budget = () => createGenesisBudget(() => assert.fail('Genesis recovery must use the fixed pair.'), genesisChain);
  const check = (saved = intent, candidateHash, context = record, attempt = budget()) =>
    recoverOperation(attempt, context, saved, candidateHash);
  async function scenario(name, run, origin = privateOrigin) {
    await t.test(name, async sub => {
      globalThis.genesisRecoverySession = session;
      snapshot = setMined();
      calls = [];
      historyLogs = [];
      commitProbe = '0x';
      storage.clear();
      hook = undefined;
      delayRpc = undefined;
      globalThis.location = { origin };
      try { await run(sub); } finally { globalThis.location = { origin: privateOrigin }; }
    });
  }

  await scenario('agreement includes positioned receipt logs and paired anchor and block rechecks', async () => {
    const result = await check();
    assert.equal(result.state, 'success');
    assert.equal(result.submittedNonce, '0x5');
    assert.equal(result.receipt.logs[0].blockHash, included.hash);
    assert.equal(result.receipt.logs[0].transactionIndex, '0x0');
    assert.equal(calls.length, 29);
    for (const witness of [false, true]) {
      assert.equal(calls.filter(call => call.witness === witness && call.params[0] === anchor.number).length, 2);
    }
    await assert.rejects(recheckRecovery(budget().request, record, result), /corroborated rechecks/);
  });
  await scenario('a corroborated revert keeps its outcome and verified nonce distinct', async () => {
    snapshot = setMined({}, '0x0');
    const result = await recoverTransaction(budget(), record, intent);
    assert.equal(result.state, 'reverted');
    assert.equal(result.receipt.status, '0x0');
    assert.equal(result.submittedNonce, '0x5');
  });
  await scenario('a pasted matching hash without binding is review-only', async () => {
    const result = await check({ ...intent, hash: null, submittedNonce: '0x5', nonceVerified: true }, originalHash);
    assert.equal(result.reviewState, 'candidateConfirmed');
    assert.equal(result.submittedNonce, undefined);
  });
  await scenario('intent mismatch is rejected', async () => {
    await assert.rejects(check({ ...intent, value: 8n }), /saved intent/);
  });
  await scenario('unsupported chain and mismatched or missing deployment fail before RPC', async () => {
    for (const [changes, message] of [[{ chainId: '0x1' }, /chain/],
      [{ deploymentTxHash: undefined }, /deployment identity/], [{ deploymentTxHash: hashOf('e') }, /deployment identity/],
      [{ contract: recipient }, /deployment identity/]]) {
      await assert.rejects(check(intent, undefined, { ...record, ...changes }), message);
    }
    assert.equal(calls.length, 0);
  });

  for (const [name, alter] of [
    ['wrong provider chain', (method, _, witness) => witness && method === 'eth_chainId' ? '0x1' : undefined],
    ['conflicting receipt', (method, _, witness, result) => witness && method === 'eth_getTransactionReceipt'
      ? { ...result, status: '0x0', logs: [] } : undefined],
    ['unavailable receipt', (method, _, witness) => {
      if (witness && method === 'eth_getTransactionReceipt') throw new Error('offline');
    }],
    ['wrong pinned registry runtime', (method, _, witness) => witness && method === 'eth_getCode' ? '0x61ff' : undefined],
    ['changed signing anchor', (method, params, witness, block) =>
      witness && method === 'eth_getBlockByNumber' && params[0] === anchor.number
        && calls.filter(call => call.witness && call.params[0] === anchor.number).length === 2 ? { ...block, hash: hashOf('4') } : undefined],
    ['changed descendant in final recheck', (method, params, witness, block) =>
      witness && method === 'eth_getBlockByNumber' && params[0] === descendant.number
        && calls.filter(call => call.witness && call.params[0] === descendant.number).length === 3 ? { ...block, hash: hashOf('4') } : undefined]
  ]) {
    await scenario(name + ' leaves the operation unresolved', async () => {
      hook = alter;
      const result = await check();
      assert.equal(result.state, 'unknown');
      assert.equal(result.hash, originalHash);
      assert.equal(result.submittedNonce, undefined);
      assert.equal(result.replacementCursor, undefined);
    });
  }

  await scenario('dual pending lookups can bind a nonce, disagreement cannot', async () => {
    snapshot = { txs: new Map([[originalHash, { ...tx, blockNumber: null, blockHash: null, transactionIndex: null }]]),
      receipts: new Map(), blocks: [anchor] };
    const result = await check();
    assert.equal(result.state, 'pending');
    assert.equal(result.submittedNonce, '0x5');
    hook = (method, _, witness, value) => witness && method === 'eth_getTransactionByHash' ? { ...value, nonce: '0x6' } : undefined;
    const conflict = await check();
    assert.equal(conflict.state, 'unknown');
    assert.equal(conflict.submittedNonce, undefined);
  });

  await scenario('replacement and cancellation require a previously corroborated nonce and matching code evidence', async () => {
    snapshot = setMined({ hash: replacementHash });
    const saved = { ...intent, submittedNonce: '0x5' };
    assert.equal((await check({ ...intent, nonce: '0x5', nonceVerified: true })).state, 'unknown');
    assert.equal((await check(saved)).hash, replacementHash);
    snapshot = setMined({ hash: replacementHash, to: account, input: '0x', value: '0x0' });
    assert.equal((await check(saved)).state, 'transactionCancelled');
    assert.equal((await check(saved, replacementHash)).state, 'transactionCancelled');
    hook = (method, params, witness) => witness && method === 'eth_getCode' && params[0] === account ? '0x6000' : undefined;
    assert.equal((await check(saved)).state, 'unknown');
    assert.equal((await check(saved, replacementHash)).state, 'unknown');
  });

  await scenario('a primary omission cannot move the cursor past a replacement', async () => {
    snapshot = setMined({ hash: replacementHash });
    const saved = { ...intent, submittedNonce: '0x5' };
    hook = (method, [height, full], witness, block) =>
      method === 'eth_getBlockByNumber' && height === included.number && full && !witness
        ? { ...block, transactions: [] } : undefined;

    const pending = await check(saved);
    assert.equal(pending.state, 'unknown');
    assert.equal(pending.replacementCursor?.blockNumber, anchor.number);

    hook = undefined;
    const recovered = await check({ ...saved, replacementCursor: pending.replacementCursor });
    assert.equal(recovered.state, 'success');
    assert.equal(recovered.hash, replacementHash);
  });

  await scenario('matching transaction hashes with conflicting nonces cannot advance the cursor', async () => {
    snapshot = setMined({ hash: replacementHash });
    hook = (method, [height, full], witness, block) =>
      method === 'eth_getBlockByNumber' && height === included.number && full && !witness
        ? { ...block, transactions: block.transactions.map(transaction => ({ ...transaction, nonce: '0x6' })) }
        : undefined;
    const result = await check({ ...intent, submittedNonce: '0x5' });
    assert.equal(result.state, 'unknown');
    assert.equal(result.replacementCursor?.blockNumber, anchor.number);
  });

  await scenario('Genesis ignores an older cursor with only hash corroboration', async () => {
    snapshot = setMined({ hash: replacementHash });
    const saved = { ...intent, submittedNonce: '0x5', replacementCursor: {
      hash: originalHash, nonce: '0x5', blockNumber: descendant.number, blockHash: descendant.hash
    } };
    const recovered = await check(saved);
    assert.equal(recovered.state, 'success');
    assert.equal(recovered.hash, replacementHash);
  });

  await scenario('budget exhaustion preserves just the corroborated prefix and later attempts resume', async () => {
    snapshot = setMined({ hash: replacementHash });
    // The primary reports an advanced account nonce, but the replacement is not
    // visible yet. Empty blocks are safe to checkpoint only when both agree.
    snapshot.blocks[1].transactions = [];
    const saved = { ...intent, submittedNonce: '0x5' };
    const firstBudget = budget();
    await firstBudget.read(16, () => undefined);
    const first = await check(saved, undefined, record, firstBudget);
    assert.equal(first.replacementCursor?.blockNumber, anchor.number);
    assert.ok(!calls.some(call => call.witness && call.params[0] === included.number && call.params[1] === true),
      'the exhausted discovery budget must keep the settlement reserve intact');

    const nextBudget = budget();
    await nextBudget.read(16, () => undefined);
    calls = [];
    const next = await check({ ...saved, replacementCursor: first.replacementCursor }, undefined, record, nextBudget);
    assert.equal(next.replacementCursor?.blockNumber, included.number);
    assert.ok(!calls.some(call => call.params[0] === anchor.number && call.params[1] === true));
    assert.deepEqual(calls.filter(call => call.params[1] === true).map(call => [call.params[0], call.witness]),
      [[included.number, false], [included.number, true]]);
    const last = await check({ ...saved, replacementCursor: next.replacementCursor });
    assert.equal(last.replacementCursor?.blockNumber, descendant.number);
  });

  await scenario('the shared settlement transport rejects wallet or write methods before fetch', async () => {
    const { createGenesisSettlementClients } = await import(pathToFileURL(join(folder, 'registry.production.js')).href);
    const signal = new AbortController().signal;
    for (const client of createGenesisSettlementClients()) {
      await assert.rejects(client('eth_sendTransaction', [], { signal }), /Unsupported Genesis settlement RPC method/);
    }
    assert.equal(calls.length, 0);
  });

  await scenario('a second saved signing anchor must remain canonical on both providers', async () => {
    const earlier = { ...anchor, number: '0xf', hash: anchor.parentHash };
    snapshot.blocks.unshift(earlier);
    const reveal = { anchor: { anchorBlockNumber: anchor.number, anchorBlockHash: anchor.hash } };
    hook = (method, params, witness, block) => witness && method === 'eth_getBlockByNumber' && params[0] === anchor.number
      && calls.some(call => call.method === 'eth_getCode') ? { ...block, hash: hashOf('4') } : undefined;
    const result = await check(intent, undefined, {
      ...record, anchorBlockNumber: earlier.number, anchorBlockHash: earlier.hash, reveal
    });
    assert.equal(result.state, 'unknown');
    assert.equal(result.submittedNonce, undefined);
  });

  await scenario('wallet session changes prevent a recoverable result', async () => {
    hook = method => {
      if (method === 'eth_getTransactionReceipt') globalThis.genesisRecoverySession = { ...session, account: recipient };
    };
    await assert.rejects(check(), /Wallet session changed/);
  });

  await scenario('an already spent attempt budget cannot pass final rechecks', async () => {
    const attempt = budget();
    await attempt.read(28, () => undefined);
    const result = await check(intent, undefined, record, attempt);
    assert.equal(result.state, 'unknown');
    assert.equal(result.submittedNonce, undefined);
    assert.equal(calls.length, 5, 'stop before the 16 evidence requests if rechecks will not fit');
    await assert.rejects(attempt.read(24, () => assert.fail('budget reset')), /budget reached/);
  });
  const prefix = { ...record, label: params.label, nonce: '0x5', hash: originalHash };
  const addressData = address => methods['setAddr(string,address)'] + word(64) + word(address) + labelData;
  const operations = [
    ['renewal', 'recoverRenewal', { ...params, id: BigInt(tokenId).toString(), owner: account, expiry: '500', version: '1', price: '7' },
      methods['renew(string,uint256,uint256)'] + word(96) + word(1) + word(1) + labelData, '0x7',
      [event('NameRenewed(uint256,string,uint256)'), tokenId], '0x' + word(64) + word(year + 500n) + labelData],
    ...[recipient, '0x' + '0'.repeat(40)].map(address => ['address', 'recoverAddressChange', { address },
      addressData(address), '0x0', [event('AddrChanged(uint256,address)'), tokenId], '0x' + word(address)]),
    ['transfer', 'recoverTransfer', { recipient, tokenId },
      methods['safeTransferFrom(address,address,uint256)'] + word(account) + word(recipient) + word(tokenId), '0x0',
      [event('Transfer(address,address,uint256)'), '0x' + word(account), '0x' + word(recipient), tokenId], '0x']
  ];
  function store(operation, fields) {
    const key = api.pendingOperationKey(operation, record);
    storage.set(key, JSON.stringify({ ...prefix, ...fields }));
    return key;
  }
  function mineOperation(input, value, topics, data, changes = {}) {
    snapshot = setMined({ input, value, ...changes });
    Object.assign(snapshot.receipts.values().next().value.logs[0], { topics, data });
  }

  function privateWallet(send, { keepHistory = false, walletChain = genesisChain, walletAccounts = [account],
    beforeSigningBlock } = {}) {
    if (!keepHistory) {
      snapshot.txs.clear();
      snapshot.receipts.clear();
      const now = BigInt(Math.floor(Date.now() / 1000));
      snapshot.blocks = snapshot.blocks.map((block, index) => ({ ...block, transactions: [],
        timestamp: hex(now - 45n + BigInt(index) * 15n) }));
      hook = (method, [call]) => method === 'eth_call' && call.data.startsWith(methods['expiries(uint256)'])
        ? '0x' + word(now + year) : undefined;
    }
    globalThis.genesisRecoverySession = { ...session, provider: { async request({ method, params }) {
      if (method === 'eth_accounts') return walletAccounts;
      if (method === 'eth_chainId') return walletChain;
      if (method === 'eth_getBlockByNumber') {
        beforeSigningBlock?.();
        return snapshot.blocks.find(block => block.number === params[0]);
      }
      if (method === 'eth_getCode') return code;
      assert.equal(method, 'eth_sendTransaction');
      assert.ok(locks.size, 'the wallet is called under the account Web Lock');
      return send(params[0]);
    } } };
  }

  await scenario('private write authorization requires the exact top-level loopback origin, account, and network', async () => {
    const failSend = () => assert.fail('Unauthorized wallet prompt');
    privateWallet(failSend);
    const wallet = globalThis.genesisRecoverySession;
    for (const origin of ['http://localhost:8766', 'http://127.0.0.1:8000', 'https://127.0.0.1:8766',
      'https://helyx.example', 'null']) {
      globalThis.location = { origin };
      try { await assert.rejects(api.clearPrimaryName(), /writes are disabled/); }
      finally { globalThis.location = { origin: 'http://127.0.0.1:8766' }; }
    }
    globalThis.top = {};
    try { await assert.rejects(api.clearPrimaryName(), /writes are disabled/); }
    finally { globalThis.top = globalThis; }
    globalThis.genesisRecoverySession = { ...wallet, account: recipient };
    await assert.rejects(api.clearPrimaryName(), /allowlisted/);
    globalThis.genesisRecoverySession = { ...wallet, chainId: '0x7a69' };
    await assert.rejects(api.clearPrimaryName(), /Genesis L1 chain 29/);
    await assert.rejects(api.recoverPrimaryName(), /Genesis L1 chain 29/);
    privateWallet(failSend, { walletChain: '0x7a69' });
    await assert.rejects(api.clearPrimaryName(), /network changed/);
    privateWallet(failSend, { walletAccounts: [recipient] });
    await assert.rejects(api.clearPrimaryName(), /account or network changed/);
    assert.equal(calls.length, 0);
    assert.equal(storage.size, 0);
  });

  await scenario('the public build requires the exact secure top-level origin and a valid Genesis wallet', async () => {
    privateWallet(() => assert.fail('Unauthorized wallet prompt'));
    const wallet = globalThis.genesisRecoverySession;
    for (const origin of ['http://helyxnames.helyxlab.workers.dev', publicOrigin + ':8766',
      publicOrigin + '.example', privateOrigin, 'null']) {
      globalThis.location = { origin };
      await assert.rejects(publicApi.clearPrimaryName(), /writes are disabled/);
      await assert.rejects(publicApi.recoverPrimaryName(), /writes are disabled/);
    }
    globalThis.location = { origin: publicOrigin };
    for (const [property, invalid, previous] of [['top', {}, globalThis], ['isSecureContext', false, true]]) {
      globalThis[property] = invalid;
      try {
        await assert.rejects(publicApi.clearPrimaryName(), /writes are disabled/);
        await assert.rejects(pausedApi.recoverPrimaryName(), /writes are disabled/);
      } finally { globalThis[property] = previous; }
    }
    for (const changes of [{ account: '' }, { account: '0x' + '0'.repeat(40) }, { account: '0x123' }, { provider: {} }]) {
      globalThis.genesisRecoverySession = { ...wallet, ...changes };
      await assert.rejects(publicApi.clearPrimaryName(), /authorized Genesis/);
      await assert.rejects(pausedApi.recoverPrimaryName(), /authorized Genesis/);
    }
    globalThis.genesisRecoverySession = { ...wallet, chainId: '0x7a69' };
    await assert.rejects(publicApi.clearPrimaryName(), /chain 29/);
    await assert.rejects(pausedApi.recoverPrimaryName(), /chain 29/);
    assert.equal(calls.length, 0);
    assert.equal(storage.size, 0);
  }, publicOrigin);

  await scenario('the paused build rejects all signing entry points before wallet or RPC reads', async () => {
    for (const [method, ...args] of [
      ['submitCommitment', params], ['completeRegistration', {}], ['submitRenewal', {}],
      ['submitTransfer', {}], ['submitAddressChange', { address: recipient }],
      ['submitAddressChange', { address: '0x' + '0'.repeat(40) }],
      ['setPrimaryName', params.label], ['clearPrimaryName']
    ]) {
      await assert.rejects(pausedApi[method](...args), /transactions are paused/);
    }
    assert.equal(calls.length, 0);
    assert.equal(storage.size, 0);
  }, publicOrigin);

  await scenario('public signing fails closed without Web Locks or durable storage', async t => {
    privateWallet(() => assert.fail('Unsafe wallet prompt'));
    const navigatorWithLocks = globalThis.navigator;
    globalThis.navigator = {};
    try { await assert.rejects(publicApi.clearPrimaryName(), /Web Locks/); }
    finally { globalThis.navigator = navigatorWithLocks; }
    const read = t.mock.method(localStorage, 'getItem', () => { throw new Error('Storage unavailable'); });
    await assert.rejects(publicApi.clearPrimaryName(), /storage unavailable/i);
    read.mock.restore();
    t.mock.method(localStorage, 'setItem', () => { throw new Error('Storage unavailable'); });
    await assert.rejects(publicApi.clearPrimaryName(), /Cannot persist primary name update/);
    assert.equal(storage.size, 0);
  }, publicOrigin);

  await scenario('public authorization is rechecked after persistence and rolls back before any wallet request', async t => {
    privateWallet(() => assert.fail('Changed authorization reached the wallet'));
    t.mock.method(localStorage, 'setItem', (key, value) => {
      storage.set(key, value);
      globalThis.isSecureContext = false;
    });
    try { await assert.rejects(publicApi.clearPrimaryName(), /writes are disabled/); }
    finally { globalThis.isSecureContext = true; }
    assert.equal(storage.size, 0);
  }, publicOrigin);

  await scenario('a Genesis RPC chain, deployment, or pending nonce conflict stops before signing', async () => {
    privateWallet(() => assert.fail('Conflicting data reached the wallet prompt'));
    for (const [methodToAlter, override] of [['eth_chainId', () => '0x7a69'],
      ['eth_getBlockByNumber', block => ({ ...block, hash: hashOf('9') })], ['eth_getCode', () => '0x60ff'],
      ['eth_getTransactionCount', () => '0x25']]) {
      hook = (method, _, witness, result) => witness && method === methodToAlter ? override(result) : undefined;
      await assert.rejects(api.clearPrimaryName(), /RPCs disagree/);
      assert.equal(storage.size, 0);
    }
  });

  await scenario('account changes during the Genesis wallet signing preflight cannot prompt or create an attempt', async () => {
    privateWallet(() => assert.fail('Stale session reached the wallet prompt'), {
      beforeSigningBlock() { globalThis.genesisRecoverySession = { ...session, account: recipient }; }
    });
    await assert.rejects(api.clearPrimaryName(), /Wallet changed/);
    assert.equal(storage.size, 0);
  });

  await scenario('public signing aborts if the wallet changes account or chain during preflight', async () => {
    for (const changes of [{ account: recipient }, { chainId: '0x7a69' }]) {
      privateWallet(() => assert.fail('Stale session reached the wallet prompt'), {
        beforeSigningBlock() { globalThis.genesisRecoverySession = { ...globalThis.genesisRecoverySession, ...changes }; }
      });
      await assert.rejects(publicApi.clearPrimaryName(), /Wallet changed/);
      assert.equal(storage.size, 0);
    }
  }, publicOrigin);

  function signingClock(t) {
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    return {
      now: () => elapsed,
      advance(ms) {
        elapsed += ms;
        t.mock.timers.tick(ms);
      }
    };
  }

  function observeAuthorization(t, onRead) {
    const provider = globalThis.genesisRecoverySession.provider;
    const request = provider.request;
    let accountChecks = 0;
    t.mock.method(provider, 'request', function (call) {
      if (call.method === 'eth_accounts') accountChecks++;
      return onRead(call.method, accountChecks) ?? request.call(this, call);
    });
    return () => accountChecks;
  }

  async function waitForRead(started, operation) {
    await Promise.race([started.promise, operation.then(() => assert.fail('Expected preflight read did not start'))]);
  }

  await scenario('a slow initial signing authorization can succeed within the Genesis deadline', async t => {
    const clock = signingClock(t);
    const started = Promise.withResolvers();
    const accounts = Promise.withResolvers();
    let prompts = 0;
    privateWallet(() => { prompts++; return null; });
    // The operation checks authorization twice when building the initial context.
    observeAuthorization(t, (method, count) => {
      if (method !== 'eth_accounts' || count !== 3) return;
      started.resolve();
      return accounts.promise;
    });
    const submission = api.clearPrimaryName();
    await waitForRead(started, submission);
    clock.advance(7000);
    assert.equal(prompts, 0);
    accounts.resolve([account]);
    assert.equal((await submission).state, 'unknown'); // Mock wallet returns no hash.
    assert.equal(prompts, 1);
  });

  await scenario('slow paired signing reads succeed and still recheck both checkpoint blocks', async t => {
    const clock = signingClock(t);
    const started = Promise.withResolvers();
    const codeReady = Promise.withResolvers();
    let codeReads = 0;
    let prompts = 0;
    privateWallet(() => { prompts++; return null; });
    const accountChecks = observeAuthorization(t, () => {});
    delayRpc = method => {
      if (accountChecks() !== 3 || method !== 'eth_getCode') return;
      if (++codeReads === 2) started.resolve();
      return codeReady.promise;
    };
    const submission = api.clearPrimaryName();
    await waitForRead(started, submission);
    const firstRecheck = calls.length;
    clock.advance(7000);
    codeReady.resolve();
    assert.equal((await submission).state, 'unknown');
    assert.equal(prompts, 1);
    for (const { number } of [included, descendant]) {
      assert.deepEqual(calls.slice(firstRecheck)
        .filter(call => call.method === 'eth_getBlockByNumber' && call.params[0] === number)
        .map(call => call.witness), [false, true]);
    }
    assert.equal(accountChecks(), 4);
  });

  await scenario('combined paired delays and late final wallet authorization cannot prompt after 15 seconds', async t => {
    const clock = signingClock(t);
    const started = Promise.withResolvers();
    const accounts = Promise.withResolvers();
    let prompts = 0;
    privateWallet(() => { prompts++; });
    const accountChecks = observeAuthorization(t, (method, count) => {
      if (method !== 'eth_accounts' || count !== 4) return;
      started.resolve();
      return accounts.promise;
    });
    delayRpc = method => {
      if (accountChecks() === 3 && method === 'eth_getCode') clock.advance(4000);
    };
    const submission = api.clearPrimaryName();
    await waitForRead(started, submission);
    assert.equal(clock.now(), 8000);
    const blocked = assert.rejects(submission, /time budget reached|Wallet verification timed out/);
    clock.advance(6999);
    assert.equal(prompts, 0);
    clock.advance(1);
    await blocked;
    accounts.resolve([account]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prompts, 0);
    assert.equal(storage.size, 0);
    assert.equal(locks.size, 0);
  });

  await scenario('a standalone wallet read retains its ten-second limit during Genesis signing', async t => {
    const clock = signingClock(t);
    const started = Promise.withResolvers();
    const accounts = Promise.withResolvers();
    let prompts = 0;
    privateWallet(() => { prompts++; });
    observeAuthorization(t, (method, count) => {
      if (method !== 'eth_accounts' || count !== 3) return;
      started.resolve();
      return accounts.promise;
    });
    const submission = api.clearPrimaryName();
    await waitForRead(started, submission);
    const blocked = assert.rejects(submission, /Wallet verification timed out \(eth_accounts\)/);
    clock.advance(10000);
    await blocked;
    accounts.resolve([account]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prompts, 0);
    assert.equal(storage.size, 0);
  });

  for (const [method, changed] of [['eth_accounts', [recipient]], ['eth_chainId', '0x7a69']]) {
    await scenario('a changed ' + method + ' response during delayed final authorization prevents signing', async t => {
      const clock = signingClock(t);
      const started = Promise.withResolvers();
      const response = Promise.withResolvers();
      let prompts = 0;
      privateWallet(() => { prompts++; });
      observeAuthorization(t, (reading, count) => {
        if (reading !== method || count !== 4) return;
        started.resolve();
        return response.promise;
      });
      const submission = api.clearPrimaryName();
      await waitForRead(started, submission);
      clock.advance(3000);
      response.resolve(changed);
      await assert.rejects(submission, /Wallet account or network changed/);
      assert.equal(prompts, 0);
      assert.equal(storage.size, 0);
    });
  }

  await scenario('the signing attempt stops if the remaining read budget cannot cover the paired rechecks', async t => {
    let prompts = 0;
    privateWallet(() => { prompts++; });
    const accountChecks = observeAuthorization(t, () => {});
    t.after(() => { delete globalThis.genesisSigningBudgetSetup; });
    let firstSigningRead;
    globalThis.genesisSigningBudgetSetup = budget => {
      firstSigningRead = calls.length;
      void budget.read(45, () => undefined);
    };
    await assert.rejects(api.clearPrimaryName(), /request budget reached/);
    assert.equal(calls.slice(firstSigningRead).length, 10);
    assert.equal(accountChecks(), 3, 'the final authorization cannot bypass missing paired rechecks');
    assert.equal(prompts, 0);
    assert.equal(storage.size, 0);
  });

  await scenario('disagreement on a paired signing recheck prevents a prompt after valid earlier reads', async t => {
    const clock = signingClock(t);
    let prompts = 0;
    let descendantReads = 0;
    privateWallet(() => { prompts++; });
    const accountChecks = observeAuthorization(t, () => {});
    hook = (method, [tag], witness, block) => {
      if (accountChecks() !== 3 || method !== 'eth_getBlockByNumber' || tag !== descendant.number || !witness) return;
      if (++descendantReads !== 2) return;
      clock.advance(7000);
      return { ...block, hash: hashOf('9') };
    };
    await assert.rejects(api.clearPrimaryName(), /Genesis RPCs disagree/);
    assert.equal(prompts, 0);
    assert.equal(storage.size, 0);
  });

  await scenario('deadline expiry during persistence removes only the newly saved operation under the lock', async t => {
    const clock = signingClock(t);
    let prompts = 0;
    privateWallet(() => { prompts++; });
    const key = api.pendingOperationKey('primaryName', record);
    const otherKey = api.pendingOperationKey('primaryName', { ...record, account: recipient });
    storage.set(otherKey, 'another account’s record');
    const save = localStorage.setItem;
    t.mock.method(localStorage, 'setItem', (savedKey, value) => {
      save(savedKey, value);
      clock.advance(15000);
    });
    const remove = localStorage.removeItem;
    t.mock.method(localStorage, 'removeItem', removedKey => {
      assert.equal(removedKey, key);
      assert.equal(locks.size, 1);
      remove(removedKey);
    });
    await assert.rejects(api.clearPrimaryName(), /time budget reached/);
    assert.equal(prompts, 0);
    assert.equal(storage.has(key), false);
    assert.equal(storage.get(otherKey), 'another account’s record');
  });

  await scenario('pre-submission rollback retains a record changed during persistence', async t => {
    const clock = signingClock(t);
    privateWallet(() => assert.fail('Expired preflight reached the wallet'));
    let changed;
    t.mock.method(localStorage, 'setItem', (key, value) => {
      changed = JSON.stringify({ ...JSON.parse(value), hash: originalHash });
      storage.set(key, changed);
      clock.advance(15000);
    });
    await assert.rejects(api.clearPrimaryName(), /time budget reached/);
    assert.equal(storage.get(api.pendingOperationKey('primaryName', record)), changed);
  });

  await scenario('storage failure during rollback leaves the pending record in place', async t => {
    const clock = signingClock(t);
    privateWallet(() => assert.fail('Expired preflight reached the wallet'));
    t.mock.method(localStorage, 'setItem', (key, value) => {
      storage.set(key, value);
      clock.advance(15000);
    });
    t.mock.method(localStorage, 'removeItem', () => { throw new Error('Storage unavailable'); });
    await assert.rejects(api.clearPrimaryName(), /time budget reached/);
    assert.equal(JSON.parse(storage.get(api.pendingOperationKey('primaryName', record))).hash, null);
  });

  for (const [mode, client, origin] of [['private', api, privateOrigin], ['public', publicApi, publicOrigin]]) {
    for (const [name, operation, prepare, submit, selector] of [
      ['Commit', 'registration', null, client => client.submitCommitment(params), 'commit(bytes32)'],
      ['Renewal', 'renewal', client => client.quoteRenewal(params), (client, quote) => client.submitRenewal(quote), 'renew(string,uint256,uint256)'],
      ['Set Address', 'address', client => client.quoteAddressChange(params.label, recipient), (client, quote) => client.submitAddressChange(quote), 'setAddr(string,address)'],
      ['Clear Address', 'address', client => client.quoteClearAddress(params.label), (client, quote) => client.submitAddressChange(quote), 'setAddr(string,address)'],
      ['Transfer', 'transfer', client => client.quoteTransfer(params.label, recipient), (client, quote) => client.submitTransfer(quote), 'safeTransferFrom(address,address,uint256)'],
      ['Set Primary Name', 'primaryName', null, client => client.setPrimaryName(params.label), 'setPrimaryName(string)'],
      ['Clear Primary Name', 'primaryName', null, client => client.clearPrimaryName(), 'clearPrimaryName()']
    ]) {
      await scenario(mode + ' Genesis signing preserves the ' + name + ' intent after an ambiguous wallet response', async t => {
        const clock = signingClock(t);
        const prompts = [];
        const key = api.pendingOperationKey(operation, record);
        privateWallet(tx => {
          prompts.push({ tx, saved: JSON.parse(storage.get(key)), locked: locks.size });
          clock.advance(15000);
          throw new Error('Wallet transport interrupted');
        });
        const quote = await prepare?.(client);
        const result = await submit(client, quote).catch(error => {
          assert.match(error.message, /unresolved|outcome unknown/);
          return { state: 'unknown' };
        });
        assert.equal(result.state, 'unknown');
        assert.ok(storage.has(key));
        await assert.rejects(submit(client, quote), /pending|recover/i);
        assert.equal(prompts.length, 1);
        const [{ tx, saved, locked }] = prompts;
        assert.equal(locked, 1);
        assert.deepEqual([tx.chainId, tx.from, tx.to, tx.nonce], [genesisChain, account, contract, '0x5']);
        assert.equal(tx.value, operation === 'renewal' ? '0x7' : '0x0');
        assert.ok(tx.data.startsWith(methods[selector]));
        if (operation === 'address') assert.equal(tx.data, addressData(saved.address));
        assert.equal(saved.chainId, genesisChain);
        assert.equal(saved.deploymentTxHash, deployment.deploymentTxHash);
        assert.equal(saved.anchorBlockHash, included.hash);
        if (operation === 'registration') {
          assert.equal(saved.commitState, 'requesting');
          assert.equal(tx.data, methods[selector] + saved.commitment.slice(2));
          assert.ok(!JSON.stringify(calls).includes(saved.secret.slice(2)));
        } else {
          assert.equal(saved.hash, null);
        }
      }, origin);
    }
  }

  await scenario('Commit restores its prepared record and secret when the deadline expires before submission', async t => {
    const clock = signingClock(t);
    privateWallet(() => assert.fail('Expired preflight reached the wallet'));
    const key = api.pendingOperationKey('registration', record);
    let prepared;
    t.mock.method(localStorage, 'setItem', (savedKey, value) => {
      const state = JSON.parse(value).commitState;
      if (!prepared && state === 'prepared') {
        prepared = '\n' + value + '\n';
        storage.set(savedKey, prepared);
        return;
      }
      storage.set(savedKey, value);
      if (state === 'requesting') clock.advance(15000);
    });
    await assert.rejects(api.submitCommitment(params), /time budget reached/);
    assert.ok(JSON.parse(prepared).secret);
    assert.equal(storage.get(key), prepared);
  });

  await scenario('a Genesis hash returned after a wallet change stays with the original account and waits for paired recovery', async () => {
    privateWallet(() => {
      globalThis.genesisRecoverySession = { ...session, account: recipient };
      return originalHash;
    });
    const wallet = globalThis.genesisRecoverySession;
    await assert.rejects(api.clearPrimaryName(), /Wallet session changed|Wallet changed/);
    const key = api.pendingOperationKey('primaryName', record);
    const saved = JSON.parse(storage.get(key));
    assert.equal(saved.account, account);
    assert.equal(saved.hash, originalHash);
    globalThis.genesisRecoverySession = wallet;
    const input = methods['clearPrimaryName()'];
    mineOperation(input, '0x0', [event('PrimaryNameCleared(address)'), '0x' + word(account)], '0x');
    // The attempt was anchored at included, so keep that canonical block when mining.
    hook = (method, _, witness, receipt) => witness && method === 'eth_getTransactionReceipt'
      ? { ...receipt, status: '0x0', logs: [] } : undefined;
    assert.equal((await api.recoverPrimaryName()).state, 'unknown');
    assert.deepEqual(JSON.parse(storage.get(key)), saved);
    hook = undefined;
    assert.equal((await api.recoverPrimaryName()).state, 'success');
    assert.equal(storage.has(key), false);
  });

  for (const [operation, method, fields, input, value, topics, data] of operations) {
    await scenario('Genesis operation ' + operation + (fields.address?.endsWith('0000') ? ' clear' : '') + ' settles only with its event', async () => {
      const key = store(operation, fields);
      mineOperation(input, value, topics, data);
      const logs = snapshot.receipts.get(originalHash).logs;
      snapshot.receipts.get(originalHash).logs = [];
      const invalid = await api[method]().catch(() => ({ state: 'unknown' }));
      assert.equal(invalid.state, 'unknown');
      assert.ok(storage.has(key));
      snapshot.receipts.get(originalHash).logs = logs;
      const result = await api[method]();
      assert.equal(result.state, 'success');
      assert.equal(storage.has(key), false);
      assert.ok(calls.some(call => call.witness && call.method === 'eth_getTransactionReceipt'));
    });
  }

  await scenario('Genesis operation rechecks the pending record and wallet before deleting it', async () => {
    const [, method, fields, input, value, topics, data] = operations[1];
    const key = store('address', fields);
    mineOperation(input, value, topics, data);
    const saved = storage.get(key);
    hook = method => {
      if (method === 'eth_call') storage.set(key, JSON.stringify({ ...JSON.parse(saved), hash: replacementHash }));
    };
    await assert.rejects(api[method](), /saved operation changed/);
    assert.equal(JSON.parse(storage.get(key)).hash, replacementHash);
    storage.set(key, saved);
    hook = method => {
      if (method === 'eth_call') globalThis.genesisRecoverySession = { ...session, account: recipient };
    };
    await assert.rejects(api[method](), /Wallet session changed/);
    assert.equal(storage.get(key), saved);
  });

  await scenario('conflicting address events and a changed final block keep the operation pending', async () => {
    const [, method, fields, input, value, topics, data] = operations[1];
    const key = store('address', fields);
    mineOperation(input, value, topics, data);
    const saved = storage.get(key);
    hook = (method, _, witness, receipt) => witness && method === 'eth_getTransactionReceipt'
      ? { ...receipt, logs: [{ ...receipt.logs[0], data: '0x' + word(account) }] } : undefined;
    assert.equal((await api[method]()).state, 'unknown');
    assert.equal(storage.get(key), saved);

    calls = [];
    hook = (method, [tag], witness, block) => witness && method === 'eth_getBlockByNumber'
      && tag === descendant.number && calls.some(call => call.method === 'eth_call') ? { ...block, hash: hashOf('6') } : undefined;
    assert.equal((await api[method]()).state, 'unknown');
    assert.equal(storage.get(key), saved);
    assert.ok(calls.length <= 56);
  });

  await scenario('Genesis operation recovery holds the existing account lock across verification', async () => {
    const [operation, method, fields, input, value, topics, data] = operations[0];
    const key = store(operation, fields);
    mineOperation(input, value, topics, data);
    await api.withTransactionLock(record, async () => {
      await assert.rejects(api[method](), /another tab/);
      assert.ok(storage.has(key));
    });
    assert.equal((await api[method]()).state, 'success');
  });

  await scenario('after reload into the paused build, paired recovery settles a public pending write under the same lock', async () => {
    const input = methods['clearPrimaryName()'];
    const key = publicApi.pendingOperationKey('primaryName', record);
    privateWallet(() => originalHash);
    const wallet = globalThis.genesisRecoverySession;
    assert.equal((await publicApi.clearPrimaryName()).state, 'unknown');
    const pending = storage.get(key);
    assert.equal(JSON.parse(pending).hash, originalHash);
    assert.equal(pausedApi.pendingOperationKey('primaryName', record), key);
    const timestamp = snapshot.blocks[1].timestamp;
    mineOperation(input, '0x0', [event('PrimaryNameCleared(address)'), '0x' + word(account)], '0x');
    snapshot.blocks[1].timestamp = timestamp;
    globalThis.genesisRecoverySession = { ...wallet, account: recipient };
    assert.equal((await pausedApi.recoverPrimaryName()).state, 'none');
    assert.equal(storage.get(key), pending);
    globalThis.genesisRecoverySession = wallet;
    await publicApi.withTransactionLock(record, async () => {
      await assert.rejects(pausedApi.recoverPrimaryName(), /another tab/);
    });
    hook = (method, _, witness, receipt) => witness && method === 'eth_getTransactionReceipt'
      ? { ...receipt, status: '0x0', logs: [] } : undefined;
    assert.equal((await pausedApi.recoverPrimaryName()).state, 'unknown');
    assert.equal(storage.get(key), pending);
    hook = undefined;
    assert.equal((await pausedApi.recoverPrimaryName()).state, 'success');
    assert.equal(storage.has(key), false);
  }, publicOrigin);

  function registrationRecord(reveal = null) {
    const saved = { ...record, schema: 1, ...params, secret: hashOf('e'), commitTxHash: originalHash, commitNonce: '0x5',
      commitState: 'submitted', reveal, revealTxHash: reveal ? originalHash : null };
    return { ...saved, commitment: calculateCommitment(saved) };
  }
  const registrationKey = api.pendingOperationKey('registration', record);
  function commitRecord({ age = 0n, stale = false } = {}) {
    const saved = registrationRecord();
    storage.set(registrationKey, JSON.stringify(saved));
    const now = BigInt(Math.floor(Date.now() / 1000));
    const checkpointTime = now - (stale ? 301n : 15n);
    const deadline = checkpointTime - age;
    mineOperation(methods['commit(bytes32)'] + saved.commitment.slice(2), '0x0',
      [event('NameCommitted(address,bytes32,uint256)'), '0x' + word(account), saved.commitment], '0x' + word(deadline));
    snapshot.blocks[1].timestamp = hex(deadline - 86400n);
    snapshot.blocks[2] = { ...descendant, timestamp: hex(checkpointTime) };
    snapshot.blocks.push({ number: '0x13', hash: hashOf('4'), parentHash: descendant.hash, timestamp: hex(checkpointTime + 1n), transactions: [] });
    historyLogs = snapshot.receipts.get(originalHash).logs;
    return saved;
  }

  await scenario('slow paired Commit evidence settles beyond five seconds without exceeding 56 reads', async t => {
    const saved = commitRecord({ age: -600n });
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    // Each RPC advances the monotonic clock without waiting in real time.
    hook = () => { elapsed += 250; };
    const result = await api.checkPendingCommitment();
    assert.equal(result.state, 'committed');
    assert.ok(elapsed > 5000 && elapsed < 15000);
    assert.ok(calls.length <= 56);
    assert.equal(JSON.parse(storage.get(registrationKey)).secret, saved.secret);

    storage.set(registrationKey, JSON.stringify(saved));
    elapsed = 0;
    calls = [];
    hook = () => { elapsed += 450; };
    const unresolved = await api.checkPendingCommitment();
    assert.equal(unresolved.state, 'unknown');
    assert.match(unresolved.detail, /time budget reached/);
    assert.ok(calls.length < 56);
    assert.deepEqual(JSON.parse(storage.get(registrationKey)), saved);
  });

  await scenario('the paired receipt verifier can wait seven seconds within the shared Genesis deadline', async t => {
    commitRecord({ age: -600n });
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const receiptsStarted = Promise.withResolvers();
    let receipts = 0;
    delayRpc = async method => {
      if (method !== 'eth_getTransactionReceipt') return;
      if (++receipts === 2) receiptsStarted.resolve();
      await new Promise(resolve => setTimeout(resolve, 7000));
    };
    const checking = api.checkPendingCommitment();
    await Promise.race([receiptsStarted.promise, checking.then(() => assert.fail('Receipt requests did not start'))]);
    elapsed = 7000;
    t.mock.timers.tick(elapsed);
    assert.equal((await checking).state, 'committed');
    assert.ok(calls.length <= 56);
  });

  await scenario('Genesis settlement preserves the verification reserve and reports request exhaustion', async () => {
    const attempt = budget();
    await attempt.read(40, () => undefined);
    const result = await check(intent, undefined, record, attempt);
    assert.equal(result.state, 'unknown');
    assert.match(result.detail, /request budget reached/);
    assert.ok(!calls.some(call => call.method === 'eth_getTransactionReceipt'));
  });

  await scenario('Reveal restores the exact verified commitment record when signing expires after persistence', async t => {
    const commitment = commitRecord({ age: -600n });
    privateWallet(() => assert.fail('Expired preflight reached the wallet'), { keepHistory: true });
    const quote = await api.quoteRegistration();
    const previous = '\n' + storage.get(registrationKey) + '\n';
    assert.ok(JSON.parse(previous).commitHistory);
    storage.set(registrationKey, previous);
    const clock = signingClock(t);
    t.mock.method(localStorage, 'setItem', (key, value) => {
      storage.set(key, value);
      if (JSON.parse(value).reveal?.state === 'requesting') clock.advance(15000);
    });
    await assert.rejects(api.completeRegistration(quote), /time budget reached/);
    assert.equal(storage.get(registrationKey), previous);
    assert.equal(JSON.parse(previous).secret, commitment.secret);
    assert.equal((await api.checkPendingCommitment()).state, 'committed');
  });

  for (const [mode, client, origin] of [['private', api, privateOrigin], ['public', publicApi, publicOrigin]]) {
    await scenario(mode + ' Genesis Reveal uses the verified commitment and never sends secret calldata to either RPC', async t => {
      const commitment = commitRecord({ age: -600n });
      const clock = signingClock(t);
      const prompts = [];
      privateWallet(tx => {
        prompts.push({ tx, saved: JSON.parse(storage.get(registrationKey)) });
        clock.advance(15000);
        throw new Error('Wallet transport interrupted');
      }, { keepHistory: true });
      const quote = await client.quoteRegistration();
      assert.equal((await client.completeRegistration(quote)).state, 'revealUnknown');
      await assert.rejects(client.completeRegistration(quote), /unexpired commitment with no unresolved reveal/);
      await assert.rejects(client.discardPendingRegistration(), /may still be submitted/);
      assert.equal(JSON.parse(storage.get(registrationKey)).secret, commitment.secret);
      assert.ok(!JSON.stringify(calls).includes(commitment.secret.slice(2)));
      assert.equal(prompts.length, 1);
      const [{ tx, saved }] = prompts;
      assert.equal(saved.secret, commitment.secret);
      assert.equal(saved.reveal.state, 'requesting');
      assert.equal(saved.reveal.anchor.anchorBlockHash, descendant.hash);
      assert.deepEqual([tx.chainId, tx.to, tx.value], [genesisChain, contract, '0x7']);
      assert.equal(tx.data, methods['register(string,uint256,bytes32)'] + word(96) + word(1) + saved.secret.slice(2) + labelData);
    }, origin);
  }

  await scenario('a hashless Genesis Commit recovers live state without binding the wallet hash or nonce', async () => {
    const saved = { ...commitRecord({ age: -60n }), commitState: 'uncertain', commitTxHash: null };
    storage.set(registrationKey, JSON.stringify(saved));
    assert.equal((await api.verifyCommitmentTransaction(originalHash)).state, 'candidateConfirmed');
    assert.deepEqual(JSON.parse(storage.get(registrationKey)), saved);
    calls = [];
    assert.equal((await api.checkPendingCommitment()).state, 'commitCandidatePending');
    assert.ok(calls.length <= 56);
    hook = (method, _, witness) => method === 'eth_call' && witness ? '0x01' : undefined;
    const verifyingHistory = await api.checkPendingCommitment();
    assert.equal(verifyingHistory.state, 'historyPending');
    assert.equal(verifyingHistory.hash, null);
    assert.equal(JSON.parse(storage.get(registrationKey)).commitHistory, undefined);
    hook = undefined;
    calls = [];
    const result = await api.checkPendingCommitment();
    assert.equal(result.state, 'committed');
    assert.equal(result.hash, null);
    assert.ok(calls.length <= 56);
    const recovered = JSON.parse(storage.get(registrationKey));
    assert.equal(recovered.secret, saved.secret);
    assert.equal(recovered.commitTxHash, null);
    assert.equal(recovered.commitSubmittedNonce, undefined);
    assert.equal(recovered.commitDiscovery.transactionHash, originalHash);
    await assert.rejects(api.discardPendingRegistration(), /unresolved/);
    assert.ok(storage.has(registrationKey));
  });

  await scenario('hashless discovery preserves the pending record across disagreement and a displaced candidate', async () => {
    const saved = { ...commitRecord({ age: -60n }), commitState: 'uncertain', commitTxHash: null };
    storage.set(registrationKey, JSON.stringify(saved));
    hook = (method, _, witness) => method === 'eth_getLogs' && witness ? [] : undefined;
    await assert.rejects(api.checkPendingCommitment(), /RPCs disagree/);
    assert.deepEqual(JSON.parse(storage.get(registrationKey)), saved);

    hook = undefined;
    assert.equal((await api.checkPendingCommitment()).state, 'commitCandidatePending');
    snapshot.receipts.delete(originalHash);
    assert.equal((await api.checkPendingCommitment()).state, 'commitCandidatePending');
    assert.equal(JSON.parse(storage.get(registrationKey)).commitDiscovery.transactionHash, originalHash);

    snapshot.blocks[1] = { ...snapshot.blocks[1], hash: hashOf('8'), transactions: [] };
    assert.equal((await api.checkPendingCommitment()).state, 'unknown');
    assert.deepEqual(JSON.parse(storage.get(registrationKey)), saved);
    assert.ok(!JSON.stringify(calls).includes(saved.secret.slice(2)));
  });

  await scenario('empty Genesis Commit history remains unresolved without a candidate or receipt', async () => {
    const saved = { ...commitRecord({ age: -60n }), commitState: 'uncertain', commitTxHash: null };
    storage.set(registrationKey, JSON.stringify(saved));
    historyLogs = [];
    const result = await api.checkPendingCommitment();
    assert.equal(result.state, 'commitScanning');
    assert.equal(result.hash, null);
    assert.ok(!calls.some(call => call.method === 'eth_getTransactionReceipt'));
    const pending = JSON.parse(storage.get(registrationKey));
    assert.equal(pending.commitDiscovery.transactionHash, undefined);
    assert.equal(pending.commitState, 'uncertain');
    assert.equal(pending.secret, saved.secret);
    await assert.rejects(api.discardPendingRegistration(), /unresolved/);
  });

  await scenario('Genesis commitment history advances across multiple 2048-block ranges', async () => {
    commitRecord({ age: -60n });
    const checkpoint = snapshot.blocks[2];
    for (const number of [2064n, 4112n, 4113n, 4114n]) {
      snapshot.blocks.push({ ...checkpoint, number: hex(number), hash: '0x' + word(number),
        parentHash: snapshot.blocks.at(-1).hash });
    }
    for (const [start, end, state] of [[17n, 2064n, 'historyPending'], [2065n, 4112n, 'historyPending'],
      [4113n, 4113n, 'committed']]) {
      calls = [];
      assert.equal((await api.checkPendingCommitment()).state, state);
      assert.ok(calls.length <= 56);
      assert.deepEqual(calls.filter(call => call.method === 'eth_getLogs' && call.params[0].fromBlock)
        .map(call => [call.params[0].fromBlock, call.params[0].toBlock]), [[hex(start), hex(end)], [hex(start), hex(end)]]);
      assert.equal(JSON.parse(storage.get(registrationKey)).commitHistory.anchorBlockNumber, hex(end));
    }
  });

  await scenario('Genesis Commit expiry uses the pinned block and a strict deadline boundary', async () => {
    const saved = commitRecord();
    assert.equal((await api.checkPendingCommitment()).state, 'committed');
    assert.ok(calls.length <= 56);
    calls = [];
    let result = await api.checkPendingCommitment();
    assert.ok(calls.length <= 56);
    assert.equal(result.state, 'committed');
    assert.equal(result.blockTimestamp, hex(BigInt(result.expires)));
    await assert.rejects(api.discardPendingRegistration(), /still live or unresolved/);
    const key = registrationKey;
    assert.equal(JSON.parse(storage.get(key)).secret, saved.secret);
    snapshot.blocks[2].timestamp = hex(BigInt(result.expires) + 1n);
    result = await api.checkPendingCommitment();
    assert.equal(result.state, 'expired');
    await api.discardPendingRegistration();
    assert.equal(storage.has(key), false);
  });

  await scenario('stale checkpoints and disagreement about commitment state preserve the record', async () => {
    const saved = commitRecord({ age: 1n, stale: true });
    assert.equal((await api.checkPendingCommitment()).state, 'historyPending');
    await assert.rejects(api.discardPendingRegistration(), /still live or unresolved/);
    assert.equal(JSON.parse(storage.get(registrationKey)).secret, saved.secret);
    commitRecord({ age: 1n });
    hook = (method, _, witness) => {
      if (method === 'eth_call' && witness) return new Error(genesisAbi.errorIdentifiers['InvalidCommitment()']);
    };
    assert.equal((await api.checkPendingCommitment()).state, 'historyPending');
    await assert.rejects(api.discardPendingRegistration(), /still live or unresolved/);
    assert.ok(storage.has(registrationKey));
    hook = (method, _, witness) => {
      if (method === 'eth_getLogs' && witness) throw new Error('historical logs unavailable');
    };
    assert.equal((await api.checkPendingCommitment()).state, 'historyPending');
    assert.ok(storage.has(registrationKey));
  });

  await scenario('a corroborated recommit supersedes an expired earlier deadline', async () => {
    const saved = commitRecord({ age: 1n });
    assert.equal((await api.checkPendingCommitment()).state, 'expired');
    const recommit = snapshot.blocks.at(-1);
    const deadline = BigInt(recommit.timestamp) + 86400n;
    snapshot.blocks.push({ number: '0x14', hash: hashOf('5'), parentHash: recommit.hash,
      timestamp: hex(BigInt(recommit.timestamp) + 1n), transactions: [] });
    historyLogs = [...historyLogs, { ...historyLogs[0], blockNumber: recommit.number, blockHash: recommit.hash,
      data: '0x' + word(deadline), transactionHash: replacementHash }];
    assert.equal((await api.checkPendingCommitment()).state, 'waiting');
    await assert.rejects(api.discardPendingRegistration(), /still live or unresolved/);
    assert.equal(JSON.parse(storage.get(registrationKey)).secret, saved.secret);
  });

  await scenario('verified hashless expiry stays blocked and a later check detects a recommit', async () => {
    const saved = { ...commitRecord(), commitState: 'uncertain', commitTxHash: null };
    storage.set(registrationKey, JSON.stringify(saved));
    assert.equal((await api.checkPendingCommitment()).state, 'commitCandidatePending');
    const atDeadline = await api.checkPendingCommitment();
    assert.equal(atDeadline.state, 'committed');
    assert.equal(BigInt(atDeadline.blockTimestamp), BigInt(atDeadline.expires));

    const nextBlock = () => {
      const head = snapshot.blocks.at(-1);
      const number = BigInt(head.number) + 1n;
      snapshot.blocks.push({ number: hex(number), hash: '0x' + word(number), parentHash: head.hash,
        timestamp: hex(BigInt(head.timestamp) + 1n), transactions: [] });
      return head;
    };
    nextBlock();
    const expired = await api.checkPendingCommitment();
    assert.equal(expired.state, 'expiredCommitUnbound');
    assert.equal(expired.hash, null);
    assert.equal(BigInt(expired.blockTimestamp), BigInt(atDeadline.expires) + 1n);
    const preserved = storage.get(registrationKey);
    const { secret, commitState, commitTxHash, commitSubmittedNonce, commitHistory } = JSON.parse(preserved);
    assert.equal(secret, saved.secret);
    assert.equal(commitState, 'uncertain');
    assert.equal(commitTxHash, null);
    assert.equal(commitSubmittedNonce, undefined);
    assert.equal(commitHistory.commitTxHash, originalHash);
    await assert.rejects(api.discardPendingRegistration(), /unresolved/);
    await assert.rejects(api.withTransactionLock(record,
      () => api.assertNoOtherPendingTransactions(record, session, 'renewal')), /requires Genesis recovery/);
    assert.equal(storage.get(registrationKey), preserved);

    const recommit = nextBlock();
    const newDeadline = BigInt(recommit.timestamp) + 86400n;
    historyLogs = [...historyLogs, { ...historyLogs[0], blockNumber: recommit.number, blockHash: recommit.hash,
      data: '0x' + word(newDeadline), transactionHash: replacementHash }];
    const recovered = await api.checkPendingCommitment();
    assert.equal(recovered.state, 'waiting');
    assert.equal(BigInt(recovered.expires), newDeadline);
    assert.equal(recovered.hash, null);
    assert.equal(JSON.parse(storage.get(registrationKey)).secret, secret);
  });

  await scenario('Genesis commitment cancellation requires the agreed pinned probe revert', async () => {
    commitRecord({ age: 1n });
    historyLogs = [...historyLogs, { ...historyLogs[0], blockNumber: descendant.number, blockHash: descendant.hash,
      topics: [event('CommitmentCancelled(address,bytes32)'), ...historyLogs[0].topics.slice(1)],
      data: '0x', transactionHash: replacementHash }];
    assert.equal((await api.checkPendingCommitment()).state, 'historyPending');
    commitProbe = new Error(genesisAbi.errorIdentifiers['InvalidCommitment()']);
    assert.equal((await api.checkPendingCommitment()).state, 'cancelled');
    await api.discardPendingRegistration();
    assert.equal(storage.has(registrationKey), false);
  });

  function revealRecord() {
    const saved = registrationRecord({ state: 'submitted', nonce: '0x5', price: '7',
      anchor: { anchorBlockNumber: record.anchorBlockNumber, anchorBlockHash: record.anchorBlockHash } });
    storage.set(registrationKey, JSON.stringify(saved));
    const input = methods['register(string,uint256,bytes32)'] + word(96) + word(1) + saved.secret.slice(2) + labelData;
    return { saved, input };
  }

  await scenario('an unresolved Reveal blocks discard and a verified revert keeps its secret', async () => {
    const { saved, input } = revealRecord();
    await assert.rejects(api.discardPendingRegistration(), /may still be submitted/);
    assert.equal(calls.length, 0);
    snapshot = setMined({ input, value: '0x7' }, '0x0');
    assert.equal((await api.checkPendingCommitment()).state, 'revealReverted');
    const remaining = JSON.parse(storage.get(registrationKey));
    assert.equal(remaining.secret, saved.secret);
    assert.equal(remaining.reveal, null);
  });

  await scenario('paused registration recovery preserves verified commitments and unresolved Reveal secrets', async () => {
    const commitment = commitRecord({ age: -600n });
    assert.equal((await pausedApi.checkPendingCommitment()).state, 'committed');
    assert.equal(JSON.parse(storage.get(registrationKey)).secret, commitment.secret);
    await assert.rejects(pausedApi.completeRegistration({}), /transactions are paused/);
    const { saved, input } = revealRecord();
    const pending = storage.get(registrationKey);
    await assert.rejects(pausedApi.discardPendingRegistration(), /may still be submitted/);
    assert.equal(storage.get(registrationKey), pending);
    snapshot = setMined({ input, value: '0x7' }, '0x0');
    assert.equal((await pausedApi.checkPendingCommitment()).state, 'revealReverted');
    assert.equal(JSON.parse(storage.get(registrationKey)).secret, saved.secret);
  }, publicOrigin);

  await scenario('a Genesis wallet cancellation clears the Reveal attempt and retains its secret', async () => {
    const { saved } = revealRecord();
    saved.reveal.submittedNonce = '0x5';
    storage.set(registrationKey, JSON.stringify(saved));
    snapshot = setMined({ hash: replacementHash, to: account, input: '0x', value: '0x0' });
    const result = await api.checkPendingCommitment();
    assert.equal(result.state, 'revealCancelled');
    assert.equal(result.hash, replacementHash);
    assert.equal(JSON.parse(storage.get(registrationKey)).secret, saved.secret);
    assert.equal(JSON.parse(storage.get(registrationKey)).reveal, null);
  });

  await scenario('a corroborated Genesis renewal replacement settles the saved attempt', async () => {
    const [operation, method, fields, input, value, topics, data] = operations[0];
    const key = store(operation, { ...fields, submittedNonce: '0x5' });
    mineOperation(input, value, topics, data, { hash: replacementHash });
    const result = await api[method]();
    assert.equal(result.state, 'success');
    assert.equal(result.hash, replacementHash);
    assert.equal(storage.has(key), false);
  });

  await scenario('Genesis Reveal validates registration event before removing the pending secret', async () => {
    const { saved, input } = revealRecord();
    mineOperation(input, '0x7', [event('NameRegistered(uint256,string,address,uint256)'), tokenId, '0x' + word(account)],
      '0x' + word(64) + word(BigInt(included.timestamp) + year) + labelData);
    const logs = snapshot.receipts.get(originalHash).logs;
    snapshot.receipts.get(originalHash).logs = [];
    assert.equal((await api.checkPendingCommitment()).state, 'revealUnknown');
    assert.equal(JSON.parse(storage.get(registrationKey)).secret, saved.secret);
    snapshot.receipts.get(originalHash).logs = logs;
    assert.equal((await api.checkPendingCommitment()).state, 'registered');
    assert.equal(storage.has(registrationKey), false);
  });

});
