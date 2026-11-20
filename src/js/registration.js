// Local commitment preparation/submission. Secrets go only to the loopback RPC.
import { getWalletSession } from './wallet.js';
import { localRegistry } from './registry.local.js';
import { createRegistry, verifyRegistryRuntime } from './registry.js';
import { assertNoOtherPendingTransactions, assertPendingRecordUnchanged, pendingOperationKey, withTransactionLock } from './transaction-coordination.js';

const CHAIN_ID = '0x7a69';
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const ZERO_ADDRESS = '0x' + '0'.repeat(40);
const FIELDS = ['schema', 'account', 'chainId', 'contract', 'label', 'numYears', 'secret',
  'anchorBlockNumber', 'anchorBlockHash', 'commitTxHash', 'revealTxHash'];
const COMMIT_FIELDS = ['commitment', 'commitState', 'commitNonce', 'reveal'];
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

async function rpc(method, params, includeRevertData = false) {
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
    || !Object.hasOwn(payload, 'result')) {
    const error = new Error('Invalid local registration RPC response.');
    if (includeRevertData && payload?.jsonrpc === '2.0' && payload.id === id) {
      error.data = payload.error?.data;
    }
    throw error;
  }
  return payload.result;
}

function isLocalChain(value) {
  return typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value) && BigInt(value) === 31337n;
}

export function validateRegistrationContext() {
  return validateContext();
}

async function validateContext(abi, expectedContext) {
  localEndpoint();
  const session = getWalletSession();
  if (!session.provider || typeof session.provider.request !== 'function'
    || !ADDRESS.test(session.account) || session.account.toLowerCase() === ZERO_ADDRESS) {
    throw new Error('Connect a disposable local EVM wallet account.');
  }
  async function walletRead(method, params = []) {
    let timer;
    let timedOut = false;
    try {
      // Only wallet reads can time out. Signing must keep its lock until the wallet responds.
      return await Promise.race([
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error());
          }, 10000);
        }),
        session.provider.request({ method, params })
      ]);
    } catch {
      if (timedOut) throw new Error('Wallet verification timed out (' + method + '). Check the wallet RPC and retry.');
      throw new Error('Wallet could not verify Local Anvil (' + method + '). Check the wallet RPC and retry.');
    } finally {
      clearTimeout(timer);
    }
  }
  async function checkWalletAndChain() {
    const [accounts, walletChain, rpcChain] = await Promise.all([
      walletRead('eth_accounts'),
      walletRead('eth_chainId'),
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
  if (typeof block?.hash !== 'string' || !HASH.test(block.hash)
    || typeof block.number !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(block.number)) {
    throw new Error('Local registration block unavailable.');
  }
  const contract = localRegistry.address.toLowerCase();
  const blockNumber = block.number.toLowerCase();
  const blockHash = block.hash.toLowerCase();
  if (expectedContext && (expectedContext.account !== session.account.toLowerCase()
    || expectedContext.contract !== contract || expectedContext.chainId !== CHAIN_ID)) {
    throw new Error('Local transaction context changed. Review the action again.');
  }
  const code = await rpc('eth_getCode', [contract, { blockHash, requireCanonical: true }]);
  if (abi) {
    await verifyRegistryRuntime(code, abi.runtimeCodeSha256, 'Local RPC');
  } else if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(code) || /^0x(?:00)+$/i.test(code)) {
    throw new Error('Local registry bytecode is missing.');
  }
  if (expectedContext) {
    // Pin both queries to the same height. Recheck hashes after the wallet's
    // numeric block-tag code read, which is supported by wallets without EIP-1898.
    const validateBlockNumber = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
    async function checkWalletBlock(tag) {
      const walletBlock = await walletRead('eth_getBlockByNumber', [tag, false]);
      if (!walletBlock) throw new Error('Wallet does not have the Local Anvil block yet. Check its RPC and retry.');
      if (typeof walletBlock.number !== 'string' || !validateBlockNumber.test(walletBlock.number)) {
        throw new Error('Wallet returned an invalid Local Anvil block number.');
      }
      if (tag === 'latest' && BigInt(walletBlock.number) < BigInt(blockNumber)) {
        // A wallet can cache "latest" while still serving the current block by height.
        const localBlock = await rpc('eth_getBlockByNumber', [walletBlock.number, false]);
        if (typeof walletBlock.hash !== 'string' || !HASH.test(walletBlock.hash)
          || typeof localBlock?.hash !== 'string' || localBlock.hash.toLowerCase() !== walletBlock.hash.toLowerCase()) {
          throw new Error('Wallet and registry RPC have different Local Anvil block histories.');
        }
        return checkWalletBlock(blockNumber);
      }
      if (walletBlock.number.toLowerCase() !== blockNumber) {
        throw new Error('Wallet and registry RPC are at different block heights. Check the wallet RPC and retry.');
      }
      if (typeof walletBlock.hash !== 'string' || walletBlock.hash.toLowerCase() !== blockHash) {
        throw new Error('Wallet and registry RPC have different Local Anvil block histories.');
      }
    }
    await checkWalletBlock('latest');
    await verifyRegistryRuntime(await walletRead('eth_getCode', [contract, blockNumber]), abi.runtimeCodeSha256, 'Wallet RPC');
    const checkpoint = { anchorBlockNumber: blockNumber, anchorBlockHash: blockHash };
    const anchors = expectedContext.anchorBlockNumber === blockNumber && expectedContext.anchorBlockHash === blockHash
      ? [checkpoint] : [checkpoint, expectedContext];
    await Promise.all([checkWalletBlock(blockNumber), ...anchors.map(verifyAnchor)]);
  }
  await checkWalletAndChain();
  return Object.freeze({
    account: session.account.toLowerCase(), chainId: CHAIN_ID, contract,
    anchorBlockNumber: blockNumber, anchorBlockHash: blockHash
  });
}

function storageKey(context) {
  return pendingOperationKey('registration', context);
}

function validateRecord(record, context) {
  const legacy = record && Object.keys(record).length === FIELDS.length;
  if (legacy) record = { ...record, commitment: null, commitState: 'prepared', commitNonce: null };
  if (record && !Object.hasOwn(record, 'reveal')) record = { ...record, reveal: null };
  if (!record || typeof record !== 'object' || Array.isArray(record)
    || Object.keys(record).length !== FIELDS.length + COMMIT_FIELDS.length
    || ![...FIELDS, ...COMMIT_FIELDS].every(key => Object.hasOwn(record, key))
    || record.schema !== 1 || record.account !== context.account || record.chainId !== CHAIN_ID
    || record.contract !== context.contract || typeof record.secret !== 'string' || !HASH.test(record.secret)
    || typeof record.anchorBlockHash !== 'string' || !HASH.test(record.anchorBlockHash)
    || typeof record.anchorBlockNumber !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(record.anchorBlockNumber)
    || (record.commitTxHash !== null && (typeof record.commitTxHash !== 'string' || !HASH.test(record.commitTxHash)))
    || (record.revealTxHash !== null && (typeof record.revealTxHash !== 'string' || !HASH.test(record.revealTxHash)))
    || (record.revealTxHash !== null && record.reveal === null)
    || (record.reveal !== null && (
      !['requesting', 'submitted', 'uncertain', 'rejected'].includes(record.reveal.state)
      || typeof record.reveal.nonce !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(record.reveal.nonce)
      || typeof record.reveal.price !== 'string' || !/^[1-9][0-9]{0,77}$/.test(record.reveal.price)
      || BigInt(record.reveal.price) >= 1n << 256n))
    || (record.commitment !== null && (typeof record.commitment !== 'string' || !HASH.test(record.commitment)))
    || !['prepared', 'requesting', 'submitted', 'rejected', 'uncertain'].includes(record.commitState)
    || (['prepared', 'rejected'].includes(record.commitState) && record.commitTxHash !== null)
    || (record.commitNonce !== null && !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(record.commitNonce))
    || (record.commitState !== 'prepared' && (record.commitment === null || record.commitNonce === null))
    || (record.commitState === 'submitted' && record.commitTxHash === null)) {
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
  if (typeof block?.hash !== 'string' || block.hash.toLowerCase() !== record.anchorBlockHash.toLowerCase()) {
    throw new Error('Local chain was reset or reorganized, or the block is unavailable. Review the action before retrying.');
  }
  return block;
}

export function preparePendingRegistration(parameters) {
  return withRegistrationLock(context => prepareRegistration(context, parameters));
}

function prepareRegistration(context, parameters) {
  const params = validateRegistrationParameters(parameters);
  if (storedRecord(context)) throw new Error('Recover or explicitly discard the existing pending registration first.');
  const record = Object.freeze({
    schema: 1, ...context, ...params, secret: generateRegistrationSecret(),
    commitTxHash: null, revealTxHash: null,
    commitment: null, commitState: 'prepared', commitNonce: null, reveal: null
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

async function withRegistrationLock(action) {
  const session = getWalletSession();
  const context = await validateRegistrationContext();
  return withTransactionLock(context, async () => {
    assertSession(session);
    return action(context, session);
  });
}

const discardableStates = ['prepared', 'rejected', 'expired', 'cancelled', 'reverted'];

export function discardPendingRegistration() {
  return withRegistrationLock(async (context, session) => {
    const record = storedRecord(context);
    if (!record) return;
    if (record.reveal && (record.reveal.state !== 'rejected' || record.revealTxHash)) {
      throw new Error('A registration may still be submitted. Check its status before discarding.');
    }
    const progress = await checkCommitment(record, session);
    if (!discardableStates.includes(progress.state)) {
      throw new Error('This attempt is still live or unresolved. Check its status before discarding.');
    }
    assertSession(session);
    const checked = record.commitTxHash === null && progress.hash
      ? { ...record, commitTxHash: progress.hash, commitState: 'submitted' } : record;
    assertPendingRecordUnchanged(storedRecord, checked);
    try { localStorage.removeItem(storageKey(context)); } catch {
      throw new Error('Browser storage unavailable. Pending registration could not be discarded.');
    }
  });
}

function save(record) {
  validateRecord(record, record);
  try { localStorage.setItem(storageKey(record), JSON.stringify(record)); } catch {
    throw new Error('Cannot save commitment progress. Keep this browser storage and check pending status before retrying.');
  }
}

async function metadata() {
  const response = await fetch(new URL('./abi/GL1Names.json', import.meta.url), {
    credentials: 'omit', signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error('Registration ABI unavailable.');
  const data = await response.json();
  for (const method of ['makeCommitment(address,string,uint256,bytes32)', 'commit(bytes32)', 'cancelCommitment(bytes32)']) {
    if (!/^0x[0-9a-f]{8}$/.test(data.methodIdentifiers?.[method])) throw new Error('Invalid registration ABI.');
  }
  if (!HASH.test(data.eventIdentifiers?.['NameCommitted(address,bytes32,uint256)'])
    || !HASH.test(data.eventIdentifiers?.['CommitmentCancelled(address,bytes32)'])
    || !/^0x[0-9a-f]{8}$/.test(data.errorIdentifiers?.['InvalidCommitment()'])) {
    throw new Error('Invalid commitment status ABI.');
  }
  if (!HASH.test(data.runtimeCodeSha256)) throw new Error('Missing local registry code fingerprint.');
  return data;
}

async function verifyRuntimeCode(record, abi) {
  await verifyRegistryRuntime(await rpc('eth_getCode', [record.contract, 'latest']), abi.runtimeCodeSha256, 'Local RPC');
}

export async function validateLocalTransactionContext() {
  return validateContext(await metadata());
}

// Only signing needs the wallet's block and bytecode queries.
export async function validateWalletTransactionContext(expectedContext) {
  if (!expectedContext) throw new Error('Missing local transaction context. Review the action again.');
  return validateContext(await metadata(), expectedContext);
}

export { rpc as localRegistryRpc };

function word(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

async function calculateCommitment(record, abi) {
  // Exact ABI encoding of (address,string,uint256,bytes32); only a validated loopback RPC receives this.
  const label = Array.from(new TextEncoder().encode(record.label), byte => byte.toString(16).padStart(2, '0')).join('');
  const input = abi.methodIdentifiers['makeCommitment(address,string,uint256,bytes32)']
    + record.account.slice(2).padStart(64, '0') + word(128) + word(record.numYears) + record.secret.slice(2)
    + word(record.label.length) + label.padEnd(Math.ceil(record.label.length / 32) * 64, '0');
  const commitment = await rpc('eth_call', [{ to: record.contract, data: input }, 'latest']);
  if (typeof commitment !== 'string' || !HASH.test(commitment)) throw new Error('Invalid commitment response.');
  return commitment.toLowerCase();
}

function assertSession(session) {
  if (getWalletSession() !== session) throw new Error('Wallet changed. Return to the original local account and check pending status.');
}

export async function submitCommitment(parameters) {
  return withRegistrationLock(async (context, session) => {
    const abi = await metadata();
    await verifyRuntimeCode(context, abi);
    await assertNoOtherPendingTransactions(context, session, 'registration');
    assertSession(session);
    const record = prepareRegistration(context, parameters);
    const commitment = await calculateCommitment(record, abi);
    const nonce = await rpc('eth_getTransactionCount', [record.account, 'pending']);
    if (typeof nonce !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(nonce)) throw new Error('Invalid local account nonce.');
    await validateWalletTransactionContext(record);
    const requesting = { ...record, commitment, commitNonce: nonce, commitState: 'requesting' };
    assertSession(session);
    assertPendingRecordUnchanged(storedRecord, record);
    save(requesting);
    let hash;
    try {
      // The commitment request is chain-bound and carries no payment.
      hash = await session.provider.request({
        method: 'eth_sendTransaction',
        params: [{ from: record.account, to: record.contract, chainId: CHAIN_ID,
          nonce, value: '0x0', data: abi.methodIdentifiers['commit(bytes32)'] + commitment.slice(2) }]
      });
    } catch (error) {
      const rejected = [error?.code, error?.data?.originalError?.code].some(code => Number(code) === 4001);
      assertPendingRecordUnchanged(storedRecord, requesting);
      save({ ...requesting, commitState: rejected ? 'rejected' : 'uncertain' });
      assertSession(session);
      return { state: rejected ? 'rejected' : 'unknown', label: record.label, numYears: record.numYears };
    }
    assertPendingRecordUnchanged(storedRecord, requesting);
    if (typeof hash !== 'string' || !HASH.test(hash)) {
      save({ ...requesting, commitState: 'uncertain' });
      assertSession(session);
      return { state: 'unknown', label: record.label, numYears: record.numYears };
    }
    const submitted = { ...requesting, commitTxHash: hash.toLowerCase(), commitState: 'submitted' };
    save(submitted);
    assertSession(session);
    return checkCommitment(submitted, session);
  });
}

export function checkPendingCommitment() {
  return withRegistrationLock(reconcileRegistrationUnderLock);
}

export function reconcileRegistrationUnderLock(context, session, settle = true) {
  return checkCommitment(storedRecord(context), session, settle);
}

async function checkCommitment(record, session, settle = true) {
  if (!record) return Object.freeze({ state: 'none' });
  await verifyAnchor(record);
  assertSession(session);
  if (record.reveal && (record.reveal.state !== 'rejected' || record.revealTxHash)) {
    const abi = await metadata();
    await verifyRuntimeCode(record, abi);
    return reconcileReveal(record, abi, session, settle);
  }
  if (record.commitState === 'prepared' || record.commitState === 'rejected') {
    return Object.freeze({ state: record.commitState, label: record.label, numYears: record.numYears });
  }
  const abi = await metadata();
  await verifyRuntimeCode(record, abi);
  const commitment = await calculateCommitment(record, abi);
  if (commitment !== record.commitment) throw new Error('Stored commitment does not match the pending registration.');
  const topic = abi.eventIdentifiers['NameCommitted(address,bytes32,uint256)'];
  const accountTopic = '0x' + record.account.slice(2).padStart(64, '0');
  if (!record.commitTxHash) {
    // A reload can occur after broadcast but before the wallet returns its hash.
    const logs = await rpc('eth_getLogs', [{
      address: record.contract, fromBlock: record.anchorBlockNumber, toBlock: 'latest',
      topics: [topic, accountTopic, commitment]
    }]);
    if (!Array.isArray(logs)) throw new Error('Invalid commitment log response.');
    if (logs.length > 1) throw new Error('Multiple matching commitments require manual review.');
    if (logs.length === 0) {
      assertSession(session);
      return Object.freeze({ state: 'unknown', label: record.label, numYears: record.numYears });
    }
    if (!HASH.test(logs[0].transactionHash)) throw new Error('Invalid commitment transaction hash.');
    assertSession(session);
    const recovered = { ...record, commitTxHash: logs[0].transactionHash.toLowerCase(), commitState: 'submitted' };
    if (settle) {
      assertPendingRecordUnchanged(storedRecord, record);
      save(recovered);
    }
    record = recovered;
  }
  const hash = record.commitTxHash;
  const tx = await rpc('eth_getTransactionByHash', [hash]);
  const input = abi.methodIdentifiers['commit(bytes32)'] + commitment.slice(2);
  if (tx && (tx.hash?.toLowerCase() !== hash || tx.from?.toLowerCase() !== record.account
    || tx.to?.toLowerCase() !== record.contract || tx.input?.toLowerCase() !== input
    || BigInt(tx.value) !== 0n || BigInt(tx.nonce) !== BigInt(record.commitNonce)
    || !isLocalChain(tx.chainId))) throw new Error('Commitment transaction does not match the saved attempt.');
  const receipt = await rpc('eth_getTransactionReceipt', [hash]);
  if (!receipt) {
    assertSession(session);
    return Object.freeze({ state: tx ? 'pending' : 'unknown', label: record.label, numYears: record.numYears, hash });
  }
  if (!tx || receipt.transactionHash?.toLowerCase() !== hash || receipt.from?.toLowerCase() !== record.account
    || receipt.to?.toLowerCase() !== record.contract) throw new Error('Invalid commitment receipt.');
  const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
  if (!HASH.test(receipt.blockHash) || !block || block.hash?.toLowerCase() !== receipt.blockHash?.toLowerCase()
    || tx.blockHash?.toLowerCase() !== receipt.blockHash?.toLowerCase()) throw new Error('Commitment receipt is not canonical.');
  assertSession(session);
  if (receipt.status === '0x0') return Object.freeze({ state: 'reverted', label: record.label, numYears: record.numYears, hash });
  if (receipt.status !== '0x1' || !Array.isArray(receipt.logs)) throw new Error('Invalid commitment receipt status.');
  const matches = receipt.logs.filter(log => log.address?.toLowerCase() === record.contract
    && log.removed !== true && log.topics?.length === 3 && log.topics[0]?.toLowerCase() === topic
    && log.topics[1]?.toLowerCase() === accountTopic && log.topics[2]?.toLowerCase() === commitment);
  if (matches.length !== 1 || !/^0x[0-9a-f]{64}$/i.test(matches[0].data)) throw new Error('Matching commitment event missing.');
  if (BigInt(matches[0].data) !== BigInt(block.timestamp) + 86400n) throw new Error('Invalid commitment event deadline.');
  const latest = await rpc('eth_getBlockByNumber', ['latest', false]);
  const { state, expires } = await checkLiveCommitment(record, abi, latest, receipt.blockNumber, accountTopic);
  const current = await validateRegistrationContext();
  assertSession(session);
  if (current.account !== record.account || current.contract !== record.contract) throw new Error('Registration context changed.');
  return Object.freeze({ state,
    label: record.label, numYears: record.numYears, hash,
    revealRejected: record.reveal?.state === 'rejected',
    ...(expires === null ? {} : { expires: expires.toString(), revealAfter: (expires - 86400n + 60n).toString() }),
    blockTimestamp: BigInt(latest.timestamp).toString(),
    blockNumber: latest.number });
}

async function checkLiveCommitment(record, abi, block, fromBlock, accountTopic) {
  const committed = abi.eventIdentifiers['NameCommitted(address,bytes32,uint256)'];
  const cancelled = abi.eventIdentifiers['CommitmentCancelled(address,bytes32)'];
  if (!HASH.test(block?.hash) || ![block.number, block.timestamp].every(value => /^0x[0-9a-f]+$/i.test(value))
    || BigInt(block.number) < BigInt(fromBlock)) throw new Error('Commitment status block unavailable.');

  // The mapping is private. Simulate cancellation against the canonical state
  // to check whether the entry still exists. This call carries no secret and makes no changes.
  const blockRef = { blockHash: block.hash, requireCanonical: true };
  await verifyRegistryRuntime(await rpc('eth_getCode', [record.contract, blockRef]), abi.runtimeCodeSha256, 'Local RPC');
  let exists;
  try {
    const data = abi.methodIdentifiers['cancelCommitment(bytes32)'] + record.commitment.slice(2);
    exists = await rpc('eth_call', [{ from: record.account, to: record.contract, data }, blockRef], true) === '0x';
    if (!exists) throw new Error('Invalid commitment status response.');
  } catch (error) {
    const revert = typeof error.data === 'string' ? error.data : error.data?.data;
    if (typeof revert !== 'string' || revert.toLowerCase() !== abi.errorIdentifiers['InvalidCommitment()']) throw error;
    exists = false;
  }
  // A cancellation or recommit can occur in the same block as the receipt.
  const logs = await rpc('eth_getLogs', [{ address: record.contract, fromBlock, toBlock: block.number,
    topics: [[committed, cancelled], accountTopic, record.commitment] }]);
  if (!Array.isArray(logs) || logs.length === 0) throw new Error('Commitment history unavailable.');
  let last;
  for (const log of logs) {
    if (log.removed || log.address?.toLowerCase() !== record.contract || log.topics?.length !== 3
      || ![committed, cancelled].includes(log.topics[0]) || log.topics[1] !== accountTopic || log.topics[2] !== record.commitment
      || !HASH.test(log.blockHash)
      || ![log.blockNumber, log.logIndex].every(value => /^0x[0-9a-f]+$/i.test(value))
      || BigInt(log.blockNumber) < BigInt(fromBlock) || BigInt(log.blockNumber) > BigInt(block.number)) {
      throw new Error('Invalid commitment history.');
    }
    if (!last || BigInt(log.blockNumber) > BigInt(last.blockNumber)
      || (BigInt(log.blockNumber) === BigInt(last.blockNumber) && BigInt(log.logIndex) > BigInt(last.logIndex))) last = log;
  }
  const lastBlock = await verifyAnchor({ anchorBlockNumber: last.blockNumber, anchorBlockHash: last.blockHash });
  if (last.blockNumber !== block.number || last.blockHash !== block.hash) {
    await verifyAnchor({ anchorBlockNumber: block.number, anchorBlockHash: block.hash });
  }
  const wasCancelled = last.topics[0] === cancelled;
  if (wasCancelled && !exists && last.data === '0x') return { state: 'cancelled', expires: null };
  if (wasCancelled || !/^0x[0-9a-f]{64}$/i.test(last.data)) throw new Error('Commitment state and history disagree.');
  const expires = BigInt(last.data);
  if (expires !== BigInt(lastBlock.timestamp) + 86400n) throw new Error('Invalid current commitment deadline.');
  const now = BigInt(block.timestamp);
  return { state: !exists ? 'inactive' : now > expires ? 'expired' : now < expires - 86400n + 60n ? 'waiting' : 'committed', expires };
}

function registrationInput(record, abi) {
  const label = Array.from(new TextEncoder().encode(record.label), byte => byte.toString(16).padStart(2, '0')).join('');
  return abi.methodIdentifiers['register(string,uint256,bytes32)'] + word(96) + word(record.numYears)
    + record.secret.slice(2) + word(record.label.length) + label.padEnd(Math.ceil(record.label.length / 32) * 64, '0');
}

export function quoteRegistration() {
  return withRegistrationLock((context, session) => quoteCommitment(storedRecord(context), session));
}

async function quoteCommitment(record, session) {
  const progress = await checkCommitment(record, session);
  if (progress.state !== 'committed') throw new Error('A mature, unexpired commitment with no unresolved reveal is required.');
  return readRegistrationQuote(record, progress, session);
}

async function readRegistrationQuote(record, progress, session, reader) {
  reader ??= await createRegistry({ address: record.contract, rpcUrl: localEndpoint(), expectedChainId: 31337n });
  const snapshot = await reader.snapshot();
  const [available, price] = await Promise.all([
    snapshot.available(record.label), snapshot.rentPrice(record.label, record.numYears)
  ]);
  assertSession(session);
  if (!available) throw new Error('This name is no longer available.');
  if (snapshot.timestamp < BigInt(progress.revealAfter) || snapshot.timestamp > BigInt(progress.expires)) {
    throw new Error('The blockchain reveal window is not open.');
  }
  return Object.freeze({ label: record.label, numYears: record.numYears, price: price.toString(),
    account: record.account, contract: record.contract, commitment: record.commitment });
}

export class RegistrationQuoteChangedError extends Error {
  constructor(quote) {
    super('Registration details or price changed. Review a fresh quote.');
    this.quote = quote;
  }
}

function requireRegistrationQuote(accepted, current) {
  if (!accepted || Object.keys(current).some(key => accepted[key] !== current[key])) {
    throw new RegistrationQuoteChangedError(current);
  }
}

export async function completeRegistration(acceptedQuote) {
  return withRegistrationLock(async (context, session) => {
    const abi = await metadata();
    await verifyRuntimeCode(context, abi);
    await assertNoOtherPendingTransactions(context, session, 'registration');
    assertSession(session);
    let record = storedRecord(context);
    const progress = await checkCommitment(record, session);
    if (progress.state !== 'committed') throw new Error('A mature, unexpired commitment with no unresolved reveal is required.');
    if (!record.commitTxHash) record = { ...record, commitTxHash: progress.hash, commitState: 'submitted' };
    const reader = await createRegistry({ address: record.contract, rpcUrl: localEndpoint(), expectedChainId: 31337n });
    const quote = await readRegistrationQuote(record, progress, session, reader);
    requireRegistrationQuote(acceptedQuote, quote);
    const nonce = await rpc('eth_getTransactionCount', [record.account, 'pending']);
    if (typeof nonce !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(nonce)) throw new Error('Invalid local nonce.');
    const transaction = { from: record.account, to: record.contract, chainId: CHAIN_ID, nonce,
      value: '0x' + BigInt(quote.price).toString(16), data: registrationInput(record, abi) };
    const balance = await rpc('eth_getBalance', [record.account, 'pending']);
    if (BigInt(balance) < BigInt(quote.price)) throw new Error('Insufficient local balance for the registration price and gas.');
    // Simulate against the current commitment and price before opening the wallet.
    try {
      await rpc('eth_estimateGas', [transaction]);
    } catch (error) {
      requireRegistrationQuote(quote, await readRegistrationQuote(record, progress, session, reader));
      throw error;
    }
    requireRegistrationQuote(quote, await readRegistrationQuote(record, progress, session, reader));
    await validateWalletTransactionContext(record);
    assertSession(session);
    assertPendingRecordUnchanged(storedRecord, record);
    let pending = { ...record, revealTxHash: null, reveal: { state: 'requesting', nonce, price: quote.price } };
    save(pending);
    let hash;
    try {
      hash = await session.provider.request({ method: 'eth_sendTransaction', params: [transaction] });
    } catch (error) {
      const codes = [error?.code, error?.data?.originalError?.code].map(Number);
      assertPendingRecordUnchanged(storedRecord, pending);
      // Insufficient-funds errors can be ambiguous across providers. Preserve them for reconciliation.
      pending.reveal.state = codes.includes(4001) ? 'rejected' : 'uncertain';
      save(pending);
      assertSession(session);
      return { state: codes.includes(4001) ? 'revealRejected' : 'revealUnknown', label: record.label, numYears: record.numYears };
    }
    assertPendingRecordUnchanged(storedRecord, pending);
    if (typeof hash !== 'string' || !HASH.test(hash)) {
      pending.reveal.state = 'uncertain'; save(pending);
      assertSession(session);
      return { state: 'revealUnknown', label: record.label, numYears: record.numYears };
    }
    pending = { ...pending, revealTxHash: hash.toLowerCase(), reveal: { ...pending.reveal, state: 'submitted' } };
    save(pending);
    assertSession(session);
    return reconcileReveal(pending, abi, session);
  });
}

async function reconcileReveal(record, abi, session, settle = true) {
  const reader = await createRegistry({ address: record.contract, rpcUrl: localEndpoint(), expectedChainId: 31337n });
  const id = await reader.idOf(record.label);
  const topic = abi.eventIdentifiers['NameRegistered(uint256,string,address,uint256)'];
  const ownerTopic = '0x' + record.account.slice(2).padStart(64, '0');
  let hash = record.revealTxHash;
  if (!hash) {
    const logs = await rpc('eth_getLogs', [{ address: record.contract, fromBlock: record.anchorBlockNumber,
      toBlock: 'latest', topics: [topic, '0x' + word(id), ownerTopic] }]);
    if (!Array.isArray(logs) || logs.length > 1) throw new Error('Registration history requires manual review.');
    hash = logs[0]?.transactionHash;
    if (hash && !HASH.test(hash)) throw new Error('Invalid registration transaction hash.');
  }
  const summary = { label: record.label, numYears: record.numYears, hash };
  if (!hash) { assertSession(session); return { ...summary, state: 'revealUnknown' }; }
  const tx = await rpc('eth_getTransactionByHash', [hash]);
  if (tx && (tx.from?.toLowerCase() !== record.account || tx.to?.toLowerCase() !== record.contract
    || tx.hash?.toLowerCase() !== hash.toLowerCase() || !isLocalChain(tx.chainId)
    || tx.input?.toLowerCase() !== registrationInput(record, abi)
    || BigInt(tx.nonce) !== BigInt(record.reveal.nonce) || BigInt(tx.value) !== BigInt(record.reveal.price))) {
    throw new Error('Registration transaction does not match the saved attempt.');
  }
  const receipt = await rpc('eth_getTransactionReceipt', [hash]);
  if (!receipt) { assertSession(session); return { ...summary, state: tx ? 'revealPending' : 'revealUnknown' }; }
  const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
  if (!tx || receipt.transactionHash?.toLowerCase() !== hash.toLowerCase()
    || receipt.from?.toLowerCase() !== record.account || receipt.to?.toLowerCase() !== record.contract
    || !block || block.hash?.toLowerCase() !== receipt.blockHash?.toLowerCase()
    || tx.blockHash?.toLowerCase() !== receipt.blockHash?.toLowerCase()) throw new Error('Invalid registration receipt.');
  assertSession(session);
  if (receipt.status === '0x0') {
    if (settle) {
      assertPendingRecordUnchanged(storedRecord, record);
      save({ ...record, reveal: null, revealTxHash: null });
    }
    return { ...summary, state: 'revealReverted' };
  }
  if (receipt.status !== '0x1' || !Array.isArray(receipt.logs)) throw new Error('Invalid registration receipt status.');
  const labelHex = Array.from(new TextEncoder().encode(record.label), byte => byte.toString(16).padStart(2, '0')).join('');
  const expectedData = '0x' + word(64) + word(BigInt(block.timestamp) + BigInt(record.numYears) * 365n * 86400n)
    + word(record.label.length) + labelHex.padEnd(Math.ceil(record.label.length / 32) * 64, '0');
  const events = receipt.logs.filter(log => log.address?.toLowerCase() === record.contract && log.removed !== true
    && log.topics?.length === 3 && log.topics[0]?.toLowerCase() === topic
    && log.topics[1]?.toLowerCase() === '0x' + word(id) && log.topics[2]?.toLowerCase() === ownerTopic
    && log.data?.toLowerCase() === expectedData);
  if (events.length !== 1) throw new Error('Matching registration event missing.');
  const snapshot = await reader.snapshot();
  const [owner, resolved, expiry] = await Promise.all([snapshot.ownerOf(id), snapshot.resolve(record.label), snapshot.expiries(id)]);
  await validateRegistrationContext();
  assertSession(session);
  if (settle) {
    // Delete only after verified receipt/event and refreshed state.
    assertPendingRecordUnchanged(storedRecord, record);
    try { localStorage.removeItem(storageKey(record)); } catch { throw new Error('Registration confirmed; secret cleanup failed. Check status again.'); }
  }
  return { ...summary, state: 'registered', owner, resolved, expiry: expiry.toString() };
}
