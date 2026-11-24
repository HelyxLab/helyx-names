import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { localRegistry } from '../src/js/registry.local.js';
import { genesisRegistry } from '../src/js/registry.production.js';
import { normalizeName } from '../src/js/registry.js';
import { pendingOperationKey, TransactionLockBusyError } from '../src/js/transaction-coordination.js';

const source = readFileSync(new URL('../src/js/primary-name-ui.js', import.meta.url), 'utf8')
  .replace(/^import .*;$/gm, '').replace(/^export /gm, '') + '\nbindPrimaryName();';
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const account = '0x' + 'a'.repeat(40);
const other = '0x' + 'b'.repeat(40);
const hash = '0x' + '1'.repeat(64);
const loaded = () => new Promise(resolve => setImmediate(resolve));

class Element {
  handlers = {};
  attributes = new Map();
  textContent = '';
  value = '';
  disabled = true;
  hidden = true;
  addEventListener(name, handler) { this.handlers[name] = handler; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); }
  focus() { this.focused = true; }
}

function open({ abiVersion = '5.1', mode = 'local', name = 'helyx.gl1', pending = 'none', connected = true,
  genesisMode = null } = {}) {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  const document = Object.assign(new Element(), {
    visibilityState: 'visible', getElementById: id => node(id.replace(/^primary-name-?/, ''))
  });
  const window = Object.assign(new Element(), { localStorage: {} });
  const calls = [];
  let session = { account: connected ? account : '', chainId: genesisMode ? '0x1d' : '0x7a69' };
  let onChange;
  const controls = {
    read: () => name,
    verify: () => {},
    recover: () => ({ state: pending }),
    setPrimary: () => ({ state: 'success' }),
    clearPrimary: () => ({ state: 'success' })
  };
  const refresh = runInNewContext(source, {
    document, window, AbortController, normalizeName, pendingOperationKey, setTimeout, clearTimeout,
    localRegistry: { ...localRegistry, abiVersion }, walletNetworkMode: mode, genesisRegistry,
    genesisTransactionMode: () => genesisMode,
    isGenesisTransactionSession: wallet => Boolean(wallet.account && wallet.chainId === '0x1d'
      && (genesisMode !== 'private' || wallet.account === account)),
    getWalletSession: () => session, onWalletSessionChange: callback => { onChange = callback; },
    async createRegistry(options) {
      assert.equal(options.abiVersion, '5.1');
      assert.equal(options.expectedChainId, genesisMode ? 29n : 31337n);
      assert.equal(options.address, genesisMode ? genesisRegistry.deployment.address : localRegistry.address);
      return {
        async deploymentAnchor(hash) {
          assert.equal(hash, genesisMode ? genesisRegistry.deployment.deploymentTxHash : localRegistry.deploymentTxHash);
          calls.push(['verify']);
          return controls.verify();
        },
        async reverseResolve(address) {
          calls.push(['read', address]);
          return controls.read(address, options.signal);
        }
      };
    },
    async recoverPrimaryName(...args) { calls.push(['recover', ...args]); return controls.recover(); },
    async setPrimaryName(label) { calls.push(['set', label]); return controls.setPrimary(); },
    async clearPrimaryName() { calls.push(['clear']); return controls.clearPrimary(); }
  });
  const submit = async label => {
    node('input').value = label;
    let prevented;
    await node('form').handlers.submit({ preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  };
  return { node, calls, controls, refresh, submit, window, document,
    switchWallet(next) { session = next; return onChange(); } };
}

test('Anvil 5.0 and Genesis mode leave the panel hidden without wiring any operation', () => {
  assert.equal(localRegistry.abiVersion, '5.0');
  assert.match(html, /<section id="primary-name"[^>]*\bhidden>/);
  for (const options of [{ abiVersion: '5.0' }, { mode: 'production' }]) {
    const view = open(options);
    assert.equal(view.node('').hidden, true);
    assert.deepEqual(view.node('form').handlers, {});
    assert.deepEqual(view.calls, []);
  }
});

test('private Genesis primary name controls follow the allowlisted account and chain', async () => {
  const view = open({ mode: 'production', abiVersion: '5.0', genesisMode: 'private' });
  await loaded();
  assert.equal(view.node('').hidden, false);
  assert.equal(view.node('set').disabled, false);
  assert.deepEqual(view.calls, [['verify'], ['read', account], ['recover']]);
  for (const session of [{ account: other, chainId: '0x1d' }, { account, chainId: '0x7a69' }]) {
    await view.switchWallet(session);
    assert.equal(view.node('set').disabled, true);
    assert.equal(view.node('clear').disabled, true);
    assert.equal(view.node('check').disabled, true);
    assert.equal(view.calls.length, 3);
  }
});

test('paused Genesis Primary Name restores status and refreshes on Genesis storage updates', async () => {
  const view = open({ mode: 'production', genesisMode: 'paused', pending: 'finalityPending' });
  await loaded();
  assert.match(view.node('status').textContent, /both RPC providers/);
  assert.equal(view.node('set').disabled, true);
  assert.equal(view.node('clear').disabled, true);
  assert.equal(view.node('check').disabled, false);
  await view.submit('another.gl1');
  await view.node('clear').handlers.click();
  assert.equal(view.calls.some(([action]) => action === 'set' || action === 'clear'), false);
  const deployment = genesisRegistry.deployment;
  const key = pendingOperationKey('primaryName', { account, contract: deployment.address,
    chainId: '0x1d', deploymentTxHash: deployment.deploymentTxHash });
  const before = view.calls.length;
  view.window.handlers.storage({ key: key.replace(account, other), storageArea: view.window.localStorage });
  assert.equal(view.calls.length, before);
  view.controls.recover = () => ({ state: 'success', hash });
  view.controls.read = () => 'another.gl1';
  await view.window.handlers.storage({ key, storageArea: view.window.localStorage });
  await loaded();
  assert.equal(view.node('value').textContent, 'another.gl1');
  assert.equal(view.node('status').textContent, 'Primary name update confirmed.');
  assert.equal(view.node('set').disabled, true);
  await view.switchWallet({ account, chainId: '0x7a69' });
  assert.equal(view.node('check').disabled, true);
});

test('verified 5.1 displays the primary name and wires independent Set and Clear controls', async () => {
  const view = open();
  await loaded();
  assert.equal(view.node('').hidden, false);
  assert.equal(view.node('value').textContent, 'helyx.gl1');
  assert.equal(view.node('set').disabled, false);
  assert.equal(view.node('clear').disabled, false);
  assert.deepEqual(view.calls, [['verify'], ['read', account], ['recover']]);
  await view.submit('invalid.eth');
  assert.equal(view.node('input').attributes.get('aria-invalid'), 'true');
  assert.equal(view.node('input').focused, true);
  view.node('input').handlers.input();
  assert.equal(view.node('input').attributes.has('aria-invalid'), false);
  view.controls.read = () => '';
  await view.node('check').handlers.click();
  assert.equal(view.node('set').disabled, false);
  assert.equal(view.node('clear').disabled, true);
  assert.equal(view.node('value').textContent, 'No primary name selected.');
  view.controls.setPrimary = () => {
    view.controls.read = () => 'another.gl1';
    return { state: 'success' };
  };
  await view.submit('another.gl1');
  assert.ok(view.calls.some(call => call[0] === 'set' && call[1] === 'another'));
  assert.equal(view.node('status').textContent, 'Primary name update confirmed.');
  assert.equal(view.node('value').textContent, 'another.gl1');
  assert.equal(view.node('clear').disabled, false);
  view.controls.clearPrimary = () => {
    view.controls.read = () => '';
    return { state: 'success' };
  };
  await view.node('clear').handlers.click();
  assert.deepEqual(view.calls.slice(-3), [['clear'], ['verify'], ['read', account]]);
  assert.equal(view.node('value').textContent, 'No primary name selected.');
  assert.equal(view.node('clear').disabled, true);
  assert.equal(view.node('set').disabled, false);
  const afterClear = view.calls.length;
  await view.node('clear').handlers.click();
  assert.equal(view.calls.length, afterClear);
});

test('reload and explicit status checks keep pending, unknown and finality outcomes distinct', async () => {
  const view = open({ name: '', pending: 'pending' });
  await loaded();
  assert.equal(view.node('value').textContent, 'No primary name selected.');
  assert.match(view.node('status').textContent, /pending confirmation/);
  for (const [state, message] of [
    ['unknown', /outcome unknown/], ['finalityPending', /Waiting for Local Anvil finality/],
    ['success', /update confirmed/]
  ]) {
    assert.equal(view.node('set').disabled, true);
    assert.equal(view.node('clear').disabled, true);
    assert.equal(view.node('check').disabled, false);
    await view.submit('another');
    view.controls.recover = () => ({ state, detail: 'private fixture diagnostics' });
    await view.node('check').handlers.click();
    assert.match(view.node('status').textContent, message);
    assert.doesNotMatch(view.node('status').textContent, /private/);
  }
  assert.equal(view.node('set').disabled, false);
  assert.equal(view.node('clear').disabled, true);
  view.controls.setPrimary = () => ({ state: 'rejected' });
  await view.submit('another');
  assert.match(view.node('status').textContent, /declined/);
  assert.equal(view.calls.filter(call => call[0] === 'set').length, 1);
  assert.equal(view.calls.filter(call => call[0] === 'recover').length, 4);
});

test('an account or network change discards stale reads and transaction results', async () => {
  const view = open({ connected: false });
  assert.deepEqual(view.calls, []);
  const delayed = Promise.withResolvers();
  let previousSignal;
  view.controls.read = (address, signal) => {
    if (address === other) return 'other.gl1';
    previousSignal = signal;
    return delayed.promise;
  };
  const previous = view.switchWallet({ account, chainId: '0x7a69' });
  await loaded();
  await view.switchWallet({ account: other, chainId: '0x7a69' });
  assert.equal(previousSignal.aborted, true);
  delayed.resolve('stale.gl1');
  await previous;
  assert.equal(view.node('value').textContent, 'other.gl1');
  assert.equal(view.node('clear').disabled, false);
  const transaction = Promise.withResolvers();
  view.controls.clearPrimary = () => transaction.promise;
  const clear = view.node('clear').handlers.click();
  view.switchWallet({ account: other, chainId: '0x1d' });
  transaction.resolve({ state: 'success' });
  await clear;
  assert.equal(view.node('status').textContent, '');
  assert.match(view.node('value').textContent, /Local Anvil wallet/);
  assert.equal(view.node('set').disabled, true);
  assert.equal(view.node('clear').disabled, true);
  assert.equal(view.node('check').disabled, true);
  view.controls.read = () => '';
  await view.switchWallet({ account, chainId: '0x7a69' });
  assert.equal(view.node('value').textContent, 'No primary name selected.');
  assert.equal(view.node('clear').disabled, true);
});

test('read and verification errors are distinct from empty results and keep writes disabled', async () => {
  const view = open();
  await loaded();
  const fail = () => { throw new Error('private fixture diagnostics'); };
  view.controls.verify = fail;
  let recoveries = view.calls.filter(call => call[0] === 'recover').length;
  await view.node('check').handlers.click();
  assert.match(view.node('value').textContent, /Could not verify/);
  assert.equal(view.node('clear').disabled, true);
  assert.equal(view.calls.filter(call => call[0] === 'recover').length, recoveries);
  view.controls.verify = () => {};
  view.controls.read = fail;
  await view.node('check').handlers.click();
  assert.equal(view.node('value').textContent, 'Could not read the primary name.');
  assert.equal(view.calls.filter(call => call[0] === 'recover').length, ++recoveries);
  assert.equal(view.node('set').disabled, true);
  assert.equal(view.node('clear').disabled, true);
  await view.submit('another');
  assert.equal(view.calls.filter(call => call[0] === 'set').length, 0);
  view.controls.read = () => '';
  view.controls.recover = fail;
  await view.node('check').handlers.click();
  assert.match(view.node('status').textContent, /Could not verify the primary name update/);
  assert.doesNotMatch(view.node('status').textContent, /private/);
  assert.equal(view.node('clear').disabled, true);
  assert.equal(view.node('check').disabled, false);
});

test('a relevant local write or cross-tab update refreshes verified state', async () => {
  const view = open();
  await loaded();
  assert.equal(view.node('clear').disabled, false);
  const beforeRefresh = view.calls.length;
  view.controls.read = () => '';
  view.refresh();
  await loaded();
  assert.equal(view.node('value').textContent, 'No primary name selected.');
  assert.equal(view.node('clear').disabled, true);
  assert.deepEqual(view.calls.slice(beforeRefresh), [['verify'], ['read', account]]);
  view.controls.read = () => 'helyx.gl1';
  view.refresh();
  await loaded();
  assert.equal(view.node('clear').disabled, false);
  view.controls.recover = () => ({ state: 'pending' });
  view.window.handlers.storage({ key: pendingOperationKey('primaryName', {
    account, contract: localRegistry.address.toLowerCase()
  }), storageArea: view.window.localStorage });
  await loaded();
  assert.match(view.node('status').textContent, /pending confirmation/);
  assert.equal(view.node('clear').disabled, true);
});

test('a verified change that arrives during a Primary Name status check still refreshes the display', async () => {
  const view = open();
  await loaded();
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  view.controls.recover = () => {
    started.resolve();
    return result.promise;
  };
  const checking = view.node('check').handlers.click();
  await started.promise;
  const before = view.calls.length;
  view.refresh();
  view.refresh();
  assert.equal(view.calls.length, before);
  view.controls.read = () => '';
  result.resolve({ state: 'none' });
  await checking;
  await loaded();
  assert.deepEqual(view.calls.slice(before), [['verify'], ['read', account]]);
  assert.equal(view.node('value').textContent, 'No primary name selected.');
  assert.equal(view.node('clear').disabled, true);
});

for (const genesisMode of ['private', 'public']) {
  test(genesisMode + ' Genesis Primary Name lets blocks advance before rechecking and refreshes after verified settlement', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const view = open({ mode: 'production', genesisMode });
    await loaded();
    view.controls.setPrimary = () => ({ state: 'pending', hash });
    await view.submit('another.gl1');
    assert.match(view.node('status').textContent, /block inclusion.*both RPC providers.*Do not submit again/);
    assert.doesNotMatch(view.node('status').textContent, /unknown|Anvil/i);
    const before = view.calls.length;
    view.controls.recover = () => ({ state: 'success', hash });
    view.controls.read = () => 'another.gl1';
    t.mock.timers.tick(14999);
    assert.equal(view.calls.length, before);
    t.mock.timers.tick(1);
    await loaded();
    assert.deepEqual(view.calls.slice(before), [['recover'], ['verify'], ['read', account]]);
    assert.equal(view.node('value').textContent, 'another.gl1');
    assert.equal(view.node('status').textContent, 'Primary name update confirmed.');
  });
}

for (const action of ['set', 'clear']) {
  test(`${action} confirms automatically after recovery verifies finality`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const before = action === 'set' ? 'helyx.gl1' : 'another.gl1';
    const after = action === 'set' ? 'another.gl1' : '';
    const view = open({ name: before });
    await loaded();
    view.controls.setPrimary = view.controls.clearPrimary = () => ({ state: 'pending', hash });
    if (action === 'set') await view.submit('another.gl1');
    else await view.node('clear').handlers.click();
    assert.match(view.node('status').textContent, /pending confirmation/);
    assert.equal(view.node('check').disabled, false);

    const afterSubmit = view.calls.length;
    view.controls.read = () => after;
    view.controls.recover = () => ({ state: 'finalityPending', hash });
    t.mock.timers.tick(2999);
    assert.equal(view.calls.length, afterSubmit);
    t.mock.timers.tick(1);
    await loaded();
    assert.deepEqual(view.calls.slice(afterSubmit), [['recover']]);
    assert.match(view.node('status').textContent, /Waiting for Local Anvil finality/);
    assert.equal(view.node('value').textContent, before);
    assert.equal(view.node('set').disabled, true);
    assert.equal(view.node('clear').disabled, true);

    view.controls.recover = () => ({ state: 'success', hash });
    t.mock.timers.tick(6000);
    await loaded();
    assert.equal(view.node('status').textContent, 'Primary name update confirmed.');
    assert.equal(view.node('value').textContent, after || 'No primary name selected.');
    assert.equal(view.node('value').attributes.has('data-has-name'), Boolean(after));
    assert.equal(view.node('clear').disabled, !after);
    assert.equal(view.node('input').value, '');
    t.mock.timers.tick(60000);
    await loaded();
    assert.deepEqual(view.calls.slice(afterSubmit), [['recover'], ['recover'], ['verify'], ['read', account]]);
    assert.equal(view.calls.filter(([kind]) => kind === 'set' || kind === 'clear').length, 1);
  });
}

test('lock contention and RPC errors back off and leave exhausted recovery manual', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = open();
  await loaded();
  view.controls.setPrimary = () => ({ state: 'unknown', hash });
  await view.submit('another');
  const afterSubmit = view.calls.length;
  const outcomes = [new TransactionLockBusyError(), new Error('private RPC diagnostics')];
  view.controls.recover = () => {
    if (outcomes.length) throw outcomes.shift();
    return { state: 'pending', hash };
  };
  for (const [index, delay] of [3000, 6000, 12000, 12000].entries()) {
    t.mock.timers.tick(delay - 1);
    assert.equal(view.calls.length, afterSubmit + index);
    t.mock.timers.tick(1);
    await loaded();
    assert.equal(view.calls.length, afterSubmit + index + 1);
    assert.doesNotMatch(view.node('status').textContent, /confirmed|private/);
  }
  assert.match(view.node('status').textContent, /pending confirmation.*Automatic checks stopped.*Check Status/);
  t.mock.timers.tick(60000);
  assert.equal(view.calls.length, afterSubmit + 4);
  assert.equal(view.node('set').disabled, true);
  assert.equal(view.node('check').disabled, false);
  view.controls.recover = () => ({ state: 'success', hash });
  view.controls.read = () => 'another.gl1';
  await view.node('check').handlers.click();
  assert.equal(view.node('value').textContent, 'another.gl1');
  assert.equal(view.node('set').disabled, false);
  assert.equal(view.calls.filter(([kind]) => kind === 'set').length, 1);
});

test('manual checks and browser events share the monitor without overlapping recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = open();
  await loaded();
  view.controls.clearPrimary = () => ({ state: 'finalityPending', hash });
  await view.node('clear').handlers.click();
  const delayed = Promise.withResolvers();
  view.controls.recover = () => delayed.promise;
  const manual = view.node('check').handlers.click();
  await loaded();
  const during = view.calls.length;
  t.mock.timers.tick(60000);
  await view.node('check').handlers.click();
  view.document.handlers.visibilitychange();
  view.window.handlers.storage({ key: pendingOperationKey('primaryName', {
    account, contract: localRegistry.address.toLowerCase()
  }), storageArea: view.window.localStorage });
  assert.equal(view.calls.length, during);

  delayed.resolve({ state: 'pending', hash });
  await manual;
  view.document.visibilityState = 'hidden';
  view.document.handlers.visibilitychange();
  t.mock.timers.tick(60000);
  assert.equal(view.calls.length, during);
  view.document.visibilityState = 'visible';
  view.document.handlers.visibilitychange();
  view.document.handlers.visibilitychange();
  view.controls.recover = () => ({ state: 'none' });
  view.controls.read = () => '';
  t.mock.timers.tick(3000);
  await loaded();
  assert.deepEqual(view.calls.slice(during), [['recover'], ['verify'], ['read', account]]);
  assert.equal(view.node('status').textContent, '');
  assert.equal(view.node('value').textContent, 'No primary name selected.');
  t.mock.timers.tick(60000);
  assert.equal(view.calls.length, during + 3);
});

test('an obsolete automatic check cannot update the next wallet or overlap its recovery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = open();
  await loaded();
  view.controls.clearPrimary = () => ({ state: 'pending', hash });
  await view.node('clear').handlers.click();
  const delayed = Promise.withResolvers();
  view.controls.recover = () => delayed.promise;
  t.mock.timers.tick(3000);
  const beforeSwitch = view.calls.length;
  view.controls.read = () => 'other.gl1';
  view.controls.recover = () => ({ state: 'none' });
  const next = view.switchWallet({ account: other, chainId: '0x7a69' });
  await loaded();
  assert.deepEqual(view.calls.slice(beforeSwitch), [['verify'], ['read', other]]);
  delayed.resolve({ state: 'success', hash });
  await next;
  t.mock.timers.tick(60000);
  await loaded();
  assert.deepEqual(view.calls.slice(beforeSwitch), [['verify'], ['read', other], ['recover']]);
  assert.equal(view.node('value').textContent, 'other.gl1');
  assert.equal(view.node('status').textContent, '');
});

test('network switches, disconnects and page exit cancel scheduled verification', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const leave of [
    view => view.switchWallet({ account, chainId: '0x1d' }),
    view => view.switchWallet({ account: '', chainId: '0x7a69' }),
    view => view.window.handlers.pagehide()
  ]) {
    const view = open();
    await loaded();
    view.controls.setPrimary = () => ({ state: 'pending', hash });
    await view.submit('another');
    await leave(view);
    const afterLeave = view.calls.length;
    view.document.handlers.visibilitychange();
    t.mock.timers.tick(60000);
    await loaded();
    assert.equal(view.calls.length, afterLeave);
    assert.equal(view.node('status').textContent, '');
    assert.equal(view.node('check').disabled, true);
  }
});

test('a wallet rejection or a hashless unknown outcome starts no timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const state of ['rejected', 'unknown']) {
    const view = open();
    await loaded();
    view.controls.setPrimary = () => ({ state, hash: null });
    await view.submit('another');
    const afterSubmit = view.calls.length;
    t.mock.timers.tick(60000);
    await loaded();
    assert.equal(view.calls.length, afterSubmit);
    assert.equal(view.node('set').disabled, state === 'unknown');
    assert.equal(view.node('check').disabled, false);
  }
});
