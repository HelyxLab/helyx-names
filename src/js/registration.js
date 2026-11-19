// Local registration preparation only. This module never sends transactions or secrets.
import { getWalletSession } from './wallet.js';
import { localRegistry } from './registry.local.js';

const CHAIN_ID = '0x7a69';
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const ZERO_ADDRESS = '0x' + '0'.repeat(40);
const FIELDS = ['schema', 'account', 'chainId', 'contract', 'label', 'numYears', 'secret',
  'anchorBlockNumber', 'anchorBlockHash', 'commitTxHash', 'revealTxHash'];
let requestId = 0;

export function generateRegistrationSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return '0x' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function validateRegistrationParameters({ label, numYears }) {
  if (typeof label !== 'string') throw new Error('A valid .gl1 label is required.');
  const bare = label.endsWith('.gl1') ? label.slice(0, -4) : label;
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bare)) throw new Error('Invalid .gl1 label.');
  if (!Number.isInteger(numYears) || numYears < 1 || numYears > 10) {
    throw new Error('Registration duration must be an integer from 1 to 10 years.');
  }
  return Object.freeze({ label: bare, numYears });
}

function localEndpoint() {
  const url = new URL(localRegistry.rpcUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port !== '8545'
    || url.pathname !== '/' || url.search || url.hash || url.username || url.password
    || localRegistry.chainId !== 31337n) throw new Error('Registration requires local Anvil on chain 31337.');
  if (!ADDRESS.test(localRegistry.address) || localRegistry.address.toLowerCase() === ZERO_ADDRESS) {
    throw new Error('Configure a nonzero local registry address.');
  }
  return url.href;
}

async function rpc(method, params) {
  const endpoint = localEndpoint();
  const id = ++requestId;
  let payload;
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error();
    payload = await response.json();
  } catch {
    throw new Error('Local registration RPC unavailable.');
  }
  if (payload?.jsonrpc !== '2.0' || payload.id !== id || payload.error
    || !Object.hasOwn(payload, 'result')) throw new Error('Invalid local registration RPC response.');
  return payload.result;
}

function isLocalChain(value) {
  return typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value) && BigInt(value) === 31337n;
}

export async function validateRegistrationContext() {
  localEndpoint();
  const session = getWalletSession();
  if (!session.provider || typeof session.provider.request !== 'function'
    || !ADDRESS.test(session.account) || session.account.toLowerCase() === ZERO_ADDRESS) {
    throw new Error('Connect a disposable local EVM wallet account.');
  }
  async function checkWalletAndChain() {
    const [accounts, walletChain, rpcChain] = await Promise.all([
      session.provider.request({ method: 'eth_accounts' }),
      session.provider.request({ method: 'eth_chainId' }),
      rpc('eth_chainId', [])
    ]);
    const current = getWalletSession();
    if (current.provider !== session.provider || current.version !== session.version
      || current.account !== session.account || !Array.isArray(accounts)
      || typeof accounts[0] !== 'string' || accounts[0].toLowerCase() !== session.account.toLowerCase()) {
      throw new Error('Wallet account changed. Reconnect before continuing.');
    }
    if (!isLocalChain(walletChain) || !isLocalChain(rpcChain)) {
      throw new Error('Both wallet and RPC must use local Anvil chain 31337.');
    }
  }
  await checkWalletAndChain();
  const block = await rpc('eth_getBlockByNumber', ['latest', false]);
  if (!block || !HASH.test(block.hash) || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(block.number)) {
    throw new Error('Local registration block unavailable.');
  }
  const contract = localRegistry.address.toLowerCase();
  const code = await rpc('eth_getCode', [contract, { blockHash: block.hash, requireCanonical: true }]);
  if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(code) || /^0x(?:00)+$/i.test(code)) {
    throw new Error('Local registry bytecode is missing.');
  }
  await checkWalletAndChain();
  return Object.freeze({
    account: session.account.toLowerCase(), chainId: CHAIN_ID, contract,
    anchorBlockNumber: block.number.toLowerCase(), anchorBlockHash: block.hash.toLowerCase()
  });
}

function storageKey(context) {
  return 'helyx.local.registration.v1:' + context.chainId + ':' + context.contract + ':' + context.account;
}

function validateRecord(record, context) {
  if (!record || typeof record !== 'object' || Array.isArray(record)
    || Object.keys(record).length !== FIELDS.length || !FIELDS.every(key => Object.hasOwn(record, key))
    || record.schema !== 1 || record.account !== context.account || record.chainId !== CHAIN_ID
    || record.contract !== context.contract || typeof record.secret !== 'string' || !HASH.test(record.secret)
    || typeof record.anchorBlockHash !== 'string' || !HASH.test(record.anchorBlockHash)
    || typeof record.anchorBlockNumber !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(record.anchorBlockNumber)
    || (record.commitTxHash !== null && (typeof record.commitTxHash !== 'string' || !HASH.test(record.commitTxHash)))
    || (record.revealTxHash !== null && (typeof record.revealTxHash !== 'string' || !HASH.test(record.revealTxHash)))
    || (record.revealTxHash !== null && record.commitTxHash === null)) {
    throw new Error('Pending registration data is invalid or belongs to another account or deployment.');
  }
  const params = validateRegistrationParameters(record);
  if (params.label !== record.label) throw new Error('Stored registration label must be canonical.');
  return Object.freeze({ ...record });
}

function storedRecord(context) {
  let raw;
  try { raw = localStorage.getItem(storageKey(context)); } catch {
    throw new Error('Browser storage unavailable. Pending registration cannot be recovered.');
  }
  if (raw === null) return null;
  if (raw.length > 8192) throw new Error('Pending registration data is invalid.');
  let record;
  try { record = JSON.parse(raw); } catch { throw new Error('Pending registration data is invalid.'); }
  return validateRecord(record, context);
}

async function verifyAnchor(record) {
  const block = await rpc('eth_getBlockByNumber', [record.anchorBlockNumber, false]);
  if (!block || block.hash?.toLowerCase() !== record.anchorBlockHash.toLowerCase()) {
    throw new Error('Local chain was reset or reorganized. Pending registration requires review.');
  }
}

export async function preparePendingRegistration(parameters) {
  const params = validateRegistrationParameters(parameters);
  const context = await validateRegistrationContext();
  if (storedRecord(context)) throw new Error('Recover or explicitly discard the existing pending registration first.');
  const record = Object.freeze({
    schema: 1, ...context, ...params, secret: generateRegistrationSecret(),
    commitTxHash: null, revealTxHash: null
  });
  try { localStorage.setItem(storageKey(context), JSON.stringify(record)); } catch {
    throw new Error('Browser storage unavailable. Registration preparation was not saved.');
  }
  return record;
}

// Recovery validates local context and history, not commitment/receipt status.
// Hashes and secrets from storage remain untrusted until reconciled on-chain.
export async function recoverPendingRegistration() {
  const context = await validateRegistrationContext();
  const session = getWalletSession();
  const record = storedRecord(context);
  if (record) await verifyAnchor(record);
  if (getWalletSession() !== session) throw new Error('Wallet changed during registration recovery.');
  return record;
}

// Explicit discard loses the secret. A future transaction flow must confirm this with the user.
export async function discardPendingRegistration() {
  const context = await validateRegistrationContext();
  try { localStorage.removeItem(storageKey(context)); } catch {
    throw new Error('Browser storage unavailable. Pending registration could not be discarded.');
  }
}
