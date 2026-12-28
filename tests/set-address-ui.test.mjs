import { bindPriceOverview, contractExplorerUrl, formatL1 } from '../src/js/price-overview.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { TransactionLockBusyError } from '../src/js/transaction-coordination.js';
import { isShortNameReserved, normalizeName as normalizeInput } from '../src/js/registry.js';

class Element {
  children = [];
  handlers = {};
  style = {};
  addEventListener(name, handler) { this.handlers[name] = handler; }
  append(...nodes) { this.children.push(...nodes); }
  after(...nodes) { this.siblings = [...(this.siblings ?? []), ...nodes]; }
  insertBefore(node, before) { this.children.splice(this.children.indexOf(before), 0, node); }
  replaceChildren(...nodes) { this.children = nodes; }
  get lastElementChild() { return this.children.at(-1); }
  setAttribute() {}
  removeAttribute() {}
  setCustomValidity(message) { this.validationMessage = message; }
  focus() {}
}

test('Set address displays preflight failures and preserves pending submission locks', async () => {
  const searchForm = new Element();
  const searchInput = new Element();
  const results = new Element();
  const searchStatus = new Element();
  const owner = '0x' + 'a'.repeat(40);
  const zero = '0x' + '0'.repeat(40);
  const session = { account: owner, chainId: '0x7a69' };
  const event = { preventDefault() {} };
  const find = (root, predicate) => predicate(root) ? root : root.children.map(node => find(node, predicate)).find(Boolean);
  class PendingAddressChangeError extends Error {}
  let error = new Error('Wallet does not have the Local Anvil block yet.');
  let attempts = 0;
  let resolved = owner;
  let expiry = 10n;
  let confirmation;
  let accept = true;
  runInNewContext(readFileSync(new URL('../src/js/app.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, ''), {
    bindPriceOverview, contractExplorerUrl, formatL1,
    document: {
      getElementById: id => ({ 'search-form': searchForm, 'search-input': searchInput, 'search-result-area': results, 'search-status': searchStatus })[id],
      querySelector: () => null, querySelectorAll: () => [], createElement: () => new Element(),
      addEventListener: (_name, handler) => handler()
    },
    window: {
      confirm: message => { confirmation = message; return accept; }, addEventListener() {},
      location: { href: 'http://localhost/?name=lucas.gl1' }, history: { replaceState() {} }
    },
    URL, setTimeout: () => 0, clearTimeout() {}, clearInterval() {},
    walletNetworkMode: 'local', localRegistry: { rpcUrl: 'http://127.0.0.1:8545', address: owner, chainId: 31337n },
    getWalletSession: () => session, onWalletSessionChange() {},
    normalizeInput, isShortNameReserved,
    createRegistry: async () => ({ snapshot: async () => ({
      timestamp: 1n, blockNumber: 1n, idOf: async () => 1n, available: async () => false,
      rentPrice: async () => 1n, ownerOf: async () => owner, resolve: async () => resolved, expiries: async () => expiry
    }) }),
    checkPendingCommitment: async () => ({ state: 'none' }),
    recoverAddressChange: async () => ({ state: 'none' }),
    recoverRenewal: async () => ({ state: 'none' }),
    recoverTransfer: async () => ({ state: 'none' }),
    quoteAddressChange: async (label, address) => ({ label, address, current: owner }),
    quoteClearAddress: async label => ({ label, address: zero, current: resolved }),
    submitAddressChange: async quote => {
      attempts++;
      if (error) throw error;
      assert.equal(quote.address, zero);
      resolved = zero;
      return { state: 'success', label: quote.label, clearing: true };
    },
    PendingAddressChangeError
  });
  await new Promise(resolve => setImmediate(resolve));
  const clear = find(results, node => node.textContent === 'Clear Address');
  assert.equal(clear.hidden, false);
  accept = false;
  await clear.handlers.click();
  assert.match(confirmation, /lucas\.gl1.*no longer resolve to an EVM address/);
  assert.equal(attempts, 0);
  accept = true;
  find(results, node => node.textContent === 'Set address').handlers.click();
  const form = find(results, node => node.className === 'set-address-form');
  const input = find(form, node => node.className === 'search-input');
  const feedback = find(form, node => node.id === 'set-address-error');
  const checkPending = results.siblings.find(node => node.textContent === 'Check pending address update');
  input.value = '0x' + 'b'.repeat(40);
  await form.handlers.submit(event);
  assert.equal(feedback.textContent, error.message);
  assert.equal(checkPending.hidden, true);

  error = new Error('Address update declined.');
  await form.handlers.submit(event);
  assert.equal(attempts, 2);
  assert.equal(feedback.textContent, error.message);
  assert.equal(checkPending.hidden, true);

  error = new PendingAddressChangeError('Address update submission outcome unknown.');
  await form.handlers.submit(event);
  assert.equal(feedback.textContent, error.message);
  assert.equal(checkPending.hidden, false);
  await form.handlers.submit(event);
  assert.equal(attempts, 4, 'the durable gate checks the latest pending state');
  assert.equal(feedback.textContent, error.message);
  assert.equal(checkPending.hidden, false);
  await clear.handlers.click();
  assert.equal(attempts, 4, 'clear shares the pending operation guard');
  await checkPending.handlers.click();
  error = null;
  await clear.handlers.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 5);
  assert.ok(results.siblings.some(node => node.textContent.includes('Address cleared and verified.')));
  assert.equal(find(results, node => node.textContent === 'Clear Address').hidden, true);
  assert.ok(find(results, node => node.textContent === 'Set address'));
  resolved = owner;
  session.account = '0x' + 'b'.repeat(40);
  await searchForm.handlers.submit(event);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(find(results, node => node.textContent === 'Clear Address'), undefined);
  session.account = owner;
  expiry = 0n;
  await searchForm.handlers.submit(event);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(find(results, node => node.textContent === 'Clear Address'), undefined);
});

test('management recovery preserves pending status on lock contention and drops stale retries', async () => {
  const results = new Element();
  const account = '0x' + 'a'.repeat(40);
  let session = { account, chainId: '0x7a69' };
  let changeSession;
  const timers = new Map();
  let nextTimer = 0;
  const operations = [
    ['checkAddressProgress', 'Check pending address update', 'address'],
    ['checkRenewalProgress', 'Check pending renewal', 'renewal'],
    ['checkTransferProgress', 'Check pending transfer', 'transfer']
  ];
  let recover = async () => ({ state: 'pending', hash: '0x123' });
  const verified = [];
  const check = (operation, hash) => {
    if (hash === undefined) return recover(operation);
    verified.push([operation, hash]);
    return { state: 'candidateConfirmed' };
  };
  runInNewContext(readFileSync(new URL('../src/js/app.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, ''), {
    bindPriceOverview, contractExplorerUrl, formatL1,
    document: {
      getElementById: id => id === 'search-result-area' ? results : new Element(),
      querySelector: () => null, querySelectorAll: () => [], createElement: () => new Element(),
      addEventListener: (_name, handler) => handler()
    },
    window: { addEventListener() {}, location: { href: 'http://localhost/' }, history: { replaceState() {} } },
    walletNetworkMode: 'local', localRegistry: { address: account },
    URL, clearInterval() {}, TransactionLockBusyError,
    setTimeout(fn, delay) { const id = ++nextTimer; timers.set(id, { fn, delay }); return id; },
    clearTimeout: id => timers.delete(id),
    getWalletSession: () => session,
    normalizeInput, isShortNameReserved,
    onWalletSessionChange: handler => { changeSession = handler; },
    checkPendingCommitment: async () => ({ state: 'none' }),
    recoverAddressChange: hash => check('address', hash),
    recoverRenewal: hash => check('renewal', hash),
    recoverTransfer: hash => check('transfer', hash)
  });
  await new Promise(resolve => setImmediate(resolve));
  const retries = name => [...timers.values()].filter(({ fn }) => fn.name === name);
  const statuses = results.siblings.filter(node => node.textContent?.includes('0x123'));
  const pendingMessages = statuses.map(node => node.textContent);
  assert.equal(statuses.length, 3);
  recover = async () => { throw new TransactionLockBusyError(); };
  for (const [timerName, buttonLabel] of operations) {
    assert.equal(retries(timerName).length, 1);
    await retries(timerName)[0].fn();
    const button = results.siblings.find(node => node.textContent === buttonLabel);
    assert.equal(button.hidden, false);
    await button.handlers.click();
    assert.deepEqual(retries(timerName).map(({ delay }) => delay), [3000]);
  }
  assert.deepEqual(statuses.map(node => node.textContent), pendingMessages);

  const hash = '0x' + 'f'.repeat(64);
  for (const [, , operation] of operations) {
    const index = results.siblings.findIndex(node => node.children[0]?.id === operation + '-hash-verification');
    const button = results.siblings[index - 1];
    const [form] = results.siblings[index].children;
    const [label, , feedback] = form.children;
    const [input] = label.children;
    assert.equal(button.hidden, false);
    button.handlers.click();
    input.value = hash;
    await form.handlers.submit({ preventDefault() {} });
    assert.match(feedback.textContent, /included successfully.*still unresolved/);
    assert.equal(button.hidden, false);
  }
  assert.deepEqual(verified, operations.map(([, , operation]) => [operation, hash]));
  assert.deepEqual(statuses.map(node => node.textContent), pendingMessages);

  const [addressCheck, renewalCheck, transferCheck] = operations.map(([, label]) =>
    results.siblings.find(node => node.textContent === label));
  const addressStatus = statuses.find(node => node.textContent.includes('Address update'));
  const renewalStatus = statuses.find(node => node.textContent.includes('Renewal'));
  const transferStatus = statuses.find(node => node.textContent.includes('Transfer'));
  assert.ok(statuses.every(node => node.className.includes('transaction-status')));
  recover = async () => ({ state: 'success', label: 'lucas', clearing: true, hash });
  await addressCheck.handlers.click();
  assert.match(addressStatus.textContent, /Address cleared and verified/);
  assert.ok(addressStatus.textContent.includes(hash));
  assert.equal(renewalCheck.hidden, false);
  assert.match(renewalStatus.textContent, /pending confirmation/);

  recover = async () => { throw new Error('Transfer status unavailable.'); };
  await transferCheck.handlers.click();
  recover = async () => ({ state: 'success', label: 'lucas', hash });
  await renewalCheck.handlers.click();
  assert.equal(addressStatus.hidden, true);
  assert.match(renewalStatus.textContent, /Renewal confirmed/);
  assert.ok(renewalStatus.textContent.includes(hash));
  assert.equal(transferStatus.hidden, false);
  assert.equal(transferStatus.textContent, 'Transfer status unavailable.');
  assert.equal(transferCheck.hidden, false);

  recover = async () => ({ state: 'pending', hash });
  await renewalCheck.handlers.click();
  recover = async () => ({ state: 'success', label: 'lucas', hash });
  await transferCheck.handlers.click();
  assert.match(transferStatus.textContent, /Transfer confirmed/);
  assert.equal(renewalStatus.hidden, false);
  assert.equal(renewalCheck.hidden, false);
  assert.match(renewalStatus.textContent, /pending confirmation/);

  recover = async () => ({ state: 'none' });
  for (const [timerName] of operations) {
    await retries(timerName)[0]?.fn();
    assert.equal(retries(timerName).length, 0);
  }

  const response = Promise.withResolvers();
  recover = () => response.promise;
  const checks = operations.map(([, label]) => results.siblings.find(node => node.textContent === label).handlers.click());
  session = { account, chainId: '0x1d' };
  changeSession();
  response.reject(new TransactionLockBusyError());
  await Promise.all(checks);
  assert.equal(timers.size, 0);
  assert(results.siblings.filter(node => node.textContent === 'Verify transaction hash').every(node => node.hidden));
});
