import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { localRegistry } from '../src/js/registry.local.js';
import { genesisRegistry } from '../src/js/registry.production.js';

const source = readFileSync(new URL('../src/js/wallet.js', import.meta.url), 'utf8')
  .replace(/^import .*;$/gm, '').replace(/^export /gm, '');
const wanted = '0x7a69';
const account = '0x' + 'a'.repeat(40);

class Element {
  children = [];
  handlers = {};
  parentElement = {};
  classList = { toggle() {} };
  addEventListener(event, handler) { this.handlers[event] = handler; }
  append(child) { this.children.push(child); }
  replaceChildren() { this.children = []; }
}

async function openWallet({ mode = 'local', switchChain, addChain, chainRead, rpcChains = [wanted],
  remembered = false, autoConnect = true, initialAccounts = [account], requestAccounts, accountRead,
  isUnlocked } = {}) {
  const nodes = new Map();
  const window = new Element();
  const calls = [];
  const steps = [];
  window.dispatchEvent = () => {};
  window.ethereum = { request() { assert.fail('Selected EIP-6963 wallet must handle the request'); } };
  let chain = '0x1';
  let accounts = initialAccounts;
  const setChain = value => { chain = value; };
  const listeners = new Map();
  const provider = {
    on: (event, handler) => listeners.set(event, handler),
    removeListener: event => listeners.delete(event),
    async request(request) {
      calls.push(request);
      steps.push(request.method);
      switch (request.method) {
        case 'eth_requestAccounts': return requestAccounts ? requestAccounts() : accounts;
        case 'eth_accounts': return accountRead ? accountRead(accounts) : accounts;
        case 'eth_chainId': return chainRead ? chainRead(chain, listeners) : chain;
        case 'wallet_switchEthereumChain':
          if (switchChain) return switchChain(setChain, request);
          setChain(request.params[0].chainId);
          return null;
        case 'wallet_addEthereumChain':
          if (addChain) return addChain(setChain, request);
          setChain(request.params[0].chainId);
          return null;
        default: assert.fail('Unexpected provider request');
      }
    }
  };
  if (isUnlocked) provider._metamask = { isUnlocked };
  const selection = { rdns: 'io.rabby', name: 'Rabby' };
  const storage = new Map(remembered ? [['helyx.wallet.selection', JSON.stringify(selection)]] : []);
  const api = runInNewContext(source + '\n({ getWalletSession, recheckWalletAuthorization });', {
    document: {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, new Element());
        return nodes.get(id);
      },
      addEventListener(name, handler) { if (name === 'DOMContentLoaded') handler(); },
      createElement: () => new Element()
    },
    window, localRegistry, genesisRegistry, walletNetworkMode: mode, EventTarget, Event, URL, AbortSignal,
    localStorage: {
      getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key)
    },
    setTimeout: () => 0, clearTimeout() {},
    async fetch(url, options) {
      assert.equal(url.href, 'http://127.0.0.1:8545/');
      assert.equal(options.redirect, 'error');
      const body = JSON.parse(options.body);
      assert.equal(body.method, 'eth_chainId');
      steps.push('rpc:eth_chainId');
      const result = rpcChains.length > 1 ? rpcChains.shift() : rpcChains[0];
      return { ok: true, json: async () => ({ jsonrpc: '2.0', id: body.id, result }) };
    }
  });
  const button = nodes.get('wallet-switch');
  assert.equal(button.hidden, true);
  window.handlers['eip6963:announceProvider']({ detail: { provider, info: { uuid: 'rabby', ...selection } } });
  const connect = () => nodes.get('wallet-options').children[0].handlers.click();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  if (remembered) await flush();
  else if (autoConnect) {
    await connect();
    assert.equal(button.hidden, false);
    calls.length = steps.length = 0;
  }
  return { button, calls, steps, status: nodes.get('wallet-status'), network: nodes.get('wallet-network'),
    label: nodes.get('wallet-label'), connect, flush, storage, ...api,
    setAccounts(value) { accounts = value; },
    changeAccounts(value, announced = value) { accounts = value; listeners.get('accountsChanged')(announced); },
    changeChain(value) { chain = value; listeners.get('chainChanged')(value); } };
}

test('switches the selected wallet after checking the local RPC', async () => {
  const view = await openWallet();
  assert.equal(view.button.textContent, 'Add / Switch to Local Anvil');
  await view.button.handlers.click();
  assert.deepEqual(view.steps, ['rpc:eth_chainId', 'wallet_switchEthereumChain', 'eth_accounts', 'eth_chainId']);
  assert.equal(view.button.hidden, true);
  assert.equal(view.network.textContent, 'Local Anvil (development)');
  assert.match(view.status.textContent, /Connected to Local Anvil/);
});

test('repeated wallet events report interrupted verification after the refresh retry', async () => {
  let readsAfterSwitch = 0;
  const view = await openWallet({
    chainRead(chain, listeners) {
      if (chain === wanted) {
        readsAfterSwitch++;
        listeners.get('chainChanged')(wanted);
      }
      return chain;
    }
  });
  await view.button.handlers.click();
  assert.equal(readsAfterSwitch, 2);
  assert.match(view.status.textContent, /Wallet verification interrupted/);
  assert.equal(view.steps.filter(method => method === 'wallet_switchEthereumChain').length, 1);
  assert.equal(view.steps.includes('eth_requestAccounts'), false);
});

test('adds an unknown chain and switches again if the wallet stays on its previous chain', async () => {
  let switches = 0;
  const view = await openWallet({
    switchChain(setChain) {
      if (++switches === 1) throw { code: -32603, data: { originalError: { code: 4902 } } };
      setChain(wanted);
    },
    addChain() {}
  });
  await view.button.handlers.click();
  assert.deepEqual(view.steps, ['rpc:eth_chainId', 'wallet_switchEthereumChain',
    'rpc:eth_chainId', 'wallet_addEthereumChain', 'eth_accounts', 'eth_chainId',
    'rpc:eth_chainId', 'wallet_switchEthereumChain', 'eth_accounts', 'eth_chainId']);
  const added = view.calls.find(call => call.method === 'wallet_addEthereumChain');
  assert.deepEqual(JSON.parse(JSON.stringify(added.params[0])), {
    chainId: wanted, chainName: 'Local Anvil', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: ['http://127.0.0.1:8545']
  });
  assert.equal(view.button.hidden, true);
});

test('decline keeps the current chain and leaves the action available', async () => {
  const view = await openWallet({ switchChain() { throw { code: 4001, message: 'private wallet details' }; } });
  await view.button.handlers.click();
  assert.deepEqual(view.steps, ['rpc:eth_chainId', 'wallet_switchEthereumChain']);
  assert.match(view.status.textContent, /Request declined/);
  assert.doesNotMatch(view.status.textContent, /private wallet details/);
  assert.equal(view.network.textContent, 'Wrong network');
  assert.equal(view.button.disabled, false);
});

test('unsupported switching or addition displays manual network settings', async () => {
  for (const unsupported of ['switch', 'add']) {
    const view = await openWallet({
      switchChain() { throw { code: unsupported === 'switch' ? 4200 : 4902 }; },
      addChain() { throw { code: -32601 }; }
    });
    await view.button.handlers.click();
    assert.match(view.status.textContent, /does not support/);
    assert.match(view.status.textContent, /Local Anvil · chain ID 31337 · RPC http:\/\/127\.0\.0\.1:8545 · ETH/);
    assert.equal(view.calls.some(call => call.method === 'wallet_addEthereumChain'), unsupported === 'add');
  }
});

test('a wrong RPC chain prevents both an initial switch and a fallback add', async () => {
  for (const rpcChains of [['0x1d'], [wanted, '0x1d']]) {
    const view = await openWallet({ rpcChains, switchChain() { throw { code: 4902 }; } });
    await view.button.handlers.click();
    assert.equal(view.calls.some(call => call.method === 'wallet_addEthereumChain'), false);
    assert.equal(view.steps.at(-1), 'rpc:eth_chainId');
    assert.match(view.status.textContent, /wrong chain ID/);
  }
});

test('an unavailable RPC and a disconnected wallet show recovery guidance', async () => {
  const unavailable = await openWallet({ rpcChains: [undefined] });
  await unavailable.button.handlers.click();
  assert.deepEqual(unavailable.steps, ['rpc:eth_chainId']);
  assert.match(unavailable.status.textContent, /Local Anvil RPC is unavailable/);

  const disconnected = await openWallet({ switchChain() { throw { code: 4900 }; } });
  await disconnected.button.handlers.click();
  assert.match(disconnected.status.textContent, /Wallet network connection unavailable/);
  assert.equal(disconnected.button.hidden, true);
});

test('production retains the Genesis L1 switch and explicit add actions', async () => {
  const view = await openWallet({ mode: 'production', switchChain() { throw { code: 4902 }; } });
  assert.equal(view.button.textContent, 'Switch to Genesis L1');
  await view.button.handlers.click();
  assert.deepEqual(view.steps, ['wallet_switchEthereumChain']);
  assert.equal(view.button.textContent, 'Add Genesis L1');
  await view.button.handlers.click();
  assert.deepEqual(view.steps, ['wallet_switchEthereumChain', 'wallet_addEthereumChain', 'eth_accounts', 'eth_chainId']);
});

test('first connection uses current account access despite a stale locked flag', async () => {
  const view = await openWallet({
    mode: 'production', autoConnect: false, initialAccounts: [], isUnlocked: async () => false,
    requestAccounts() {
      view.changeAccounts([account]);
      return [account];
    }
  });
  assert.equal(view.storage.has('helyx.wallet.selection'), false);
  assert.deepEqual(view.steps, []);

  await view.connect();
  assert.equal(view.getWalletSession().account, account);
  assert.match(view.label.textContent, /^0xaaaa/);
  assert.deepEqual(JSON.parse(view.storage.get('helyx.wallet.selection')), { rdns: 'io.rabby', name: 'Rabby' });
  assert.deepEqual(view.steps, ['eth_requestAccounts', 'eth_accounts', 'eth_chainId']);

  const next = '0x' + 'b'.repeat(40);
  view.changeAccounts([next]);
  await view.flush();
  assert.equal(view.getWalletSession().account, next);
  assert.deepEqual(view.steps.slice(3), ['eth_accounts', 'eth_chainId']);
});

test('first connection requires a valid current account read after the approval and account event', async () => {
  for (const [unlocked, accounts, message] of [
    [false, [], /Wallet is locked/],
    [true, [], /authorization is unavailable/],
    [true, ['invalid address'], /authorization is unavailable/]
  ]) {
    const view = await openWallet({
      autoConnect: false, initialAccounts: [], isUnlocked: async () => unlocked,
      requestAccounts() {
        view.changeAccounts(accounts, [account]);
        return [account];
      }
    });
    await view.connect();
    assert.equal(view.getWalletSession().account, '');
    assert.equal(view.label.textContent, 'Reconnect Wallet');
    assert.match(view.status.textContent, message);
    assert.equal(view.storage.has('helyx.wallet.selection'), false);

    view.changeAccounts(accounts, [account]);
    await view.flush();
    assert.equal(view.getWalletSession().account, '');
    assert.match(view.status.textContent, message);
    assert.equal(view.steps.filter(method => method === 'eth_requestAccounts').length, 1);
  }
});

test('declining first connection does not read or publish an account', async () => {
  const view = await openWallet({
    autoConnect: false,
    requestAccounts() { throw { code: 4001 }; }
  });
  await view.connect();
  assert.deepEqual(view.steps, ['eth_requestAccounts']);
  assert.equal(view.getWalletSession().account, '');
  assert.equal(view.storage.has('helyx.wallet.selection'), false);
  assert.match(view.status.textContent, /Request declined/);
});

test('remembered selection silently verifies authorization and handles locked or unavailable accounts', async () => {
  const connected = await openWallet({ remembered: true });
  assert.equal(connected.getWalletSession().account, account);
  assert.deepEqual(connected.steps, ['eth_accounts', 'eth_chainId']);

  const locked = await openWallet({ remembered: true, initialAccounts: [], isUnlocked: async () => false });
  assert.equal(locked.getWalletSession().account, '');
  assert.equal(locked.label.textContent, 'Reconnect Wallet');
  assert.match(locked.status.textContent, /Wallet is locked/);
  assert.ok(locked.storage.has('helyx.wallet.selection'));
  assert.deepEqual(locked.steps, ['eth_accounts', 'eth_chainId']);

  const unauthorized = await openWallet({ remembered: true, initialAccounts: [] });
  assert.equal(unauthorized.getWalletSession().account, '');
  assert.match(unauthorized.status.textContent, /authorization is unavailable/);
  assert.doesNotMatch(unauthorized.status.textContent, /locked/);
  assert.equal(unauthorized.steps.includes('eth_requestAccounts'), false);
  unauthorized.changeAccounts([account]);
  await unauthorized.flush();
  await unauthorized.connect();
  assert.equal(unauthorized.steps.filter(method => method === 'eth_requestAccounts').length, 1);
});

test('account and chain events revalidate authorized accounts before publishing a session', async () => {
  const view = await openWallet({ remembered: true });
  const next = '0x' + 'b'.repeat(40);
  view.changeAccounts([next], [account]);
  assert.equal(view.getWalletSession().account, '');
  await view.flush();
  assert.equal(view.getWalletSession().account, next);
  assert.match(view.label.textContent, /^0xbbbb/);
  view.changeChain(wanted);
  assert.equal(view.getWalletSession().account, '');
  await view.flush();
  assert.equal(view.getWalletSession().account, next);
  assert.equal(view.getWalletSession().chainId, wanted);
  assert.deepEqual(view.steps, ['eth_accounts', 'eth_chainId', 'eth_accounts', 'eth_chainId', 'eth_accounts', 'eth_chainId']);
});

test('a signing error preserves a readable account on the original chain', async () => {
  const view = await openWallet({ remembered: true });
  view.changeChain(wanted);
  await view.flush();
  const session = view.getWalletSession();
  view.steps.length = 0;
  await view.recheckWalletAuthorization(session);
  assert.equal(view.getWalletSession(), session);
  assert.match(view.label.textContent, /0xaaaa/);
  assert.deepEqual(view.steps, ['eth_accounts', 'eth_chainId']);
});

test('a signing error requires explicit reconnect after verified loss of access', async () => {
  let unlocked = true;
  const view = await openWallet({ remembered: true, isUnlocked: async () => unlocked });
  const previous = view.getWalletSession();
  view.changeChain(wanted);
  await view.flush();
  await view.recheckWalletAuthorization(previous);
  assert.equal(view.getWalletSession().account, account);
  view.setAccounts([]);
  assert.equal(await view.recheckWalletAuthorization(view.getWalletSession()), 'accessLost');
  assert.equal(view.getWalletSession().account, '');
  assert.equal(view.label.textContent, 'Reconnect Wallet');
  assert.match(view.status.textContent, /authorization is unavailable/);
  unlocked = false;
  view.changeAccounts([account]);
  await view.flush();
  assert.equal(view.getWalletSession().account, '');
  assert.match(view.status.textContent, /authorization is unavailable/);
  const next = '0x' + 'b'.repeat(40);
  view.changeAccounts([next]);
  await view.flush();
  assert.equal(view.getWalletSession().account, next);
  view.changeAccounts([account]);
  await view.flush();
  assert.equal(view.getWalletSession().account, '');
  assert.equal(view.steps.includes('eth_requestAccounts'), false);
  await view.connect();
  assert.equal(view.getWalletSession().account, account);
  assert.equal(view.steps.filter(method => method === 'eth_requestAccounts').length, 1);
});

test('a delayed authorization check cannot replace a newer account and chain session', async () => {
  let response;
  const view = await openWallet({ remembered: true, accountRead: accounts => response ?? accounts });
  view.changeChain(wanted);
  await view.flush();
  const late = Promise.withResolvers();
  response = late.promise;
  const check = view.recheckWalletAuthorization(view.getWalletSession());
  await view.flush();
  response = null;
  const next = '0x' + 'b'.repeat(40);
  view.changeAccounts([next]);
  view.changeChain('0x1');
  await view.flush();
  late.resolve([]);
  await check;
  assert.equal(view.getWalletSession().account, next);
  assert.equal(view.getWalletSession().chainId, '0x1');
});
