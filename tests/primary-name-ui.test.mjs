import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { localRegistry } from '../src/js/registry.local.js';
import { normalizeName } from '../src/js/registry.js';
import { pendingOperationKey } from '../src/js/transaction-coordination.js';

const source = readFileSync(new URL('../src/js/primary-name-ui.js', import.meta.url), 'utf8')
  .replace(/^import .*;$/gm, '').replace(/^export /gm, '') + '\nbindPrimaryName();';
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const account = '0x' + 'a'.repeat(40);
const other = '0x' + 'b'.repeat(40);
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

function open({ abiVersion = '5.1', mode = 'local', name = 'helyx.gl1', pending = 'none', connected = true } = {}) {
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
  let session = { account: connected ? account : '', chainId: '0x7a69' };
  let onChange;
  const controls = {
    read: () => name,
    verify: () => {},
    recover: () => ({ state: pending }),
    setPrimary: () => ({ state: 'success' }),
    clearPrimary: () => ({ state: 'success' })
  };
  const refresh = runInNewContext(source, {
    document, window, AbortController, normalizeName, pendingOperationKey,
    localRegistry: { ...localRegistry, abiVersion }, walletNetworkMode: mode,
    getWalletSession: () => session, onWalletSessionChange: callback => { onChange = callback; },
    async createRegistry(options) {
      assert.equal(options.abiVersion, '5.1');
      assert.equal(options.expectedChainId, 31337n);
      return {
        async deploymentAnchor(hash) {
          assert.equal(hash, localRegistry.deploymentTxHash);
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
