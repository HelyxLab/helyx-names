import { bindPriceOverview, contractExplorerUrl, formatL1 } from '../src/js/price-overview.js';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { checkGenesisConnection, genesisRegistry, readGenesisSettlementEvidence, createGenesisSettlementClients } from '../src/js/registry.production.js';
import { createRegistry, isShortNameReserved, normalizeName } from '../src/js/registry.js';

const src = new URL('../src/js/', import.meta.url);
const [primary, firstFallback, secondFallback] = [
  'https://evm.vicky.gl1infra.online/', 'https://evm.genesisl1.firsttensor.com/', 'https://rpc.genesisl1.org/'
];

function rpcReply(id, result) {
  return { ok: true, json: async () => ({ jsonrpc: '2.0', id, result }) };
}

function mockConnectivity(t, respond) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { method, params, id } = JSON.parse(options.body);
    assert.equal(options.method, 'POST');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(params, []);
    calls.push([url.href, method]);
    return respond(url.href, method, id, options.signal);
  });
  return calls;
}

test('Genesis connectivity verifies the chain before reading the height', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  let chainId = '0x1d';
  let height = '0xd6b9a0';
  const rpcUrl = 'https://genesis-rpc.example/';
  globalThis.fetch = async (url, options) => {
    assert.equal(url.href, rpcUrl);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'POST');
    const { method, id, params } = JSON.parse(options.body);
    calls.push(method);
    assert.deepEqual(params, []);
    return { ok: true, json: async () => ({ jsonrpc: '2.0', id,
      result: method === 'eth_chainId' ? chainId : height }) };
  };

  assert.deepEqual(await checkGenesisConnection({ rpcUrl }), { chainId: 29n, blockNumber: 0xd6b9a0n });
  assert.deepEqual(calls.splice(0), ['eth_chainId', 'eth_blockNumber']);
  chainId = '0x7a69';
  await assert.rejects(checkGenesisConnection({ rpcUrl }), /chain mismatch.*29.*31337/i);
  assert.deepEqual(calls.splice(0), ['eth_chainId']);
  chainId = '0x1d';
  height = 'invalid';
  await assert.rejects(checkGenesisConnection({ rpcUrl }), /invalid eth_blockNumber/);
  assert.deepEqual(calls.splice(0), ['eth_chainId', 'eth_blockNumber']);
  await assert.rejects(checkGenesisConnection({ rpcUrl: 'http://127.0.0.1:8545' }), /HTTPS RPC/);
  assert.deepEqual(calls, []);
});

test('Genesis connectivity reports unavailable and timed-out RPCs', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => ({ ok: false, status: 503 });
  await assert.rejects(checkGenesisConnection(), /RPC is unavailable/);
  const controller = new AbortController();
  let requests = 0;
  globalThis.fetch = async (url, { signal }) => {
    requests++;
    controller.abort(new DOMException('Timed out', 'TimeoutError'));
    signal.throwIfAborted();
  };
  await assert.rejects(checkGenesisConnection({ signal: controller.signal }), /timed out/);
  assert.equal(requests, 1, 'caller abort stops the entire check');
});

test('primary success never contacts a fallback', async t => {
  const calls = mockConnectivity(t, (_, method, id) => rpcReply(id, method === 'eth_chainId' ? '0x1d' : '0x2a'));
  assert.deepEqual(await checkGenesisConnection(), { chainId: 29n, blockNumber: 42n });
  assert.deepEqual(calls, [[primary, 'eth_chainId'], [primary, 'eth_blockNumber']]);
});

test('transport failure falls back and verifies the replacement chain before reading height', async t => {
  const calls = mockConnectivity(t, (url, method, id) => {
    if (url === primary) throw new TypeError('Network error');
    return rpcReply(id, method === 'eth_chainId' ? '0x1d' : '0x2a');
  });
  assert.deepEqual(await checkGenesisConnection(), { chainId: 29n, blockNumber: 42n });
  assert.deepEqual(calls, [
    [primary, 'eth_chainId'], [firstFallback, 'eth_chainId'], [firstFallback, 'eth_blockNumber']
  ]);
});

test('HTTP rate limiting and a JSON-RPC limit error reach only the approved second fallback', async t => {
  const calls = mockConnectivity(t, (url, method, id) => {
    if (url === primary) return { ok: false, status: 429 };
    if (url === firstFallback) return { ok: true, json: async () => ({ jsonrpc: '2.0', id, error: { code: -32005 } }) };
    return rpcReply(id, method === 'eth_chainId' ? '0x1d' : '0x2a');
  });
  assert.deepEqual(await checkGenesisConnection(), { chainId: 29n, blockNumber: 42n });
  assert.deepEqual(calls, [
    [primary, 'eth_chainId'], [firstFallback, 'eth_chainId'], [secondFallback, 'eth_chainId'], [secondFallback, 'eth_blockNumber']
  ]);
});

test('an all-provider outage is bounded and explicit URLs remain single-endpoint checks', async t => {
  const calls = mockConnectivity(t, (_, method, id) => method === 'eth_chainId'
    ? rpcReply(id, '0x1d') : { ok: false, status: 503 });
  await assert.rejects(checkGenesisConnection(), /RPC is unavailable/);
  assert.deepEqual(calls.splice(0), [primary, firstFallback, secondFallback].flatMap(url => [
    [url, 'eth_chainId'], [url, 'eth_blockNumber']
  ]));
  await assert.rejects(checkGenesisConnection({ rpcUrl: primary }), /RPC is unavailable/);
  assert.deepEqual(calls, [[primary, 'eth_chainId'], [primary, 'eth_blockNumber']]);
});

test('wrong-chain or malformed height evidence fails closed without another provider', async t => {
  let chainId = '0x7a69';
  let primaryUnavailable = false;
  const calls = mockConnectivity(t, (url, method, id) => {
    if (url === primary && primaryUnavailable) {
      return method === 'eth_chainId' ? rpcReply(id, '0x1d') : { ok: false, status: 503 };
    }
    return rpcReply(id, method === 'eth_chainId' ? chainId : 'invalid');
  });
  await assert.rejects(checkGenesisConnection(), /chain mismatch.*29.*31337/i);
  assert.deepEqual(calls.splice(0), [[primary, 'eth_chainId']]);
  primaryUnavailable = true;
  await assert.rejects(checkGenesisConnection(), /chain mismatch.*29.*31337/i);
  assert.deepEqual(calls.splice(0), [
    [primary, 'eth_chainId'], [primary, 'eth_blockNumber'], [firstFallback, 'eth_chainId']
  ]);
  chainId = '0x1d';
  await assert.rejects(checkGenesisConnection(), /invalid eth_blockNumber/);
  assert.deepEqual(calls, [
    [primary, 'eth_chainId'], [primary, 'eth_blockNumber'], [firstFallback, 'eth_chainId'], [firstFallback, 'eth_blockNumber']
  ]);
});

test('a provider timeout can fall back but the total deadline cancels the remaining attempts', async t => {
  const timers = [];
  t.mock.method(AbortSignal, 'timeout', delay => {
    const controller = new AbortController();
    timers.push({ delay, controller });
    return controller.signal;
  });
  let holdFallback = false;
  const calls = mockConnectivity(t, (url, method, id, signal) => {
    if (method === 'eth_chainId') return rpcReply(id, '0x1d');
    if (url !== primary && !holdFallback) return rpcReply(id, '0x2a');
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const started = () => new Promise(resolve => setImmediate(resolve));

  const succeeds = checkGenesisConnection();
  await started();
  assert.deepEqual(timers.map(timer => timer.delay), [8000, 3000]);
  timers[1].controller.abort();
  assert.deepEqual(await succeeds, { chainId: 29n, blockNumber: 42n });
  assert.deepEqual(calls.splice(0), [
    [primary, 'eth_chainId'], [primary, 'eth_blockNumber'], [firstFallback, 'eth_chainId'], [firstFallback, 'eth_blockNumber']
  ]);

  holdFallback = true;
  timers.length = 0;
  const expires = checkGenesisConnection();
  await started();
  timers[1].controller.abort();
  await started();
  assert.deepEqual(timers.map(timer => timer.delay), [8000, 3000, 3000]);
  timers[0].controller.abort();
  await assert.rejects(expires, /RPC check timed out/);
  assert.deepEqual(calls, [
    [primary, 'eth_chainId'], [primary, 'eth_blockNumber'], [firstFallback, 'eth_chainId'], [firstFallback, 'eth_blockNumber']
  ]);
});

function mountGenesisUi(registryConfig, options, priceRoot = null) {
  const forbidden = () => assert.fail('Production UI entered a local registry or wallet flow');
  class Element {
    handlers = {};
    children = [];
    style = {};
    addEventListener(name, fn) { this.handlers[name] = fn; }
    focus() {}
    setAttribute() {}
    removeAttribute() {}
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    get lastElementChild() { return this.children.at(-1); }
    insertBefore(node, sibling) { this.children.splice(this.children.indexOf(sibling), 0, node); }
  }
  const nodes = new Map();
  const getElementById = id => {
    if (id === 'price-overview') return priceRoot;
    if (id === 'mobile-toggle') return null;
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  const submit = new Element();
  getElementById('search-form').querySelector = () => submit;
  runInNewContext(readFileSync(new URL('app.js', src), 'utf8').replace(/^import .*;$/gm, ''), {
    bindPriceOverview, contractExplorerUrl, formatL1,
    document: {
      getElementById,
      addEventListener: (_, ready) => ready(),
      createElement: () => new Element(),
      querySelector: () => null,
      querySelectorAll: () => []
    },
    window: { location: new URL('http://localhost:8000/'), history: { pushState() {} }, addEventListener() {} },
    URL, normalizeInput: normalizeName, isShortNameReserved,
    walletNetworkMode: 'production', genesisRegistry: registryConfig, genesisTransactionMode: () => null,
    createRegistry: forbidden, readMyNames: forbidden, bindPrimaryName: forbidden,
    getWalletSession: forbidden, onWalletSessionChange: forbidden,
    get localRegistry() { return forbidden(); },
    ...options
  });
  return { nodes, submit };
}

test('Genesis UI checks connectivity without entering local registry or wallet flows when unconfigured', async () => {
  let checkCount = 0;
  const { nodes, submit } = mountGenesisUi({ ...genesisRegistry, deployment: null }, {
    async checkGenesisConnection() {
      checkCount++;
      if (checkCount === 2) throw new Error('Genesis L1 RPC is unavailable.');
      return { chainId: 29n, blockNumber: 42n };
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  const [card] = nodes.get('search-result-area').children;
  const [, missing, status, check] = card.children;
  assert.equal(missing.textContent, 'Registry not deployed.');
  assert.equal(nodes.get('my-names-status').textContent, missing.textContent);
  assert.equal(nodes.get('my-names-network').textContent, 'Genesis L1');
  assert.equal(nodes.get('my-names-load').disabled, true);
  assert.equal(nodes.get('my-names-continue').hidden, true);
  assert.equal(nodes.get('search-input').disabled, true);
  assert.equal(submit.disabled, true);
  let prevented = false;
  nodes.get('search-form').handlers.submit({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.match(status.textContent, /Chain ID 29 · Block 42/);
  assert.equal(checkCount, 1);
  await check.handlers.click();
  assert.match(status.textContent, /unavailable/);
  assert.equal(check.disabled, false);
  assert.equal(checkCount, 2);
});

test('Genesis lookup uses the deployed 5.1 registry and exposes only read results', async t => {
  const abi = JSON.parse(readFileSync(new URL('abi/GL1Names.v5.1.json', src), 'utf8'));
  const { address, deploymentTxHash, blockNumber, runtimeCodeSha256 } = genesisRegistry.deployment;
  assert.equal(address, '0x37fC8a647Ef9b366ee9c9181Ca739439c9d292DF');
  assert.equal(deploymentTxHash, '0xe60f9292dd357b416214f3f5f298c27941782fbbfa3b519c5946f46717fc2d8c');
  assert.equal(blockNumber, 14091743n);
  assert.equal(runtimeCodeSha256, abi.runtimeCodeSha256);

  const code = '0x6001600055';
  const fixtureAbi = { ...abi,
    runtimeCodeSha256: '0x' + createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex') };
  const hash = '0x' + '1'.repeat(64);
  const owner = '0x' + 'b'.repeat(40);
  const pin = { blockHash: hash, requireCanonical: true };
  const word = value => '0x' + value.toString(16).padStart(64, '0');
  const results = { 'available(string)': word(0n), 'rentPrice(string,uint256)': word(15n * 10n ** 18n),
    'idOf(string)': word(1n), 'ownerOf(uint256)': word(owner.slice(2)), 'resolve(string)': word(owner.slice(2)),
    'expiries(uint256)': word(1600n), 'shortNamesReleaseAt()': word(0n) };

  for (const scenario of ['active', 'available', 'reserved', 'wrong chain', 'wrong code', 'stale tip', 'unavailable']) {
    await t.test(scenario, async t => {
      const calls = [];
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (String(url).endsWith('/abi/GL1Names.v5.1.json')) return { ok: true, json: async () => fixtureAbi };
        assert.equal(String(url), primary);
        const { id, method, params } = JSON.parse(options.body);
        calls.push(method);
        if (scenario === 'unavailable') return { ok: false, status: 503 };
        if (method === 'eth_chainId') return rpcReply(id, scenario === 'wrong chain' ? '0x7a69' : '0x1d');
        if (method === 'eth_getBlockByNumber') {
          return rpcReply(id, { number: '0x' + (blockNumber + (scenario === 'stale tip' ? -1n : 1n)).toString(16),
            hash, timestamp: '0x300' });
        }
        if (method === 'eth_getCode') {
          assert.deepEqual(params, [address, pin]);
          return rpcReply(id, scenario === 'wrong code' ? '0x' : code);
        }
        assert.equal(method, 'eth_call');
        assert.equal(params[0].to, address);
        assert.deepEqual(params[1], pin);
        const signature = Object.keys(results).find(name => params[0].data.startsWith(abi.methodIdentifiers[name]));
        assert.ok(signature);
        if (scenario === 'available' && signature === 'available(string)') return rpcReply(id, word(1n));
        return rpcReply(id, results[signature]);
      });
      const { nodes, submit } = mountGenesisUi(genesisRegistry, { createRegistry });
      const input = nodes.get('search-input');
      assert.ok(!input.disabled && !submit.disabled);
      assert.equal(nodes.get('my-names-load').disabled, true);
      input.value = scenario === 'reserved' ? 'a.gl1' : 'helyx.gl1';
      await nodes.get('search-form').handlers.submit({ preventDefault() {} });
      const flatten = node => [node.textContent, ...node.children.flatMap(flatten)];
      const [card] = nodes.get('search-result-area').children;
      const copy = flatten(card).join(' ');
      assert.match(copy, /Genesis L1 · Read-only/);
      assert.ok(copy.includes(address));
      assert.doesNotMatch(copy, /Commit name|Set address|Clear Address|Renew name|Transfer name/);
      if (scenario === 'active' || scenario === 'available') {
        assert.match(copy, scenario === 'active' ? /Active · Read from Genesis L1/ : /Available · Read from Genesis L1/);
        assert.match(copy, /Annual price\s+15 L1/);
        assert.ok(copy.includes(owner));
        assert.ok(calls.includes('eth_call'));
      } else if (scenario === 'reserved') {
        assert.match(copy, /Reserved · Registration opens/);
        assert.equal(calls.filter(method => method === 'eth_call').length, 1);
      } else {
        assert.match(copy, /registry unavailable/i);
        assert.ok(!calls.includes('eth_call'));
      }
    });
  }
});

test('production mode rejects every write entry point before contacting even an Anvil wallet', async t => {
  assert.equal(genesisRegistry.writesEnabled, false);
  const folder = mkdtempSync(join(tmpdir(), 'helyx-genesis-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  cpSync(src, folder, { recursive: true });
  writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
  const localConfig = join(folder, 'registry.local.js');
  writeFileSync(localConfig, readFileSync(localConfig, 'utf8')
    .replace("walletNetworkMode = 'local'", "walletNetworkMode = 'production'")
    .replace("abiVersion: '5.0'", "abiVersion: '5.1'"));
  writeFileSync(join(folder, 'wallet.js'), `
    export const getWalletSession = () => ({
      account: '0x' + 'a'.repeat(40), chainId: '0x7a69',
      provider: { request() { throw new Error('Unexpected wallet request'); } }
    });
  `);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail('A blocked write must not fetch anything');
  t.after(() => { globalThis.fetch = originalFetch; });
  for (const [file, method] of [
    ['registration', 'submitCommitment'], ['registration', 'completeRegistration'],
    ['renewal', 'submitRenewal'], ['set-address', 'submitAddressChange'], ['transfer', 'submitTransfer'],
    ['primary-name', 'setPrimaryName'], ['primary-name', 'clearPrimaryName'], ['primary-name', 'recoverPrimaryName']
  ]) {
    const api = await import(pathToFileURL(join(folder, file + '.js')).href);
    await assert.rejects(api[method]({}), /Genesis L1 writes are disabled/);
  }
});

test('read RPC priority does not change settlement or wallet RPC order', async t => {
  assert.equal(genesisRegistry.rpcUrl + '/', primary);
  assert.equal(genesisRegistry.walletRpcUrl + '/', 'https://rpc.genesisl1.org/');
  const calls = mockConnectivity(t, (_, method, id) => rpcReply(id, '0x1d'));
  const clients = createGenesisSettlementClients();
  assert.equal(clients.length, 2);
  for (const client of clients) {
    await client('eth_chainId', [], { signal: AbortSignal.timeout(1000) });
  }
  assert.deepEqual(calls, [
    [firstFallback, 'eth_chainId'], [primary, 'eth_chainId']
  ]);
});

test('settlement uses only the fixed FirstTensor and Vicky pair', async t => {
  const height = '0x20';
  const transactionHash = '0x' + '1'.repeat(64);
  const blockHash = '0x' + '2'.repeat(64);
  const block = { number: height, hash: blockHash, parentHash: '0x' + '3'.repeat(64),
    timestamp: '0x1', transactions: [transactionHash] };
  const descendant = { number: '0x21', hash: '0x' + '4'.repeat(64), parentHash: blockHash,
    timestamp: '0x2', transactions: [] };
  const location = { blockHash, blockNumber: height, transactionIndex: '0x0',
    from: '0x' + '1'.repeat(40), to: '0x' + '2'.repeat(40) };
  const results = {
    eth_chainId: '0x1d',
    eth_blockNumber: descendant.number,
    eth_getTransactionByHash: { ...location, hash: transactionHash, chainId: '0x1d', nonce: '0x0', input: '0x', value: '0x0' },
    eth_getTransactionReceipt: { ...location, transactionHash, status: '0x1', gasUsed: '0x5208', contractAddress: null, logs: [] }
  };

  for (const [scenario, expected] of [['healthy', 'agreement'], ['conflict', 'disagreement'], ['outage', 'unavailable']]) {
    await t.test(scenario, async t => {
      const calls = [];
      t.mock.method(globalThis, 'fetch', async (url, options) => {
        const { id, method, params } = JSON.parse(options.body);
        calls.push(url.href);
        assert.equal(options.method, 'POST');
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        assert.ok(options.signal instanceof AbortSignal);
        assert.ok([primary, firstFallback].includes(url.href));
        if (url.href === firstFallback && method === 'eth_chainId' && scenario === 'outage') {
          return { ok: false, status: 503 };
        }
        if (method === 'eth_getBlockByNumber') {
          if (params[0] === height && url.href === firstFallback && scenario === 'conflict') {
            return rpcReply(id, { ...block, hash: descendant.hash });
          }
          return rpcReply(id, params[0] === height ? block : descendant);
        }
        return rpcReply(id, results[method]);
      });
      let charged = 0;
      const budget = { read(count, action) { charged += count; return action(); } };
      const result = await readGenesisSettlementEvidence({ height, transactionHash, budget });
      assert.equal(result.status, expected);
      assert.deepEqual(new Set(calls), new Set([primary, firstFallback]));
      assert.equal(charged, calls.length);
    });
  }
});

const searchAddressFixture = '0x' + 'a'.repeat(40);

function mountUnifiedSearch({
  primary = 'helyx.gl1',
  available = false,
  initialUrl = '',
  reverse
} = {}) {
  const calls = [];
  const browser = {
    location: new URL('http://localhost:8000/' + initialUrl),
    history: {
      pushState(_, __, url) { browser.location = new URL(url); },
      replaceState(_, __, url) { browser.location = new URL(url); }
    },
    addEventListener() {}
  };

  const { nodes } = mountGenesisUi(genesisRegistry, {
    window: browser,
    async createRegistry(config) {
      assert.equal(config.abiVersion, '5.1');
      calls.push('registry');
      return {
        async snapshot() {
          return {
            timestamp: 1n,
            blockNumber: genesisRegistry.deployment.blockNumber + 1n,
            shortNamesReleaseAt: async () => 0n,
            idOf: async () => 1n,
            available: async () => available,
            rentPrice: async () => 15n * 10n ** 18n,
            ownerOf: async () => available ? null : searchAddressFixture,
            resolve: async () => available
              ? '0x' + '0'.repeat(40) : searchAddressFixture,
            expiries: async () => available ? 0n : 10000n,
            async reverseResolve(address) {
              calls.push(['reverse', address]);
              return reverse ? reverse(address) : primary;
            }
          };
        }
      };
    }
  });

  const input = nodes.get('search-input');
  const mode = nodes.get('search-mode');
  const form = nodes.get('search-form');
  const status = nodes.get('search-status');

  function text(node) {
    return [node.textContent || '', ...node.children.map(text)].join(' ');
  }

  return {
    input, mode, status, calls, browser,
    result: () => text(nodes.get('search-result-area')),
    select(value) {
      mode.value = value;
      mode.handlers.change();
    },
    submit(value) {
      input.value = value;
      return form.handlers.submit({ preventDefault() {} });
    }
  };
}

const flushSearch = () => new Promise(resolve => setImmediate(resolve));

test('unified search resolves a primary name without a wallet', async () => {
  const page = mountUnifiedSearch();
  assert.equal(page.mode.value, 'name');
  assert.equal(page.mode.disabled, false);

  page.select('evm');
  assert.equal(page.input.placeholder, 'Enter an EVM address');

  await page.submit(searchAddressFixture);
  assert.match(page.result(), /helyx[.]gl1/);
  assert.match(page.result(), /Primary Name/);
  assert.deepEqual(page.calls, ['registry', ['reverse', searchAddressFixture]]);
  assert.equal(page.browser.location.searchParams.get('address'), searchAddressFixture);
  assert.equal(page.browser.location.searchParams.has('name'), false);

  page.select('name');
  assert.equal(page.input.value, '');
  assert.equal(page.browser.location.searchParams.has('address'), false);
});

test('unified search distinguishes an unset primary name from an RPC failure', async () => {
  const absent = mountUnifiedSearch({ primary: '' });
  absent.select('evm');
  await absent.submit(searchAddressFixture);
  assert.match(absent.result(), /No primary name found for this address/);

  const failed = mountUnifiedSearch({
    reverse() { throw new Error('RPC unavailable'); }
  });
  failed.select('evm');
  await failed.submit(searchAddressFixture);
  assert.match(failed.result(), /registry unavailable/);
  assert.doesNotMatch(failed.result(), /No primary name found/);
});

test('unified search rejects malformed EVM addresses before querying the registry', async () => {
  const page = mountUnifiedSearch();
  page.select('evm');

  for (const invalid of [
    '', '0x123', 'helyx.gl1', '0x' + 'g'.repeat(40),
    '0x' + 'a'.repeat(41), searchAddressFixture + ' '
  ]) {
    await page.submit(invalid);
    assert.match(page.result(), /Invalid EVM address/);
  }
  assert.deepEqual(page.calls, []);
});

test('unified search preserves name validation and short-name reservations', async () => {
  const page = mountUnifiedSearch();

  for (const invalid of ['abc.eth', '-abc', 'abc-', 'ABC', 'a'.repeat(64)]) {
    await page.submit(invalid);
    assert.match(page.status.textContent, /Invalid [. ]*gl1 name/);
  }
  assert.deepEqual(page.calls, []);

  await page.submit('a');
  assert.match(page.result(), /Reserved/);
  assert.deepEqual(page.calls, ['registry']);

  await page.submit('0x123.gl1');
  assert.match(page.result(), /0x123[.]gl1/);
  assert.equal(page.mode.value, 'name');
});

test('unified search reports the primary status of an active name', async () => {
  for (const [primary, expected] of [
    ['helyx.gl1', 'Yes'],
    ['another.gl1', 'No'],
    ['', 'Not set']
  ]) {
    const page = mountUnifiedSearch({ primary });
    await page.submit('helyx.gl1');
    await flushSearch();
    assert.match(page.result(), new RegExp('Primary Name\\s+' + expected));
  }

  const failed = mountUnifiedSearch({
    reverse() { throw new Error('RPC unavailable'); }
  });
  await failed.submit('helyx.gl1');
  await flushSearch();
  assert.match(failed.result(), /Unable to verify/);
  assert.match(failed.result(), /Active/);
});

test('unified search skips reverse lookups for available names', async () => {
  const page = mountUnifiedSearch({ available: true });
  await page.submit('helyx.gl1');
  await flushSearch();
  assert.match(page.result(), /Available/);
  assert.deepEqual(page.calls, ['registry']);
  assert.doesNotMatch(page.result(), /Primary Name/);
});

test('unified search ignores a delayed reverse result after switching modes', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });

  const page = mountUnifiedSearch({
    available: true,
    reverse: () => pending
  });

  page.select('evm');
  const request = page.submit(searchAddressFixture);
  await flushSearch();

  page.select('name');
  await page.submit('another.gl1');

  finish('helyx.gl1');
  await request;

  assert.match(page.result(), /another[.]gl1/);
  assert.doesNotMatch(page.result(), /Primary name found/);
  assert.equal(page.mode.value, 'name');
});

test('unified search restores address links and rejects ambiguous links', async () => {
  const page = mountUnifiedSearch({
    initialUrl: '?address=' + searchAddressFixture
  });
  await flushSearch();

  assert.equal(page.mode.value, 'evm');
  assert.match(page.result(), /helyx[.]gl1/);

  for (const query of [
    '?address=0x123',
    '?address=' + searchAddressFixture + '&name=helyx.gl1',
    '?address=' + searchAddressFixture + '&address=' + searchAddressFixture
  ]) {
    const invalid = mountUnifiedSearch({ initialUrl: query });
    await flushSearch();
    assert.match(invalid.result(), /invalid address search/);
    assert.deepEqual(invalid.calls, []);
  }
});

test('integrated name lookup and price box share annual quote and block, no redundant category read', async () => {
  const unit = 10n ** 18n, now = Date.now(), timestamp = BigInt(Math.floor(now / 1000));
  const inputs = new Map();
  for (const selector of ['[data-price-status]', '[data-short-status]', '[data-price-refresh]', '[data-price="3"]', '[data-price="4"]', '[data-price="5+"]']) {
    inputs.set(selector, {textContent:'', addEventListener() {}});
  }
  const root = { querySelector: selector => inputs.get(selector), setAttribute() {}, removeAttribute() {} };
  const calls = [];
  const browser = { location: new URL('http://localhost:8000/?name=a-1.gl1'),
    history: { replaceState() {}, pushState() {} }, addEventListener() {} };
  const snapshot = { blockNumber: genesisRegistry.deployment.blockNumber + 1n, timestamp,
    async shortNamesReleaseAt() { return 0n; },
    async rentPrice(label, years) {
      calls.push([label,years]);return label.length===3?750n*unit:label.length===4?150n*unit:15n*unit;
    },
    async idOf(){ return 1n; }, async available(){ return true; },
    async ownerOf(){ return null; }, async resolve(){ return '0x'+'0'.repeat(40); },
    async expiries(){ return 0n; }
  };
  let snapshots=0;
  const { nodes } = mountGenesisUi(genesisRegistry,{
    window:browser,
    bindPriceOverview: args => bindPriceOverview({...args, now:()=>now, schedule:()=>1, cancel:()=>{}}),
    async createRegistry() { return { async snapshot() { snapshots++; return snapshot; } }; }
  },root);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(snapshots,1,'deep link uses one shared snapshot');
  assert.deepEqual(calls,[['a-1',1],['abcd',1],['abcde',1]]);
  assert.equal(inputs.get('[data-price="3"]').textContent,'750 L1');
  assert.match(inputs.get('[data-price-status]').textContent,new RegExp('Block '+snapshot.blockNumber));
  const flatten = node => [node.textContent, ...node.children.flatMap(flatten)];
  assert.match(flatten(nodes.get('search-result-area')).join(' '),/Annual price\s+750 L1/);
  assert.equal(inputs.get('[data-short-status]').textContent,'Not launched');
});
