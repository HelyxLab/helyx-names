import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createRegistry } from '../src/js/registry.js';
import { localRegistry } from '../src/js/registry.local.js';

const registrationUrl = new URL('../src/js/registration.js', import.meta.url);
const abi = JSON.parse(readFileSync(new URL('../src/js/abi/GL1Names.json', import.meta.url)));
const code = '0x6001600055';
abi.runtimeCodeSha256 = '0x' + createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex');
const hash = digit => '0x' + digit.repeat(64);
const account = '0x' + 'a'.repeat(40);
const walletStub = 'data:text/javascript,export const getWalletSession = () => globalThis.identityTestSession;';
const source = readFileSync(registrationUrl, 'utf8')
  .replace("'./wallet.js'", JSON.stringify(walletStub))
  .replace(/from '(\.\/[^']+)'/g, (_, path) => 'from ' + JSON.stringify(new URL(path, registrationUrl).href))
  .replace('import.meta.url', JSON.stringify(registrationUrl.href));
const { validateLocalTransactionContext, validateWalletTransactionContext } =
  await import('data:text/javascript,' + encodeURIComponent(source));
const addressUrl = new URL('../src/js/set-address.js', import.meta.url);
const addressSource = readFileSync(addressUrl, 'utf8')
  .replace("'./wallet.js'", JSON.stringify(walletStub))
  .replace("'./registration.js'", JSON.stringify('data:text/javascript,' + encodeURIComponent(source)))
  .replace(/from '(\.\/[^']+)'/g, (_, path) => 'from ' + JSON.stringify(new URL(path, addressUrl).href))
  .replace('import.meta.url', JSON.stringify(addressUrl.href));
const { quoteAddressChange, submitAddressChange } =
  await import('data:text/javascript,' + encodeURIComponent(addressSource));

test('registry snapshots and wallet signing preflight verify code and chain history', async t => {
  const first = { number: '0x10', hash: hash('1'), timestamp: '0x100' };
  const next = { number: '0x11', hash: hash('2'), timestamp: '0x101' };
  const reset = { ...first, hash: hash('3') };
  let rpcBlocks, walletBlocks, rpcCode, walletCode, walletChain, rpcChain, failWallet, failRpc, afterWalletCode;
  let walletChecks;
  let cachedWalletTip, walletPrompts;

  function blockAt(blocks, tag) {
    return (tag === 'latest' ? blocks.at(-1) : blocks.find(block => block.number === tag)) ?? null;
  }

  const provider = { async request({ method, params }) {
    if (method === failWallet) throw new Error('private provider details');
    switch (method) {
      case 'eth_accounts': return [account];
      case 'eth_chainId': return walletChain;
      case 'eth_getBlockByNumber':
        walletChecks++;
        return params[0] === 'latest' && cachedWalletTip ? cachedWalletTip : blockAt(walletBlocks, params[0]);
      case 'eth_getCode':
        walletChecks++;
        assert.equal(params[0], localRegistry.address.toLowerCase());
        assert.ok(blockAt(walletBlocks, params[1]));
        afterWalletCode?.();
        return walletCode;
      case 'eth_sendTransaction':
        walletPrompts++;
        throw { code: 4001 }; // Mock a decline at the confirmation stage.
      default: assert.fail('Unexpected wallet request: ' + method);
    }
  } };
  t.after(() => { delete globalThis.identityTestSession; });

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).endsWith('/abi/GL1Names.json')) return { ok: true, json: async () => abi };
    assert.equal(String(url), localRegistry.rpcUrl + '/');
    const { id, method, params } = JSON.parse(options.body);
    if (method === failRpc) throw new Error('private RPC details');
    let result;
    switch (method) {
      case 'eth_chainId': result = rpcChain; break;
      case 'eth_getBlockByNumber': result = blockAt(rpcBlocks, params[0]); break;
      case 'eth_getCode':
        assert.equal(params[0].toLowerCase(), localRegistry.address.toLowerCase());
        assert.equal(params[1].requireCanonical, true);
        assert.ok(rpcBlocks.some(block => block.hash === params[1].blockHash));
        result = rpcCode;
        break;
      case 'eth_getTransactionCount': result = '0x0'; break;
      case 'eth_call': {
        const selector = params[0].data.slice(0, 10);
        const methods = abi.methodIdentifiers;
        if (selector === methods['setAddr(string,address)']) result = '0x';
        else {
          const value = selector === methods['expiries(uint256)'] ? '200'
            : selector === methods['idOf(string)'] ? '1' : account.slice(2);
          result = '0x' + value.padStart(64, '0');
        }
        break;
      }
      default: assert.fail('Unexpected registry request: ' + method);
    }
    return { ok: true, json: async () => ({ jsonrpc: '2.0', id, result }) };
  });

  async function scenario(name, check) {
    await t.test(name, async () => {
      rpcBlocks = walletBlocks = [first];
      rpcCode = walletCode = code;
      rpcChain = walletChain = '0x7a69';
      failWallet = failRpc = afterWalletCode = null;
      walletChecks = 0;
      cachedWalletTip = null;
      walletPrompts = 0;
      globalThis.identityTestSession = { provider, account, version: 1 };
      const context = await validateLocalTransactionContext();
      assert.equal(walletChecks, 0, 'status checks do not query wallet blocks or code');
      await check(context);
    });
  }

  await scenario('matching histories and code with normal chain advancement', async context => {
    rpcBlocks = walletBlocks = [first, next];
    const verified = await validateWalletTransactionContext(context);
    assert.equal(verified.anchorBlockHash, next.hash);
    assert.equal(walletChecks, 3);
  });
  await scenario('Set address opens the wallet when latest is cached but the exact block is available', async () => {
    rpcBlocks = walletBlocks = [first, next];
    cachedWalletTip = first;
    const storage = new Map();
    const storageMock = {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key)
    };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storageMock });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
      locks: { request: async (_key, _options, callback) => callback({}) }
    } });
    const quote = await quoteAddressChange('lucas', '0x' + 'b'.repeat(40));
    await assert.rejects(submitAddressChange(quote), /Address update declined/);
    assert.equal(walletPrompts, 1);
    assert.equal(storage.size, 0);

    cachedWalletTip = reset;
    await assert.rejects(submitAddressChange(quote), /different Local Anvil block histories/);
    assert.equal(walletPrompts, 1);
    assert.equal(storage.size, 0);
  });
  await scenario('same chain ID with a different history', async context => {
    walletBlocks = [reset];
    await assert.rejects(validateWalletTransactionContext(context), /different Local Anvil block histories/);
  });
  await scenario('wallet on an unverified tip ahead of the local RPC', async context => {
    walletBlocks = [first, next];
    await assert.rejects(validateWalletTransactionContext(context), /different block heights/);
  });
  await scenario('wrong wallet or local runtime code', async context => {
    walletCode = '0x6002';
    await assert.rejects(validateWalletTransactionContext(context), /Wallet RPC returned runtime code that does not match/);
    walletCode = code;
    rpcCode = '0x6002';
    await assert.rejects(validateWalletTransactionContext(context), /Local RPC returned runtime code that does not match/);
  });
  await scenario('both nodes agree after a reset, but the signing context is from before it', async context => {
    rpcBlocks = walletBlocks = [reset];
    await assert.rejects(validateWalletTransactionContext(context), /reset or reorganized/);
  });
  await scenario('wallet lag, provider failures and registry RPC failures', async context => {
    rpcBlocks = [first, next];
    await assert.rejects(validateWalletTransactionContext(context), /does not have the Local Anvil block yet/);
    walletBlocks = [];
    await assert.rejects(validateWalletTransactionContext(context), /does not have the Local Anvil block yet/);
    walletBlocks = rpcBlocks;
    failWallet = 'eth_getCode';
    await assert.rejects(validateWalletTransactionContext(context), /Wallet could not verify Local Anvil \(eth_getCode\)/);
    failWallet = null;
    failRpc = 'eth_getBlockByNumber';
    await assert.rejects(validateWalletTransactionContext(context), /Local registration RPC unavailable/);
  });
  await scenario('account, chain and block changes during wallet code lookup', async context => {
    afterWalletCode = () => { globalThis.identityTestSession = { provider, account, version: 2 }; };
    await assert.rejects(validateWalletTransactionContext(context), /Wallet account changed/);
    afterWalletCode = () => { walletChain = '0x1d'; };
    await assert.rejects(validateWalletTransactionContext(context), /Both wallet and RPC must use local Anvil/);
    walletChain = '0x7a69';
    afterWalletCode = () => { walletBlocks = [reset]; };
    await assert.rejects(validateWalletTransactionContext(context), /different Local Anvil block histories/);
  });
  await scenario('every registry snapshot checks expected code, including after reset', async () => {
    const reader = await createRegistry({ address: localRegistry.address });
    assert.equal((await reader.snapshot()).blockNumber, 16n);
    rpcBlocks = [reset];
    rpcCode = '0x6002';
    await assert.rejects(reader.snapshot(), /Registry RPC returned runtime code that does not match/);
    rpcCode = '0x';
    await assert.rejects(reader.snapshot(), /no valid registry bytecode/);
    rpcChain = '0x1d';
    await assert.rejects(reader.snapshot(), /Unexpected registry chain ID/);
  });
});
