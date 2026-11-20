import { getWalletSession } from './wallet.js';
import { localRegistry } from './registry.local.js';
import { createRegistry } from './registry.js';
import { validateLocalTransactionContext, validateWalletTransactionContext, validateRegistrationParameters, localRegistryRpc as rpc } from './registration.js';
import { assertNoOtherPendingTransactions, assertPendingRecordUnchanged, pendingOperationKey, withTransactionLock } from './transaction-coordination.js';

const addressPattern = /^0x[0-9a-f]{40}$/i;
const hashPattern = /^0x[0-9a-f]{64}$/i;
const quantity = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const zero = '0x' + '0'.repeat(40);
const word = value => BigInt(value).toString(16).padStart(64, '0');
const key = context => pendingOperationKey('address', context);

export class PendingAddressChangeError extends Error {}

export function validateResolvedAddress(value, current) {
  if (typeof value !== 'string' || !addressPattern.test(value)) throw new Error('Enter a 20-byte hexadecimal EVM address (0x followed by 40 hex digits).');
  const address = value.toLowerCase();
  if (address === zero) throw new Error('The zero address is not allowed.');
  if (address === current.toLowerCase()) throw new Error('The new address must differ from the current resolved address.');
  return address;
}

async function metadata() {
  const response = await fetch(new URL('./abi/GL1Names.json', import.meta.url), { signal: AbortSignal.timeout(10000), credentials: 'omit' });
  if (!response.ok) throw new Error('Address update ABI unavailable.');
  const abi = await response.json();
  if (!/^0x[0-9a-f]{8}$/.test(abi.methodIdentifiers?.['setAddr(string,address)'])
    || !hashPattern.test(abi.eventIdentifiers?.['AddrChanged(uint256,address)'])) throw new Error('Invalid address update ABI.');
  return abi;
}

function input(record, abi) {
  const hex = Array.from(new TextEncoder().encode(record.label), byte => byte.toString(16).padStart(2, '0')).join('');
  return abi.methodIdentifiers['setAddr(string,address)'] + word(64) + record.address.slice(2).padStart(64, '0')
    + word(record.label.length) + hex.padEnd(Math.ceil(record.label.length / 32) * 64, '0');
}

function read(context) {
  let raw;
  try { raw = localStorage.getItem(key(context)); } catch { throw new Error('Browser storage is unavailable.'); }
  if (raw === null) return null;
  let record;
  try { if (raw.length > 4096) throw new Error(); record = JSON.parse(raw); } catch { throw new Error('Invalid saved address update.'); }
  if (!record || record.account !== context.account || record.contract !== context.contract || record.chainId !== '0x7a69'
    || typeof record.label !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(record.label)
    || typeof record.address !== 'string' || !addressPattern.test(record.address) || record.address === zero
    || typeof record.nonce !== 'string' || !quantity.test(record.nonce)
    || typeof record.anchorBlockNumber !== 'string' || !quantity.test(record.anchorBlockNumber)
    || !hashPattern.test(record.anchorBlockHash) || (record.hash !== null && !hashPattern.test(record.hash))) {
    throw new Error('Saved address update does not match the local wallet and contract.');
  }
  return record;
}

function save(record) {
  try { localStorage.setItem(key(record), JSON.stringify(record)); } catch { throw new Error('Cannot persist address update. Check pending status before retrying.'); }
}

function sameSession(session) {
  if (session !== getWalletSession()) throw new Error('Wallet changed. Return to the original local account and check pending status.');
}

async function reader(context) {
  return createRegistry({ address: context.contract, rpcUrl: localRegistry.rpcUrl, expectedChainId: 31337n });
}

export async function quoteAddressChange(label, destination) {
  label = validateRegistrationParameters({ label, numYears: 1 }).label;
  const session = getWalletSession();
  const context = await validateLocalTransactionContext();
  const snapshot = await (await reader(context)).snapshot();
  const id = await snapshot.idOf(label);
  const [owner, expiry, resolved] = await Promise.all([snapshot.ownerOf(id), snapshot.expiries(id), snapshot.resolve(label)]);
  sameSession(session);
  if (owner !== context.account) throw new Error('Only the current name owner can use Set address.');
  if (snapshot.timestamp > expiry) throw new Error('The name has expired, including its grace period for address changes.');
  return Object.freeze({ label, address: validateResolvedAddress(destination, resolved), current: resolved,
    account: context.account, contract: context.contract });
}

export async function submitAddressChange(accepted) {
  const session = getWalletSession();
  const context = await validateLocalTransactionContext();
  return withTransactionLock(context, async () => {
    sameSession(session);
    if (read(context)) throw new PendingAddressChangeError('An address update is already pending. Check its status before retrying.');
    await assertNoOtherPendingTransactions(context, session, 'address');
    sameSession(session);
    const quote = await quoteAddressChange(accepted.label, accepted.address);
    if (Object.keys(quote).some(field => quote[field] !== accepted[field])) throw new Error('Address update details changed. Review the change again.');
    const abi = await metadata();
    const nonce = await rpc('eth_getTransactionCount', [context.account, 'pending']);
    if (typeof nonce !== 'string' || !quantity.test(nonce)) throw new Error('Invalid local nonce.');
    const record = { ...context, label: quote.label, address: quote.address, nonce, hash: null };
    const tx = { from: context.account, to: context.contract, chainId: '0x7a69', nonce, value: '0x0', data: input(record, abi) };
    // Simulation is required on the local Anvil RPC, which supports eth_call.
    await rpc('eth_call', [tx, 'latest']);
    await validateWalletTransactionContext(context);
    sameSession(session);
    save(record);
    let hash;
    try { hash = await session.provider.request({ method: 'eth_sendTransaction', params: [tx] }); } catch (error) {
      if ([error?.code, error?.data?.originalError?.code].some(code => Number(code) === 4001)) {
        assertPendingRecordUnchanged(read, record);
        localStorage.removeItem(key(context));
        throw new Error('Address update declined.');
      }
      throw new PendingAddressChangeError('Address update submission outcome unknown. Check pending status before retrying.');
    }
    if (typeof hash !== 'string' || !hashPattern.test(hash)) {
      throw new PendingAddressChangeError('Invalid transaction hash. Check pending status before retrying.');
    }
    try {
      assertPendingRecordUnchanged(read, record);
      save({ ...record, hash: hash.toLowerCase() });
      sameSession(session);
      return await reconcileAddressUnderLock(context, session);
    } catch (error) {
      throw new PendingAddressChangeError(error.message);
    }
  });
}

export async function recoverAddressChange() {
  const session = getWalletSession();
  const context = await validateLocalTransactionContext();
  if (!read(context)) return { state: 'none' };
  return withTransactionLock(context, () => reconcileAddressUnderLock(context, session));
}

export async function reconcileAddressUnderLock(context, session, settle = true) {
  sameSession(session);
  const record = read(context);
  if (!record) return { state: 'none' };
  const anchor = await rpc('eth_getBlockByNumber', [record.anchorBlockNumber, false]);
  if (anchor?.hash?.toLowerCase() !== record.anchorBlockHash) throw new Error('Local chain reset or reorganized. Address update requires review.');
  const abi = await metadata();
  const registry = await reader(context);
  const id = await registry.idOf(record.label);
  const topic = abi.eventIdentifiers['AddrChanged(uint256,address)'];
  let hash = record.hash;
  if (!hash) {
    const logs = await rpc('eth_getLogs', [{ address: record.contract, fromBlock: record.anchorBlockNumber,
      toBlock: 'latest', topics: [topic, '0x' + word(id)] }]);
    if (!Array.isArray(logs)) throw new Error('Invalid address event response.');
    const matches = logs.filter(log => log.data?.toLowerCase() === '0x' + record.address.slice(2).padStart(64, '0'));
    if (matches.length > 1) throw new Error('Multiple address updates require review.');
    hash = matches[0]?.transactionHash;
  }
  const summary = { label: record.label, hash };
  if (!hash) { sameSession(session); return { ...summary, state: 'unknown' }; }
  const tx = await rpc('eth_getTransactionByHash', [hash]);
  if (tx && (tx.hash?.toLowerCase() !== hash.toLowerCase() || tx.from?.toLowerCase() !== record.account
    || tx.to?.toLowerCase() !== record.contract || tx.input?.toLowerCase() !== input(record, abi)
    || BigInt(tx.value) !== 0n || BigInt(tx.nonce) !== BigInt(record.nonce) || BigInt(tx.chainId) !== 31337n)) {
    throw new Error('Address update transaction does not match the saved change.');
  }
  const receipt = await rpc('eth_getTransactionReceipt', [hash]);
  if (!receipt) { sameSession(session); return { ...summary, state: tx ? 'pending' : 'unknown' }; }
  const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
  if (!tx || receipt.transactionHash?.toLowerCase() !== hash.toLowerCase() || receipt.from?.toLowerCase() !== record.account
    || receipt.to?.toLowerCase() !== record.contract || !block || block.hash?.toLowerCase() !== receipt.blockHash?.toLowerCase()
    || tx.blockHash?.toLowerCase() !== receipt.blockHash?.toLowerCase()) throw new Error('Invalid canonical address update receipt.');
  if (receipt.status !== '0x0' && receipt.status !== '0x1') throw new Error('Invalid address receipt status.');
  if (receipt.status === '0x1' && (!Array.isArray(receipt.logs) || receipt.logs.filter(log =>
    log.address?.toLowerCase() === record.contract && log.removed !== true && log.topics?.length === 2
    && log.topics[0]?.toLowerCase() === topic && log.topics[1]?.toLowerCase() === '0x' + word(id)
    && log.data?.toLowerCase() === '0x' + record.address.slice(2).padStart(64, '0')).length !== 1)) {
    throw new Error('Matching AddrChanged event missing.');
  }
  const snapshot = await registry.snapshot();
  const [owner, resolved, expiry] = await Promise.all([snapshot.ownerOf(id), snapshot.resolve(record.label), snapshot.expiries(id)]);
  await validateLocalTransactionContext();
  sameSession(session);
  assertPendingRecordUnchanged(read, record);
  if (settle) localStorage.removeItem(key(context));
  return { ...summary, state: receipt.status === '0x1' ? 'success' : 'reverted', owner, resolved, expiry: expiry.toString() };
}
