import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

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
  const session = { account: owner, chainId: '0x7a69' };
  const event = { preventDefault() {} };
  const find = (root, predicate) => predicate(root) ? root : root.children.map(node => find(node, predicate)).find(Boolean);
  class PendingAddressChangeError extends Error {}
  let error = new Error('Wallet does not have the Local Anvil block yet.');
  let attempts = 0;
  runInNewContext(readFileSync(new URL('../src/js/app.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, ''), {
    document: {
      getElementById: id => ({ 'search-form': searchForm, 'search-input': searchInput, 'search-result-area': results, 'search-status': searchStatus })[id],
      querySelector: () => null, querySelectorAll: () => [], createElement: () => new Element(),
      addEventListener: (_name, handler) => handler()
    },
    window: {
      confirm: () => true, addEventListener() {},
      location: { href: 'http://localhost/?name=lucas.gl1' }, history: { replaceState() {} }
    },
    URL, setTimeout: () => 0, clearTimeout() {}, clearInterval() {},
    localRegistry: { rpcUrl: 'http://127.0.0.1:8545', address: owner, chainId: 31337n },
    getWalletSession: () => session, onWalletSessionChange() {},
    createRegistry: async () => ({ snapshot: async () => ({
      timestamp: 1n, blockNumber: 1n, idOf: async () => 1n, available: async () => false,
      rentPrice: async () => 1n, ownerOf: async () => owner, resolve: async () => owner, expiries: async () => 10n
    }) }),
    checkPendingCommitment: async () => ({ state: 'none' }),
    recoverAddressChange: async () => ({ state: 'none' }),
    recoverRenewal: async () => ({ state: 'none' }),
    recoverTransfer: async () => ({ state: 'none' }),
    quoteAddressChange: async (label, address) => ({ label, address, current: owner }),
    submitAddressChange: async () => { attempts++; throw error; },
    PendingAddressChangeError
  });
  await new Promise(resolve => setImmediate(resolve));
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
  assert.equal(attempts, 3);
  assert.match(feedback.textContent, /Check the pending operation/);
});
