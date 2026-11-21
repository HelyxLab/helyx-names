import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { checkGenesisConnection, genesisRegistry } from '../src/js/registry.production.js';

const src = new URL('../src/js/', import.meta.url);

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
  globalThis.fetch = async (url, { signal }) => {
    assert.equal(signal, controller.signal);
    controller.abort(new DOMException('Timed out', 'TimeoutError'));
    signal.throwIfAborted();
  };
  await assert.rejects(checkGenesisConnection({ signal: controller.signal }), /timed out/);
});

test('Genesis UI checks connectivity without entering local registry or wallet flows', async () => {
  assert.equal(genesisRegistry.deployment, null);
  const forbidden = () => assert.fail('Production UI entered a local registry or wallet flow');
  class Element {
    handlers = {};
    children = [];
    addEventListener(name, fn) { this.handlers[name] = fn; }
    setAttribute() {}
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
  }
  const nodes = new Map();
  const getElementById = id => {
    if (id === 'mobile-toggle') return null;
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  };
  const submit = new Element();
  getElementById('search-form').querySelector = () => submit;
  let checkCount = 0;
  runInNewContext(readFileSync(new URL('app.js', src), 'utf8').replace(/^import .*;$/gm, ''), {
    document: {
      getElementById,
      addEventListener: (_, ready) => ready(),
      createElement: () => new Element(),
      querySelector: () => null,
      querySelectorAll: () => []
    },
    walletNetworkMode: 'production', genesisRegistry, createRegistry: forbidden, readMyNames: forbidden,
    getWalletSession: forbidden, onWalletSessionChange: forbidden,
    get localRegistry() { return forbidden(); },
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
