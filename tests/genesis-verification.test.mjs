import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareGenesisRpc, compareGenesisSettlement } from '../src/js/genesis-verification.js';

const hash = digit => '0x' + digit.repeat(64);
const address = digit => '0x' + digit.repeat(40);
const txHash = hash('a');
const height = '0x30';
const blockHash = hash('b');

// Synthetic RPC results. The clients return decoded JSON-RPC results.
function fixture() {
  const position = { blockHash, blockNumber: height, transactionIndex: '0x1' };
  const parties = { from: address('a'), to: address('b') };
  const log = { ...position, transactionHash: txHash, address: parties.to, removed: false };
  return {
    eth_chainId: '0x1d',
    eth_blockNumber: '0x33',
    eth_getBlockByNumber: { number: height, hash: blockHash, parentHash: hash('c'), timestamp: '0xfe',
      transactions: [hash('d'), txHash] },
    eth_getTransactionByHash: { ...position, ...parties, hash: txHash },
    eth_getTransactionReceipt: { ...position, ...parties, transactionHash: txHash, status: '0x1', contractAddress: null,
      logs: [
        { ...log, logIndex: '0x2', topics: [hash('e')], data: '0xdead' },
        { ...log, logIndex: '0x3', topics: [hash('f'), hash('0')], data: '0x' }
      ] }
  };
}

function mock(results) {
  const calls = [];
  return {
    calls,
    async read(method, params, { signal }) {
      assert.ok(Object.hasOwn(results, method), `unexpected method ${method}`);
      assert.ok(signal instanceof AbortSignal);
      calls.push([method, params, signal]);
      const result = results[method];
      return typeof result === 'function' ? result(params) : result;
    }
  };
}

function compare(left, right, options) {
  return compareGenesisRpc({ clients: [mock(left).read, mock(right).read], height, transactionHash: txHash, ...options });
}

test('compares a pinned block despite differing heads and skips transaction reads by default', async () => {
  const left = mock(fixture());
  const right = mock({ ...fixture(), eth_chainId: '0X001D', eth_blockNumber: '0x32' });
  const result = await compareGenesisRpc({ clients: [left.read, right.read], height: 48n });
  assert.equal(result.status, 'agreement');
  assert.equal(result.height, height);
  assert.deepEqual(result.providers.map(provider => provider.head), ['0x33', '0x32']);
  assert.deepEqual(result.providers.map(provider => provider.chainId), ['0x1d', '0x1d']);
  for (const { calls } of [left, right]) {
    assert.deepEqual(calls.map(([method, params]) => [method, params]), [
      ['eth_chainId', []], ['eth_blockNumber', []], ['eth_getBlockByNumber', [height, false]]
    ]);
  }
});

test('compares normalized transaction and receipt evidence including ordered logs', async () => {
  const left = mock(fixture());
  const right = mock(JSON.parse(JSON.stringify(fixture(), (_, value) =>
    typeof value === 'string' && value.startsWith('0x') ? value.toUpperCase() : value)));
  const result = await compareGenesisRpc({ clients: [left.read, right.read], height: '0x0030', transactionHash: txHash });
  assert.equal(result.status, 'agreement');
  assert.deepEqual(result.providers[0], result.providers[1]);
  assert.equal(result.providers[0].transaction.transactionIndex, '0x1');
  assert.deepEqual(result.providers[0].receipt.logs.map(log => log.data), ['0xdead', '0x']);
  for (const { calls } of [left, right]) {
    assert.equal(calls.length, 5);
    assert.deepEqual(calls.slice(-2).map(([method, params]) => [method, params]), [
      ['eth_getTransactionByHash', [txHash]], ['eth_getTransactionReceipt', [txHash]]
    ]);
  }
});

test('same-height block conflicts take precedence over incomplete transaction evidence', async () => {
  const right = fixture();
  right.eth_getBlockByNumber.hash = hash('0');
  right.eth_getTransactionByHash = null;
  const result = await compare(fixture(), right);
  assert.equal(result.status, 'disagreement');
  assert.equal(result.reason, 'block-mismatch');
  assert.equal(result.providers[1].issue.reason, 'missing-data');
});

test('providers disagree when only one lists the transaction in the pinned block', async () => {
  const right = fixture();
  right.eth_getBlockByNumber.transactions.pop();
  const result = await compare(fixture(), right);
  assert.equal(result.status, 'disagreement');
  assert.equal(result.reason, 'block-mismatch');
  assert.equal(result.providers[1].issue.reason, 'missing-membership');
});

test('lag and wrong chain IDs stop further reads for the affected provider', async () => {
  for (const [method, value, status, reason, count] of [
    ['eth_blockNumber', '0x2f', 'lag', 'head-below-height', 2],
    ['eth_chainId', '0x7a69', 'disagreement', 'wrong-chain', 1]
  ]) {
    const right = mock({ ...fixture(), [method]: value });
    const result = await compareGenesisRpc({ clients: [mock(fixture()).read, right.read], height, transactionHash: txHash });
    assert.equal(result.status, status);
    assert.equal(result.reason, reason);
    assert.equal(right.calls.length, count);
  }
});

test('missing or internally inconsistent evidence is inconclusive', async t => {
  const cases = [
    ['malformed chain ID', data => { data.eth_chainId = '0xno'; }, 'malformed-data'],
    ['missing block', data => { data.eth_getBlockByNumber = null; }, 'missing-data'],
    ['malformed block hash', data => { data.eth_getBlockByNumber.hash = '0x123'; }, 'malformed-data'],
    ['wrong block height', data => { data.eth_getBlockByNumber.number = '0x31'; }, 'wrong-height'],
    ['transaction missing from both block views', data => { data.eth_getBlockByNumber.transactions = []; }, 'missing-membership'],
    ['transaction index mismatch', data => { data.eth_getTransactionByHash.transactionIndex = '0x0'; }, 'transaction-location-mismatch'],
    ['missing receipt', data => { data.eth_getTransactionReceipt = null; }, 'missing-data'],
    ['invalid receipt status', data => { data.eth_getTransactionReceipt.status = '0x2'; }, 'malformed-data'],
    ['receipt contradicts transaction', data => { data.eth_getTransactionReceipt.to = address('c'); }, 'receipt-transaction-mismatch'],
    ['removed receipt log', data => { data.eth_getTransactionReceipt.logs[0].removed = true; }, 'malformed-data'],
    ['out-of-order log positions', data => { data.eth_getTransactionReceipt.logs.reverse(); }, 'malformed-data']
  ];
  for (const [name, change, reason] of cases) {
    await t.test(name, async () => {
      const data = fixture();
      change(data);
      const result = await compare(data, data);
      assert.equal(result.status, 'inconclusive');
      assert.equal(result.reason, reason);
    });
  }
});

test('two internally coherent but different receipts are reported as disagreement', async () => {
  const left = fixture();
  const right = fixture();
  left.eth_getTransactionReceipt.logs = right.eth_getTransactionReceipt.logs = [];
  right.eth_getTransactionReceipt.status = '0x0';
  const result = await compare(left, right);
  assert.equal(result.status, 'disagreement');
  assert.equal(result.reason, 'receipt-mismatch');
  assert.deepEqual(result.providers.map(provider => provider.receipt.status), ['0x1', '0x0']);
  assert.equal((await compare(right, right)).status, 'agreement', 'agreement describes evidence even when status is 0x0');
});

test('detects ordered log differences even when all log positions are valid', async () => {
  const right = fixture();
  const [first, second] = right.eth_getTransactionReceipt.logs;
  right.eth_getTransactionReceipt.logs = [{ ...second, logIndex: first.logIndex }, { ...first, logIndex: second.logIndex }];
  const result = await compare(fixture(), right);
  assert.equal(result.status, 'disagreement');
  assert.equal(result.reason, 'receipt-mismatch');
});

test('compares creation addresses and contract call destinations', async () => {
  const left = fixture();
  left.eth_getTransactionByHash.to = left.eth_getTransactionReceipt.to = null;
  left.eth_getTransactionReceipt.contractAddress = address('c');
  const right = structuredClone(left);
  assert.equal((await compare(left, right)).status, 'agreement');
  right.eth_getTransactionReceipt.contractAddress = address('d');
  assert.equal((await compare(left, right)).reason, 'receipt-mismatch');
  right.eth_getTransactionReceipt.contractAddress = null;
  assert.equal((await compare(left, right)).status, 'inconclusive');

  const call = fixture();
  const differentCall = fixture();
  differentCall.eth_getTransactionByHash.to = differentCall.eth_getTransactionReceipt.to = address('d');
  assert.equal((await compare(call, differentCall)).reason, 'transaction-mismatch');
});

test('failed creation receipts require a null contract address', async () => {
  const left = fixture();
  left.eth_getTransactionByHash.to = null;
  Object.assign(left.eth_getTransactionReceipt, { to: null, status: '0x0', logs: [] });
  const right = structuredClone(left);
  const accepted = await compare(left, right);
  assert.equal(accepted.status, 'agreement');
  assert.equal(accepted.providers[0].receipt.status, '0x0');
  assert.equal(accepted.providers[0].receipt.contractAddress, null);

  right.eth_getTransactionReceipt.contractAddress = address('c');
  const rejected = await compare(left, right);
  assert.equal(rejected.status, 'inconclusive');
  assert.equal(rejected.reason, 'malformed-data');
  assert.equal(rejected.providers[1].receipt, undefined);
});

test('RPC errors return unavailable with sanitized partial evidence', async () => {
  const result = await compare(fixture(), { ...fixture(), eth_getTransactionReceipt() { throw new Error('private upstream URL'); } });
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(result.providers[1].issue, { status: 'unavailable', reason: 'rpc-error', method: 'eth_getTransactionReceipt' });
  assert.equal(result.providers[1].transaction.hash, txHash);
  assert.equal(result.providers[1].receipt, undefined);
  assert.doesNotMatch(JSON.stringify(result), /private upstream URL/);
});

test('a total provider deadline aborts even a non-cooperative client without a retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delayed = mock({ ...fixture(), eth_getTransactionReceipt: () => new Promise(() => {}) });
  const pending = compareGenesisRpc({ clients: [mock(fixture()).read, delayed.read], height, transactionHash: txHash, timeoutMs: 20 });
  await new Promise(resolve => setImmediate(resolve));
  const signal = delayed.calls.at(-1)[2];
  assert.equal(delayed.calls.length, 5);
  assert.ok(delayed.calls.every(call => call[2] === signal));
  t.mock.timers.tick(19);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  const result = await pending;
  assert.equal(signal.aborted, true);
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'timeout');
  assert.equal(result.providers[1].issue.method, 'eth_getTransactionReceipt');
  assert.equal(delayed.calls.length, 5);
});

test('requires a pinned height, valid hash and bounded timeout before issuing requests', async () => {
  const endpoint = mock(fixture());
  const options = { clients: [endpoint.read, endpoint.read], height };
  for (const invalid of [{ height: 'latest' }, { height: -1 }, { transactionHash: '0x1' }, { timeoutMs: 0 }, { clients: [] }]) {
    await assert.rejects(compareGenesisRpc({ ...options, ...invalid }));
  }
  assert.deepEqual(endpoint.calls, []);
});

const childHeight = '0x31';
function settlementFixture() {
  const results = fixture();
  const included = results.eth_getBlockByNumber;
  const descendant = { number: childHeight, hash: hash('c'), parentHash: blockHash, timestamp: '0xff', transactions: [] };
  Object.assign(results.eth_getTransactionByHash, { chainId: '0x1d', nonce: '0x3', input: '0x1234', value: '0x10' });
  results.eth_getTransactionReceipt.gasUsed = '0x5208';
  results.eth_getBlockByNumber = ([number]) => {
    assert.ok([height, childHeight].includes(number));
    return number === height ? included : descendant;
  };
  return { results, included, descendant };
}

function recoveryBudget(limit = 16) {
  return {
    charged: 0,
    async read(count, action) {
      assert.equal(count, 1);
      if (this.charged + count > limit) throw new Error('Recovery budget reached.');
      this.charged += count;
      return action();
    }
  };
}

function settle(left, right, options = {}) {
  return compareGenesisSettlement({ clients: [mock(left.results).read, mock(right.results).read],
    height, transactionHash: txHash, budget: recoveryBudget(), ...options });
}

test('settlement compares both numbered blocks again within one supplied budget', async () => {
  const left = mock(settlementFixture().results);
  const right = mock(settlementFixture().results);
  const budget = recoveryBudget();
  const result = await settle(settlementFixture(), settlementFixture(), { clients: [left.read, right.read], budget });
  assert.equal(result.status, 'agreement');
  assert.deepEqual(result.providers[0], result.providers[1]);
  assert.equal(result.providers[0].descendant.parentHash, blockHash);
  assert.equal(result.providers[0].transaction.input, '0x1234');
  for (const provider of [left, right]) {
    assert.deepEqual(provider.calls.filter(([method]) => method === 'eth_getBlockByNumber').map(([, params]) => params),
      [[height, false], [childHeight, false], [height, false], [childHeight, false]]);
    assert.ok(provider.calls.every(([, , signal]) => signal === left.calls[0][2]));
  }
  assert.equal(budget.charged, 16);
  await assert.rejects(settle(settlementFixture(), settlementFixture(), { clients: [left.read, left.read] }), /distinct/);
  await assert.rejects(settle(settlementFixture(), settlementFixture(), { budget: undefined }), /shared recovery budget/);
});

test('agreement on a revert preserves the reverted receipt status', async () => {
  const left = settlementFixture();
  const right = settlementFixture();
  for (const { results } of [left, right]) {
    Object.assign(results.eth_getTransactionReceipt, { status: '0x0', logs: [] });
  }
  const result = await settle(left, right);
  assert.equal(result.status, 'agreement');
  assert.equal(result.providers[0].receipt.status, '0x0');
});

test('settlement preserves conflicting, lagging, and incomplete outcomes', async t => {
  for (const [label, change, status, reason] of [
    ['wrong RPC chain', r => { r.results.eth_chainId = '0x1'; }, 'disagreement', 'wrong-chain'],
    ['wrong transaction chain', r => { r.results.eth_getTransactionByHash.chainId = '0x1'; }, 'disagreement', 'wrong-transaction-chain'],
    ['sender', r => {
      r.results.eth_getTransactionByHash.from = r.results.eth_getTransactionReceipt.from = address('c');
    }, 'disagreement', 'transaction-mismatch'],
    ['destination', r => {
      r.results.eth_getTransactionByHash.to = r.results.eth_getTransactionReceipt.to = address('c');
    }, 'disagreement', 'transaction-mismatch'],
    ...Object.entries({ nonce: '0x4', input: '0xab', value: '0x11' }).map(([field, value]) =>
      [field, r => { r.results.eth_getTransactionByHash[field] = value; }, 'disagreement', 'transaction-mismatch']),
    ['missing input', r => { delete r.results.eth_getTransactionByHash.input; }, 'inconclusive', 'malformed-data'],
    ['reverted receipt', r => {
      Object.assign(r.results.eth_getTransactionReceipt, { status: '0x0', logs: [] });
    }, 'disagreement', 'receipt-mismatch'],
    ['log payload', r => { r.results.eth_getTransactionReceipt.logs[0].data = '0xbeef'; }, 'disagreement', 'receipt-mismatch'],
    ['missing descendant', r => {
      r.results.eth_getBlockByNumber = ([number]) => number === height ? r.included : null;
    }, 'inconclusive', 'missing-data'],
    ['unlinked descendant', r => { r.descendant.parentHash = hash('4'); }, 'disagreement', 'unlinked-descendant'],
    ['different descendant', r => { r.descendant.hash = hash('4'); }, 'disagreement', 'descendant-mismatch'],
    ['head at receipt block', r => { r.results.eth_blockNumber = height; }, 'lag', 'head-below-descendant'],
    ['pruned receipt', r => {
      r.results.eth_getTransactionReceipt = () => { throw new Error('State has been pruned'); };
    }, 'unavailable', 'rpc-error'],
    ['unavailable endpoint', r => {
      r.results.eth_chainId = () => { throw new Error('Endpoint unreachable'); };
    }, 'unavailable', 'rpc-error']
  ]) {
    await t.test(label, async () => {
      const right = settlementFixture();
      change(right);
      const result = await settle(settlementFixture(), right);
      assert.equal(result.status, status);
      assert.equal(result.reason, reason);
    });
  }
});

test('settlement rejects either numbered block changing on recheck', async t => {
  for (const changedHeight of [height, childHeight]) {
    await t.test(changedHeight, async () => {
      const right = settlementFixture();
      const read = right.results.eth_getBlockByNumber;
      let reads = 0;
      right.results.eth_getBlockByNumber = params => {
        const block = read(params);
        return params[0] === changedHeight && ++reads === 2 ? { ...block, hash: hash('4') } : block;
      };
      const result = await settle(settlementFixture(), right);
      assert.equal(result.status, 'disagreement');
      assert.equal(result.reason, 'changed-block');
    });
  }
});

test('shared budget exhaustion during the last recheck prevents settlement', async () => {
  const budget = recoveryBudget(15);
  const result = await settle(settlementFixture(), settlementFixture(), { budget });
  assert.equal(result.status, 'unavailable');
  assert.equal(budget.charged, 15);
});

test('the settlement deadline includes descendant and recheck reads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const right = settlementFixture();
  const read = right.results.eth_getBlockByNumber;
  let childReads = 0;
  right.results.eth_getBlockByNumber = params =>
    params[0] === childHeight && ++childReads === 2 ? new Promise(() => {}) : read(params);
  const budget = recoveryBudget();
  const pending = settle(settlementFixture(), right, { budget, timeoutMs: 20 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(budget.charged, 16);
  t.mock.timers.tick(20);
  const result = await pending;
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'timeout');
});
