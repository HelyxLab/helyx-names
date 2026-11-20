import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createRecoveryBudget } from '../src/js/transaction-recovery.js';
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
const commitment = hashOf('c');
const params = { label: 'lucas', numYears: 1 };
const labelData = word(5) + '6c75636173'.padEnd(64, '0');
const modules = ['registration', 'set-address', 'renewal', 'transfer', 'registry',
  'transaction-coordination', 'transaction-recovery'];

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
    for (const file of [...modules, 'registry.local']) {
      copyFileSync(new URL(file + '.js', source), join(path, file + '.js'));
    }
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
  let blocks, minedNonce, nextHash, locked, expiry, owner, walletResponse, rpcHook, logReads;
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
    walletResponse = rpcHook = null;
    logReads = 0;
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
    getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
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
  const token = '0x' + word(1);
  const indexed = address => '0x' + word(address);
  function eventFor(tx, block) {
    const selector = tx.input.slice(0, 10);
    const log = { address: contract, blockHash: block.hash, blockNumber: block.number, logIndex: '0x0',
      transactionHash: tx.hash, data: '0x' };
    if (selector === methods['commit(bytes32)']) return { ...log,
      topics: [events['NameCommitted(address,bytes32,uint256)'], indexed(account), commitment],
      data: '0x' + word(BigInt(block.timestamp) + 86400n) };
    if (selector === methods['register(string,uint256,bytes32)']) return { ...log,
      topics: [events['NameRegistered(uint256,string,address,uint256)'], token, indexed(account)],
      data: '0x' + word(64) + word(BigInt(block.timestamp) + year) + labelData };
    if (selector === methods['renew(string,uint256,uint256)']) {
      expiry += year;
      return { ...log, topics: [events['NameRenewed(uint256,string,uint256)'], token],
        data: '0x' + word(64) + word(expiry) + labelData };
    }
    if (selector === methods['setAddr(string,address)']) return { ...log,
      topics: [events['AddrChanged(uint256,address)'], token], data: indexed(recipient) };
    if (selector === methods['safeTransferFrom(address,address,uint256)']) {
      owner = recipient;
      return { ...log, topics: [events['Transfer(address,address,uint256)'], indexed(account), indexed(recipient), token] };
    }
    return assert.fail('Unexpected operation ' + selector);
  }
  function mine(original, { replacement = true, status = '0x1', changes, event = true, gasUsed } = {}) {
    const hash = replacement ? '0x' + word(nextHash++) : original.hash;
    const block = advance();
    const tx = { ...original, ...changes, hash, blockHash: block.hash };
    block.transactions.push(tx);
    txs.set(hash, tx);
    if (tx.from === account && BigInt(tx.nonce) >= minedNonce) minedNonce = BigInt(tx.nonce) + 1n;
    receipts.set(hash, { transactionHash: hash, blockHash: block.hash, blockNumber: block.number,
      from: tx.from, to: tx.to, status, gasUsed, logs: event && status === '0x1' ? [eventFor(tx, block)] : [] });
    return tx;
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).endsWith('/abi/GL1Names.json')) return { ok: true, json: async () => abi };
    assert.equal(String(url), localRegistry.rpcUrl + '/');
    const { id, method, params: args } = JSON.parse(options.body);
    const respond = result => ({ ok: true, json: async () => ({ jsonrpc: '2.0', id, result }) });
    await rpcHook?.(method, args);
    switch (method) {
      case 'eth_chainId': return respond(chainId);
      case 'eth_getBlockByNumber': return respond(blockFor(args[0]) ?? null);
      case 'eth_getCode': return respond(args[0] === account ? '0x' : code);
      case 'eth_getTransactionCount':
        if (args[1] !== 'pending') assert.deepEqual(args[1], { blockHash: head().hash, requireCanonical: true });
        return respond(hex(minedNonce));
      case 'eth_getBalance': return respond('0x1000');
      case 'eth_estimateGas': return respond('0x100');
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
        if (selector === methods['makeCommitment(address,string,uint256,bytes32)']) return respond(commitment);
        if ([methods['ownerOf(uint256)'], methods['resolve(string)']].includes(selector)) return respond(indexed(owner));
        if (selector === methods['expiries(uint256)']) return respond('0x' + word(expiry));
        if ([methods['idOf(string)'], methods['rentPrice(string,uint256)'], methods['registrationVersions(uint256)'],
          methods['available(string)']].includes(selector)) return respond(token);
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
    await t.test(name, async () => {
      reset();
      await action();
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
  }

  await scenario('a canonical wallet cancellation preserves the reveal secret', async () => {
    const quote = await matureCommitment();
    const { secret } = registration();
    await first.completeRegistration(quote);
    const original = sends.at(-1);
    assert.equal(registration().reveal.nonceVerified, true);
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
      assert.deepEqual([...storage.values()], [saved]);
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
    receipt.logs = [eventFor(replacement, head())];
    assert.equal((await second.recoverRenewal()).hash, replacement.hash);
    assert.equal(logReads, 0, 'discovery inspects canonical transactions and their receipts');
  });

  await scenario('RPC failure and the block cap preserve the saved intent', async () => {
    await renew();
    const original = sends.at(-1);
    const saved = [...storage.values()][0];
    mine(original);
    for (let index = 0; index < 16; index++) advance();
    let scanned = 0;
    rpcHook = (method, [, full]) => {
      if (method === 'eth_getBlockByNumber' && full) scanned++;
    };
    assert.equal((await second.recoverRenewal()).state, 'pending');
    assert.equal(scanned, 16);
    rpcHook = (method, [, full]) => {
      if (method === 'eth_getBlockByNumber' && full) throw new Error('RPC unavailable');
    };
    await assert.rejects(second.recoverRenewal(), /RPC unavailable/);
    assert.deepEqual([...storage.values()], [saved]);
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
});

test('recovery enforces a shared request cap and cuts off a stalled read', async t => {
  let calls = 0;
  const counted = createRecoveryBudget(async () => ++calls);
  for (let index = 0; index < 56; index++) await counted.request('read', []);
  await assert.rejects(counted.request('read', []), /budget reached/);
  assert.equal(calls, 56);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stalled = createRecoveryBudget(() => new Promise(() => {}));
  const failure = assert.rejects(stalled.request('read', []), /budget reached/);
  t.mock.timers.tick(5000);
  await failure;
});
