// Commitments are hashed locally. Only the selected wallet receives the Reveal submission calldata.
import { getWalletSession } from './wallet.js';
import { genesisRegistry } from './registry.production.js';
import { assertLocalWritesEnabled, assertGenesisTransactionSession, localRegistry, walletNetworkMode } from './registry.local.js';
import { calculateCommitment } from './commitment.js';
import { createRegistry, isShortNameReserved, normalizeName, verifyRegistryRuntime, registryAbiUrl } from './registry.js';
import { assertNoOtherPendingTransactions, assertPendingRecordUnchanged, pendingOperationKey, saveBeforeSigning, withTransactionLock } from './transaction-coordination.js';
import { assertGenesisRecoveryDeployment, createGenesisRecoveryReader, createRecoveryBudget, hasLocalFinality, hasLocalFinalizedTimestamp, normalizeCandidateHash, recoverOperation, recoverTransaction, recheckRecovery, replacementProgress, verifyRecoveryAnchor, verifyTransactionCandidate, RecoveryBudgetError, TransactionIntentMismatchError } from './transaction-recovery.js';

const CHAIN_ID = '0x7a69';
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HASH = /^0x[0-9a-f]{64}$/i;
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const HISTORY_BATCH = 2048n;
const DISCOVERY_CANDIDATES = 6;
// Veto stale provider views without using browser time to establish expiry.
const GENESIS_CHECKPOINT_MAX_AGE_SECONDS = 300n;
const GENESIS_SIGNING_PREFLIGHT_LIMIT = 15000;
const WALLET_READ_LIMIT = 10000;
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
  const bare = normalizeName(label);
  if (!bare) throw new Error('Invalid .gl1 label.');
  if (!Number.isInteger(numYears) || numYears < 1 || numYears > 10) {
    throw new Error('Registration duration must be an integer from 1 to 10 years.');
  }
  return Object.freeze({ label: bare, numYears });
}

function localEndpoint() {
  assertLocalWritesEnabled();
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

function walletReader(session, networkName, budget) {
  return async (method, params = []) => {
    const timeout = Math.min(WALLET_READ_LIMIT, budget?.requireReads(0) ?? WALLET_READ_LIMIT);
    const deadline = budget && performance.now() + timeout;
    let timer;
    let timedOut = false;
    try {
      // Only wallet reads can time out. Signing must keep its lock until the wallet responds.
      const result = await Promise.race([
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error());
          }, Math.ceil(timeout));
        }),
        session.provider.request({ method, params })
      ]);
      budget?.requireReads(0);
      if (budget && performance.now() >= deadline) {
        timedOut = true;
        throw new Error();
      }
      return result;
    } catch (error) {
      if (budget && error instanceof RecoveryBudgetError) throw error;
      if (timedOut) throw new Error('Wallet verification timed out (' + method + '). Check the wallet RPC and retry.');
      if (walletErrorCodes(error).includes(4100)) {
        throw Object.assign(new Error('Wallet authorization check failed (4100) during ' + method + '. No transaction was requested.'), { code: 4100 });
      }
      throw new Error('Wallet could not verify ' + networkName + ' (' + method + '). Check the wallet RPC and retry.');
    } finally {
      clearTimeout(timer);
    }
  };
}

async function validateContext(abi, expectedContext) {
  localEndpoint();
  const session = getWalletSession();
  if (!session.provider || typeof session.provider.request !== 'function'
    || !ADDRESS.test(session.account) || session.account.toLowerCase() === ZERO_ADDRESS) {
    throw new Error('Connect a disposable local EVM wallet account.');
  }
  const walletRead = walletReader(session, 'Local Anvil');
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

function validAnchor(anchor) {
  return anchor && typeof anchor.anchorBlockNumber === 'string' && QUANTITY.test(anchor.anchorBlockNumber)
    && typeof anchor.anchorBlockHash === 'string' && HASH.test(anchor.anchorBlockHash);
}

function validHistory(history) {
  return validAnchor(history) && HASH.test(history.commitTxHash)
    && history.last && QUANTITY.test(history.last.blockNumber) && HASH.test(history.last.blockHash)
    && QUANTITY.test(history.last.logIndex)
    && (history.last.kind === 'committed' ? HASH.test(history.last.data)
      : history.last.kind === 'cancelled' && history.last.data === '0x')
    && BigInt(history.last.blockNumber) <= BigInt(history.anchorBlockNumber);
}

function validDiscovery(checkpoint, record) {
  return validAnchor(checkpoint)
    && BigInt(checkpoint.anchorBlockNumber) >= BigInt(record.anchorBlockNumber)
    && (!Object.hasOwn(checkpoint, 'logIndex') || (typeof checkpoint.logIndex === 'string' && QUANTITY.test(checkpoint.logIndex)))
    && (!Object.hasOwn(checkpoint, 'transactionHash') || (record.chainId === '0x1d'
      && typeof checkpoint.transactionHash === 'string' && HASH.test(checkpoint.transactionHash)));
}

function validCommitFailure(failure) {
  return failure === 'missingHash' || failure === 'invalidHash'
    || (Array.isArray(failure) && failure.length <= 3 && failure.every(Number.isSafeInteger));
}

export function walletErrorCodes(error) {
  return [error?.code, error?.data?.originalError?.code, error?.data?.code]
    .map(code => typeof code === 'string' && /^-?\d+$/.test(code) ? Number(code) : code);
}

function commitFailureDetail(failure, rejected) {
  if (failure === 'missingHash') return 'The wallet returned no transaction hash.';
  if (failure === 'invalidHash') return 'The wallet returned an invalid transaction hash.';
  if (!failure) return '';
  const messages = {
    '-32002': 'The wallet already has a request pending. Open it to check the request.',
    '-32602': 'The wallet reported invalid transaction parameters.',
    4100: 'The wallet reported that Commit signing was unauthorized. The submission remains unresolved.',
    4200: 'The wallet does not support this request.',
    '-32601': 'The wallet does not support this request.'
  };
  const codes = failure.length ? 'Wallet error code' + (failure.length > 1 ? 's: ' : ': ') + failure.join(', ') + '. ' : '';
  if (rejected) return codes.trim();
  const message = failure.map(code => messages[code]).find(Boolean)
    ?? (failure.some(code => code === -32603 || (code >= -32099 && code <= -32000))
      ? 'The wallet reported an internal RPC error.' : 'The wallet returned an unrecognized error.');
  return codes + message;
}

function validateRecord(record, context) {
  const genesis = context.chainId === '0x1d';
  const legacy = !genesis && record && Object.keys(record).length === FIELDS.length;
  if (legacy) record = { ...record, commitment: null, commitState: 'prepared', commitNonce: null };
  if (record && !Object.hasOwn(record, 'reveal')) record = { ...record, reveal: null };
  if (!record || typeof record !== 'object' || Array.isArray(record)
    || Object.keys(record).length !== FIELDS.length + COMMIT_FIELDS.length + Number(genesis)
      + Number(Object.hasOwn(record, 'commitNonceVerified')) + Number(Object.hasOwn(record, 'commitHistory'))
      + Number(Object.hasOwn(record, 'commitFailure'))
      + Number(Object.hasOwn(record, 'commitDiscovery')) + Number(Object.hasOwn(record, 'commitSubmittedNonce'))
      + Number(Object.hasOwn(record, 'replacementCursor'))
    || ![...FIELDS, ...COMMIT_FIELDS].every(key => Object.hasOwn(record, key))
    || record.schema !== 1 || record.account !== context.account || record.chainId !== (genesis ? '0x1d' : CHAIN_ID)
    || (genesis && (!HASH.test(record.deploymentTxHash) || record.deploymentTxHash !== context.deploymentTxHash))
    || record.contract !== context.contract || typeof record.secret !== 'string' || !HASH.test(record.secret)
    || typeof record.anchorBlockHash !== 'string' || !HASH.test(record.anchorBlockHash)
    || typeof record.anchorBlockNumber !== 'string' || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(record.anchorBlockNumber)
    || (record.commitTxHash !== null && (typeof record.commitTxHash !== 'string' || !HASH.test(record.commitTxHash)))
    || (record.revealTxHash !== null && (typeof record.revealTxHash !== 'string' || !HASH.test(record.revealTxHash)))
    || (Object.hasOwn(record, 'commitSubmittedNonce') && (record.commitTxHash === null
      || typeof record.commitSubmittedNonce !== 'string' || !QUANTITY.test(record.commitSubmittedNonce)))
    || (Object.hasOwn(record, 'commitNonceVerified') && (record.commitNonceVerified !== true || record.commitTxHash === null))
    || (Object.hasOwn(record, 'commitHistory') && (!validHistory(record.commitHistory)
      || record.commitHistory.commitTxHash !== (record.commitTxHash ?? (genesis ? record.commitDiscovery?.transactionHash : null))))
    || (Object.hasOwn(record, 'commitDiscovery') && (record.commitTxHash !== null || !validDiscovery(record.commitDiscovery, record)))
    || (Object.hasOwn(record, 'commitFailure') && (!validCommitFailure(record.commitFailure)
      || !['uncertain', 'rejected'].includes(record.commitState)))
    || (record.revealTxHash !== null && record.reveal === null)
    || (record.reveal !== null && (
      (Object.hasOwn(record.reveal, 'submittedNonce') && (record.revealTxHash === null
        || typeof record.reveal.submittedNonce !== 'string' || !QUANTITY.test(record.reveal.submittedNonce)))
      || (Object.hasOwn(record.reveal, 'nonceVerified') && (record.reveal.nonceVerified !== true || record.revealTxHash === null))
      || (Object.hasOwn(record.reveal, 'anchor') && (!validAnchor(record.reveal.anchor)
        || BigInt(record.reveal.anchor.anchorBlockNumber) < BigInt(record.anchorBlockNumber)))
      || !['requesting', 'submitted', 'uncertain', 'rejected'].includes(record.reveal.state)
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
  const initialSession = getWalletSession();
  const genesis = walletNetworkMode !== 'local' || initialSession.chainId === '0x1d';
  const context = genesis ? await validateOperationRecoveryContext(initialSession) : await validateRegistrationContext();
  const session = genesis ? initialSession : getWalletSession();
  const record = storedRecord(context);
  if (record && genesis) await verifyRecoveryAnchor(createGenesisRecoveryReader(createRecoveryBudget(rpc, record.chainId)).pair().request, record);
  else if (record) await verifyAnchor(record);
  if (getWalletSession() !== session) throw new Error('Wallet changed during registration recovery.');
  return record;
}

async function withRegistrationLock(action, recovery = false) {
  const session = getWalletSession();
  const context = recovery && (walletNetworkMode !== 'local' || session.chainId === '0x1d')
    ? await validateOperationRecoveryContext(session)
    : walletNetworkMode === 'local' ? await validateRegistrationContext() : await validateGenesisTransactionContext();
  return withTransactionLock(context, async () => {
    assertSession(session);
    return action(context, session);
  });
}

const discardableStates = ['prepared', 'rejected', 'expired', 'cancelled', 'reverted', 'transactionCancelled'];

export function discardPendingRegistration() {
  return withRegistrationLock(async (context, session) => {
    const record = storedRecord(context);
    if (!record) return;
    if (record.reveal && (record.reveal.state !== 'rejected' || record.revealTxHash)) {
      throw new Error('A registration may still be submitted. Check its status before discarding.');
    }
    if (record.chainId === '0x1d' && !record.commitTxHash && ['requesting', 'uncertain'].includes(record.commitState)) {
      throw new Error('The original Commit submission is unresolved. Keep the pending registration.');
    }
    const progress = await checkCommitment(record, session, { settle: false });
    if (context.chainId === '0x1d' && ['expired', 'cancelled'].includes(progress.state)) {
      requireFreshGenesisCheckpoint(progress.blockTimestamp);
    }
    if (!discardableStates.includes(progress.state)) {
      throw new Error('This attempt is still live or unresolved. Check its status before discarding.');
    }
    assertSession(session);
    assertPendingRecordUnchanged(storedRecord, record);
    try { localStorage.removeItem(storageKey(context)); } catch {
      throw new Error('Browser storage unavailable. Pending registration could not be discarded.');
    }
  }, true);
}

function save(record) {
  validateRecord(record, record);
  try { localStorage.setItem(storageKey(record), JSON.stringify(record)); } catch {
    throw new Error('Cannot save commitment progress. Keep this browser storage and check pending status before retrying.');
  }
}

async function metadata(context) {
  const response = await fetch(registryAbiUrl(recoveryAbiVersion(context)), {
    credentials: 'omit', signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error('Registration ABI unavailable.');
  const data = await response.json();
  verifyRecoveryAbi(context, data);
  for (const method of ['commit(bytes32)', 'cancelCommitment(bytes32)']) {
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

async function verifyRuntimeCode(record, abi, request = rpc) {
  await verifyRegistryRuntime(await request('eth_getCode', [record.contract, 'latest']), abi.runtimeCodeSha256, 'Local RPC');
}

export async function validateLocalTransactionContext() {
  assertLocalWritesEnabled();
  return validateContext(await metadata());
}

export function validateTransactionContext() {
  return walletNetworkMode === 'local' ? validateLocalTransactionContext() : validateGenesisTransactionContext();
}

// Only signing needs the wallet's block and bytecode queries.
export async function validateWalletTransactionContext(expectedContext, savedAnchor) {
  if (walletNetworkMode !== 'local') {
    const session = getWalletSession();
    const budget = createRecoveryBudget(rpc, '0x1d', { timeoutMs: GENESIS_SIGNING_PREFLIGHT_LIMIT });
    const context = await budget.read(0, () => validateGenesisTransactionContext(expectedContext, true, savedAnchor, budget));
    // Call again at the signing boundary. This function belongs to this
    // preflight only and must stay out of pending records.
    return Object.freeze({ ...context, assertSigningDeadline() {
      budget.requireReads(0);
      assertSession(session);
      assertGenesisTransactionSession(session);
    } });
  }
  assertLocalWritesEnabled();
  if (!expectedContext) throw new Error('Missing local transaction context. Review the action again.');
  return validateContext(await metadata(), expectedContext);
}

export function recoveryAbiVersion(context) {
  return context?.chainId === '0x1d' ? '5.1' : localRegistry.abiVersion;
}

export function verifyRecoveryAbi(context, abi) {
  if (context?.chainId === '0x1d'
    && abi.runtimeCodeSha256 !== assertGenesisRecoveryDeployment(context).runtimeCodeSha256) {
    throw new Error('Genesis recovery ABI does not match the configured registry.');
  }
}

export async function validateOperationRecoveryContext(session) {
  if (walletNetworkMode === 'local' && session.chainId !== '0x1d') return validateLocalTransactionContext();
  assertGenesisTransactionSession(session, { recovery: true });
  assertSession(session);
  return genesisContext(session);
}

function genesisContext(session) {
  const context = { chainId: session.chainId, account: session.account?.toLowerCase(),
    contract: genesisRegistry.deployment?.address?.toLowerCase(), deploymentTxHash: genesisRegistry.deployment?.deploymentTxHash };
  assertGenesisRecoveryDeployment(context);
  return context;
}

async function validateGenesisTransactionContext(expected, signing = false, savedAnchor, budget) {
  const session = getWalletSession();
  assertGenesisTransactionSession(session);
  const context = genesisContext(session);
  if (signing && (!validAnchor(expected) || Object.keys(context).some(key => context[key] !== expected[key]))) {
    throw new Error('Genesis transaction context changed. Review the action again.');
  }
  const deployment = genesisRegistry.deployment;
  if (typeof deployment.blockNumber !== 'bigint' || !HASH.test(deployment.blockHash)) {
    throw new Error('Missing verified Genesis deployment block.');
  }
  const walletRead = walletReader(session, 'Genesis L1', budget);
  async function checkWallet() {
    const [accounts, chain] = await Promise.all([walletRead('eth_accounts'), walletRead('eth_chainId')]);
    assertSession(session);
    assertGenesisTransactionSession(session);
    if (chain !== context.chainId || !Array.isArray(accounts) || typeof accounts[0] !== 'string'
      || accounts[0].toLowerCase() !== context.account) {
      throw new Error('Wallet account or network changed. Review the action again.');
    }
  }
  await checkWallet();
  const pair = createGenesisRecoveryReader(budget ?? createRecoveryBudget(rpc)).pair();
  const { request } = pair;
  const creation = { anchorBlockNumber: '0x' + deployment.blockNumber.toString(16), anchorBlockHash: deployment.blockHash };
  if (await request('eth_chainId', []) !== context.chainId) throw new Error('Unexpected Genesis RPC chain ID.');
  await verifyRecoveryAnchor(request, creation);
  const { block, child } = signing
    ? await genesisCheckpointAt(request, expected.anchorBlockNumber, expected.anchorBlockHash)
    : await genesisCommitmentCheckpoint(pair, creation.anchorBlockNumber, context);
  if (BigInt(block.number) < deployment.blockNumber) throw new Error('Genesis checkpoint precedes deployment.');
  const pin = { blockHash: block.hash, requireCanonical: true };
  await verifyRegistryRuntime(await request('eth_getCode', [context.contract, pin]), deployment.runtimeCodeSha256, 'Genesis RPCs');
  if (signing) {
    const [walletBlock, code] = await Promise.all([walletRead('eth_getBlockByNumber', [block.number, false]),
      walletRead('eth_getCode', [context.contract, block.number])]);
    await verifyRegistryRuntime(code, deployment.runtimeCodeSha256, 'Wallet RPC');
    if (walletBlock?.number !== block.number || walletBlock.hash?.toLowerCase() !== block.hash) {
      throw new Error('Wallet RPC and Genesis settlement providers disagree on the signing block.');
    }
    const recheckedWalletBlock = await walletRead('eth_getBlockByNumber', [block.number, false]);
    if (recheckedWalletBlock?.number !== block.number || recheckedWalletBlock.hash?.toLowerCase() !== block.hash) {
      throw new Error('Wallet signing block changed. Review the action again.');
    }
    if (savedAnchor) await verifyRecoveryAnchor(request, savedAnchor);
  }
  await recheckGenesisCommitmentCheckpoint(request, block, child);
  await checkWallet();
  requireFreshGenesisCheckpoint(block.timestamp);
  return Object.freeze({ ...context, anchorBlockNumber: block.number, anchorBlockHash: block.hash });
}

export async function readTransactionSnapshot(context) {
  if (context.chainId !== '0x1d') {
    const reader = await createRegistry({ address: context.contract, rpcUrl: localEndpoint(),
      expectedChainId: 31337n, abiVersion: localRegistry.abiVersion });
    return reader.snapshot();
  }
  const request = createGenesisRecoveryReader(createRecoveryBudget(rpc)).pair().request;
  const block = await verifyRecoveryAnchor(request, context);
  requireFreshGenesisCheckpoint(block.timestamp);
  return genesisOperationSnapshot(context, block, request);
}

export async function transactionPreflightRpc(context, method, params, includeRevertData = false) {
  if (context.chainId !== '0x1d') return rpc(method, params, includeRevertData);
  const pin = { blockHash: context.anchorBlockHash, requireCanonical: true };
  const request = createGenesisRecoveryReader(createRecoveryBudget(rpc)).pair().request;
  if (method === 'eth_getTransactionCount') return request(method, [context.account, 'pending']);
  if (method === 'eth_getBalance') return request(method, [context.account, pin]);
  if (method === 'eth_call') {
    const { from, to, data, value } = params[0];
    const result = await request(method, [{ from, to, data, value }, pin], includeRevertData);
    if (result !== '0x') throw new Error('Invalid Genesis transaction simulation response.');
    return result;
  }
  throw new Error('Unsupported Genesis transaction preflight.');
}

export async function genesisOperationSnapshot(record, block, request) {
  const blockRef = { blockHash: block.hash, requireCanonical: true };
  const code = await request('eth_getCode', [record.contract, blockRef]);
  // These identity values were already corroborated in this recovery attempt.
  const provider = { request({ method, params }) {
    if (method === 'eth_chainId') return record.chainId;
    if (method === 'eth_getBlockByNumber' && ['latest', block.number].includes(params[0])) return block;
    if (method === 'eth_getCode' && params[1]?.blockHash === block.hash) return code;
    if (method === 'eth_call' && params[1]?.blockHash === block.hash && params[1]?.requireCanonical === true) {
      return request(method, params, true);
    }
    throw new Error('Unexpected Genesis registry snapshot request.');
  } };
  const registry = await createRegistry({ address: record.contract, provider, expectedChainId: 29n, abiVersion: '5.1' });
  return registry.snapshot({ blockNumber: BigInt(block.number), blockHash: block.hash });
}

export { rpc as localRegistryRpc };

function word(value) {
  return BigInt(value).toString(16).padStart(64, '0');
}

function verifyStoredCommitment(record) {
  if (calculateCommitment(record) !== record.commitment) {
    throw new Error('Stored commitment does not match the pending registration.');
  }
}

function assertSession(session) {
  if (getWalletSession() !== session) throw new Error('Wallet changed. Return to the original account and check pending status.');
}

export async function submitCommitment(parameters, onStage) {
  function reportStage(stage) {
    try { onStage?.(stage); } catch { /* UI feedback does not control submission. */ }
  }
  return withRegistrationLock(async (context, session) => {
    const genesis = context.chainId === '0x1d';
    const abi = await metadata(context);
    if (!genesis) await verifyRuntimeCode(context, abi);
    await assertNoOtherPendingTransactions(context, session, 'registration');
    const params = validateRegistrationParameters(parameters);
    let commitContext = context;
    if (params.label.length < 3) {
      const snapshot = await readTransactionSnapshot(context);
      if (await isShortNameReserved(snapshot, params.label)) throw new Error('This short name is reserved until the on-chain release.');
      // Wallet preflight rechecks the exact history that authorized opening.
      commitContext = { ...context, anchorBlockNumber: '0x' + snapshot.blockNumber.toString(16), anchorBlockHash: snapshot.blockHash };
    }
    assertSession(session);
    const record = prepareRegistration(commitContext, params);
    const commitment = calculateCommitment(record);
    const nonce = await transactionPreflightRpc(record, 'eth_getTransactionCount', [record.account, 'pending']);
    if (typeof nonce !== 'string' || !QUANTITY.test(nonce)) throw new Error('Invalid account nonce.');
    const { assertSigningDeadline } = await validateWalletTransactionContext(record);
    const requesting = { ...record, commitment, commitNonce: nonce, commitState: 'requesting' };
    assertSession(session);
    const key = storageKey(record);
    const previous = assertSigningDeadline ? localStorage.getItem(key) : null;
    assertPendingRecordUnchanged(storedRecord, record);
    saveBeforeSigning(key, requesting, save, assertSigningDeadline, {
      previous,
      afterSave() {
        reportStage('wallet');
        if (!assertSigningDeadline) assertSession(session);
      }
    });
    let hash;
    try {
      // The commitment request is chain-bound and carries no payment.
      hash = await session.provider.request({
        method: 'eth_sendTransaction',
        params: [{ from: record.account, to: record.contract, chainId: record.chainId,
          nonce, value: '0x0', data: abi.methodIdentifiers['commit(bytes32)'] + commitment.slice(2) }]
      });
    } catch (error) {
      const codes = walletErrorCodes(error);
      const rejected = codes.slice(0, 2).includes(4001);
      const commitFailure = [...new Set(codes.filter(Number.isSafeInteger))];
      assertSession(session);
      assertPendingRecordUnchanged(storedRecord, requesting);
      save({ ...requesting, commitState: rejected ? 'rejected' : 'uncertain', commitFailure });
      return { state: rejected ? 'rejected' : 'unknown', label: record.label, numYears: record.numYears,
        detail: commitFailureDetail(commitFailure, rejected), signingUnauthorized: !rejected && commitFailure.includes(4100) };
    }
    assertPendingRecordUnchanged(storedRecord, requesting);
    if (typeof hash !== 'string' || !HASH.test(hash)) {
      assertSession(session);
      const commitFailure = hash == null || hash === '' ? 'missingHash' : 'invalidHash';
      save({ ...requesting, commitState: 'uncertain', commitFailure });
      return { state: 'unknown', label: record.label, numYears: record.numYears, detail: commitFailureDetail(commitFailure) };
    }
    const submitted = { ...requesting, commitTxHash: hash.toLowerCase(), commitState: 'submitted' };
    // Record the wallet response for the original operation before consulting the active UI session.
    save(submitted);
    assertSession(session);
    reportStage('blockchain');
    return checkCommitment(submitted, session);
  });
}

export function checkPendingCommitment() {
  return withRegistrationLock(reconcileRegistrationUnderLock, true);
}

export async function verifyCommitmentTransaction(hash) {
  const candidateHash = normalizeCandidateHash(hash);
  return withRegistrationLock((context, session) => {
    const record = storedRecord(context);
    if (!record || record.reveal || record.commitHistory || !['requesting', 'uncertain', 'submitted'].includes(record.commitState)) {
      throw new Error('Manual hash verification requires a pending Commit with no reveal attempt.');
    }
    return checkCommitment(record, session, { candidateHash });
  }, true);
}

export async function verifyRevealTransaction(hash) {
  const candidateHash = normalizeCandidateHash(hash);
  return withRegistrationLock(async (context, session) => {
    const record = storedRecord(context);
    if (!record?.reveal || record.reveal.state === 'rejected') throw new Error('No pending Reveal for this wallet.');
    const budget = createRecoveryBudget(rpc, record.chainId);
    return reconcileReveal(record, await budget.read(0, () => metadata(record)), session, true, budget, candidateHash);
  }, true);
}

export function reconcileRegistrationUnderLock(context, session, settle = true) {
  return checkCommitment(storedRecord(context), session, { settle, inspectOnly: !settle });
}

async function checkCommitment(record, session, { settle = true, inspectOnly = false, candidateHash } = {}) {
  if (!record) return Object.freeze({ state: 'none' });
  const budget = createRecoveryBudget(rpc, record.chainId);
  const request = budget.request;
  assertSession(session);
  if (record.chainId === '0x1d') return checkGenesisCommitment(record, session, budget, { settle, inspectOnly, candidateHash });
  if (record.reveal && (record.reveal.state !== 'rejected' || record.revealTxHash)) {
    return reconcileReveal(record, await budget.read(0, metadata), session, settle, budget);
  }
  if (record.commitment !== null) verifyStoredCommitment(record);
  if (record.commitState === 'prepared' || record.commitState === 'rejected') {
    await verifyRecoveryAnchor(request, record);
    assertSession(session);
    return Object.freeze({ state: record.commitState, label: record.label, numYears: record.numYears,
      detail: commitFailureDetail(record.commitFailure, record.commitState === 'rejected') });
  }
  const abi = await budget.read(0, metadata);
  await verifyRuntimeCode(record, abi, request);
  const discovering = !candidateHash && !record.commitTxHash;
  const { commitment } = record;
  const topic = abi.eventIdentifiers['NameCommitted(address,bytes32,uint256)'];
  const accountTopic = '0x' + record.account.slice(2).padStart(64, '0');
  const input = abi.methodIdentifiers['commit(bytes32)'] + commitment.slice(2);
  const intent = { hash: candidateHash ?? record.commitTxHash, nonce: record.commitNonce, input, value: 0n };
  // Legacy history can come from a pasted or discovered hash. It proves a Commit, not which request sent it.
  const submittedNonce = record.commitSubmittedNonce
    ?? (record.commitNonceVerified && !record.commitHistory ? record.commitNonce : undefined);
  const historicCandidate = Boolean(record.commitHistory && submittedNonce === undefined);
  let result;
  if (discovering) {
    const discovery = await discoverCommitment(request, record, intent, [topic, accountTopic, commitment]);
    result = discovery.result;
    if (!result) {
      assertSession(session);
      if (settle && JSON.stringify(record.commitDiscovery) !== JSON.stringify(discovery.checkpoint)) {
        assertPendingRecordUnchanged(storedRecord, record);
        save({ ...record, commitDiscovery: discovery.checkpoint });
      }
      return { state: 'unknown', label: record.label, numYears: record.numYears,
        detail: commitFailureDetail(record.commitFailure),
        discovery: { block: discovery.checkpoint.anchorBlockNumber, complete: discovery.complete } };
    }
  } else if (candidateHash || historicCandidate) {
    const walletHash = Boolean(candidateHash && candidateHash === record.commitTxHash);
    if (candidateHash && record.commitTxHash && !walletHash && submittedNonce === undefined) {
      throw new Error('Verify the original wallet hash before checking a replacement.');
    }
    result = await verifyTransactionCandidate(request, record, { ...intent,
      nonce: submittedNonce ?? (walletHash ? undefined : intent.nonce) });
    if (walletHash) result.submittedNonce = result.nonce;
    else if (submittedNonce !== undefined) result.submittedNonce = submittedNonce;
  } else {
    result = await recoverTransaction(budget, record, { ...intent, submittedNonce, replacementCursor: record.replacementCursor });
  }
  const { state, hash, receipt, block } = result;
  const summary = { state, label: record.label, numYears: record.numYears, hash,
    detail: result.detail || (state === 'unknown' ? commitFailureDetail(record.commitFailure) : '') };
  const bindNonce = settle && result.submittedNonce !== undefined && submittedNonce === undefined;
  assertSession(session);
  if (state !== 'success') {
    if (candidateHash) {
      await recheckRecovery(request, record, result);
      assertSession(session);
      assertPendingRecordUnchanged(storedRecord, record);
      // Matching calldata and a requested nonce cannot bind a pasted hash to the wallet submission.
      return { ...summary, state: state === 'pending' ? 'candidatePending' : 'candidateReverted' };
    }
    if (historicCandidate) return { ...summary, state: 'unknown' };
    const progress = settle && replacementProgress(record, result);
    const finalized = !block || await hasLocalFinality(request, record, block);
    if (result.block || bindNonce || progress) {
      await recheckRecovery(request, record, result);
      assertSession(session);
    }
    if (bindNonce || progress) {
      assertPendingRecordUnchanged(storedRecord, record);
      save({ ...record, ...progress, ...(bindNonce ? { commitSubmittedNonce: result.submittedNonce } : {}) });
    }
    return finalized ? Object.freeze(summary) : { ...summary, state: 'finalityPending' };
  }
  verifyCommitEvent(receipt, block, record, topic, accountTopic);
  if (!await hasLocalFinality(request, record, block)) {
    await recheckRecovery(request, record, result);
    assertSession(session);
    assertPendingRecordUnchanged(storedRecord, record);
    if (bindNonce) save({ ...record, commitSubmittedNonce: result.submittedNonce });
    return { ...summary, state: 'finalityPending' };
  }
  if (inspectOnly) {
    // The commit consumed its nonce. Reveal readiness is checked separately on demand.
    await recheckRecovery(request, record, result);
    assertSession(session);
    assertPendingRecordUnchanged(storedRecord, record);
    return { ...summary, state: 'waiting' };
  }
  const latest = await request('eth_getBlockByNumber', ['latest', false]);
  const live = await checkLiveCommitment(record, abi, latest, receipt.blockNumber, accountTopic, hash, request);
  const last = live.history.last;
  const finalized = live.state === 'expired' ? await hasLocalFinalizedTimestamp(request, record, latest, live.expires)
    : live.state === 'historyPending' || last.blockHash === block.hash
      || await hasLocalFinality(request, record, { number: last.blockNumber, hash: last.blockHash });
  const current = await budget.read(8, validateRegistrationContext);
  await recheckRecovery(request, record, result);
  await verifyRecoveryAnchor(request, live.history);
  assertSession(session);
  if (current.account !== record.account || current.contract !== record.contract) throw new Error('Registration context changed.');
  if (settle && (record.commitTxHash !== hash || record.commitSubmittedNonce !== result.submittedNonce
    || JSON.stringify(record.commitHistory) !== JSON.stringify(live.history))) {
    assertPendingRecordUnchanged(storedRecord, record);
    const recovered = { ...record, commitTxHash: hash, commitState: 'submitted', commitHistory: live.history };
    if (result.submittedNonce !== undefined) recovered.commitSubmittedNonce = result.submittedNonce;
    delete recovered.commitNonceVerified;
    delete recovered.commitFailure;
    delete recovered.commitDiscovery;
    delete recovered.replacementCursor;
    save(recovered);
  }
  const { expires } = live;
  return Object.freeze({ ...summary, state: finalized ? live.state : 'finalityPending',
    revealRejected: record.reveal?.state === 'rejected',
    ...(expires === null ? {} : { expires: expires.toString(), revealAfter: (expires - 86400n + 60n).toString() }),
    blockTimestamp: BigInt(latest.timestamp).toString(),
    blockNumber: latest.number });
}

function verifyCommitEvent(receipt, block, record, topic, accountTopic) {
  const { commitment } = record;
  if (!Array.isArray(receipt.logs)) throw new Error('Invalid commitment receipt logs.');
  const matches = receipt.logs.filter(log => log.address?.toLowerCase() === record.contract
    && log.removed !== true && log.topics?.length === 3 && log.topics[0]?.toLowerCase() === topic
    && log.topics[1]?.toLowerCase() === accountTopic && log.topics[2]?.toLowerCase() === commitment);
  if (matches.length !== 1 || !/^0x[0-9a-f]{64}$/i.test(matches[0].data)) throw new Error('Matching commitment event missing.');
  if (!QUANTITY.test(block.timestamp) || BigInt(matches[0].data) !== BigInt(block.timestamp) + 86400n) {
    throw new Error('Invalid commitment event deadline.');
  }
}

function requireFreshGenesisCheckpoint(timestamp) {
  if (!QUANTITY.test(timestamp)) throw new Error('Genesis checkpoint timestamp is unavailable.');
  const now = BigInt(Math.floor(Date.now() / 1000));
  const age = now - BigInt(timestamp);
  if (age < 0n || age > GENESIS_CHECKPOINT_MAX_AGE_SECONDS) {
    throw new Error('Genesis checkpoint is too old or ahead of the browser clock. Check status again.');
  }
}

async function genesisCommitmentCheckpoint({ request, readBoth }, minimumHeight, record, included) {
  const heads = await readBoth('eth_blockNumber', []);
  if (!heads.every(({ result }) => QUANTITY.test(result))) throw new Error('Genesis head unavailable.');
  const [left, right] = heads.map(({ result }) => BigInt(result));
  const height = left < right ? left : right;
  if (height <= BigInt(minimumHeight)) throw new Error('Genesis checkpoint has no linked descendant.');
  const tag = '0x' + (height - 1n).toString(16);
  if (record.commitHistory && BigInt(tag) < BigInt(record.commitHistory.anchorBlockNumber)) {
    throw new Error('Genesis checkpoint is behind the saved history.');
  }
  return genesisCheckpointAt(request, tag, tag === included?.number ? included.hash : undefined);
}

async function genesisCheckpointAt(request, tag, expectedHash) {
  const childTag = '0x' + (BigInt(tag) + 1n).toString(16);
  const [block, child] = await Promise.all([request('eth_getBlockByNumber', [tag, false]),
    request('eth_getBlockByNumber', [childTag, false])]);
  if (block?.number !== tag || child?.number !== childTag || !HASH.test(block.hash) || !HASH.test(child.hash)
    || (expectedHash && block.hash !== expectedHash)
    || child.parentHash !== block.hash || child.hash === block.hash) throw new Error('Genesis descendant does not match.');
  requireFreshGenesisCheckpoint(block.timestamp);
  return { block, child };
}

async function recheckGenesisCommitmentCheckpoint(request, block, child) {
  await Promise.all([block, child].map(header => verifyRecoveryAnchor(request,
    { anchorBlockNumber: header.number, anchorBlockHash: header.hash })));
  requireFreshGenesisCheckpoint(block.timestamp);
}

async function genesisCommitmentState(record, abi, result, accountTopic, pair) {
  const { request } = pair;
  const { block, child } = await genesisCommitmentCheckpoint(pair, result.block.number, record, result.block);
  const live = await checkLiveCommitment(record, abi, block, result.block.number, accountTopic, result.hash, request);
  await recheckGenesisCommitmentCheckpoint(request, block, child);
  return { ...live, block };
}

async function checkGenesisCommitment(record, session, budget, { settle, inspectOnly, candidateHash }) {
  if (record.reveal && (record.reveal.state !== 'rejected' || record.revealTxHash)) {
    return reconcileReveal(record, await budget.read(0, () => metadata(record)), session, settle, budget);
  }
  if (record.commitment !== null) verifyStoredCommitment(record);
  const summary = { label: record.label, numYears: record.numYears, hash: record.commitTxHash };
  if (record.commitState === 'prepared' || record.commitState === 'rejected') {
    await verifyRecoveryAnchor(createGenesisRecoveryReader(budget).pair().request, record);
    assertSession(session);
    return { ...summary, state: record.commitState };
  }
  const abi = await budget.read(0, () => metadata(record));
  const topic = abi.eventIdentifiers['NameCommitted(address,bytes32,uint256)'];
  const accountTopic = '0x' + record.account.slice(2).padStart(64, '0');
  const discoveredHash = !record.commitTxHash && !candidateHash ? record.commitDiscovery?.transactionHash : undefined;
  if (!record.commitTxHash && !candidateHash && !discoveredHash) {
    if (!settle || inspectOnly) return { ...summary, state: 'unknown' };
    const foundCandidate = await discoverGenesisCommitment(record, session, budget, [topic, accountTopic, record.commitment]);
    return { ...summary, state: foundCandidate ? 'commitCandidatePending' : 'commitScanning' };
  }
  const result = await recoverOperation(budget, record, {
    hash: record.commitTxHash, submittedNonce: record.commitSubmittedNonce, replacementCursor: record.replacementCursor,
    input: abi.methodIdentifiers['commit(bytes32)'] + record.commitment.slice(2), value: 0n
  }, candidateHash ?? discoveredHash, {
    async check(result, pair) {
      if (result.state !== 'success') return;
      verifyCommitEvent(result.receipt, result.block, record, topic, accountTopic);
      if (inspectOnly || (result.reviewState && !discoveredHash)) return;
      try { return await genesisCommitmentState(record, abi, result, accountTopic, pair); }
      catch (error) {
        if (error instanceof RecoveryBudgetError) throw error;
        return undefined;
      }
    }
  });
  assertSession(session);
  assertPendingRecordUnchanged(storedRecord, record);
  const progress = { ...summary, hash: discoveredHash ? null : result.hash,
    detail: result.detail, state: result.reviewState ?? result.state };
  if (result.reviewState && !discoveredHash) return progress;
  const live = result.inspection;
  if (live) requireFreshGenesisCheckpoint(live.block.timestamp);
  if (discoveredHash) {
    if (settle && live) save({ ...record, commitHistory: live.history });
    const displaced = settle && result.state !== 'success' && await resetDisplacedDiscovery(record, session, budget);
    if (inspectOnly || result.state !== 'success') {
      const awaitingReceipt = !inspectOnly && !displaced && ['pending', 'unknown'].includes(result.state);
      return { ...progress, state: awaitingReceipt ? 'commitCandidatePending' : 'unknown' };
    }
  } else if (settle) {
    const cursor = replacementProgress(record, result);
    const recovered = { ...record, ...cursor };
    if (result.submittedNonce !== undefined) recovered.commitSubmittedNonce = result.submittedNonce;
    if (result.state === 'success') {
      recovered.commitTxHash = result.hash;
      recovered.commitState = 'submitted';
      delete recovered.commitNonceVerified;
      delete recovered.commitFailure;
      delete recovered.commitDiscovery;
      delete recovered.replacementCursor;
      if (live) recovered.commitHistory = live.history;
      else if (recovered.commitHistory?.commitTxHash !== result.hash) delete recovered.commitHistory;
    }
    if (JSON.stringify(recovered) !== JSON.stringify(record)) save(recovered);
  }
  if (result.state !== 'success') return progress;
  if (inspectOnly) return { ...progress, state: 'waiting' };
  if (!live) return { ...progress, state: 'historyPending' };
  const state = discoveredHash && live.state === 'expired' ? 'expiredCommitUnbound' : live.state;
  return { ...progress, state, blockNumber: live.block.number, blockTimestamp: live.block.timestamp,
    revealRejected: record.reveal?.state === 'rejected',
    ...(live.expires === null ? {} : { expires: live.expires.toString(), revealAfter: (live.expires - 86400n + 60n).toString() }) };
}

async function scanCommitmentLogs(request, record, topics, head) {
  if (!QUANTITY.test(head?.number) || !HASH.test(head?.hash)
    || BigInt(head.number) < BigInt(record.anchorBlockNumber)) throw new Error('Commit discovery head unavailable.');

  let start = BigInt(record.anchorBlockNumber);
  let previous;
  const saved = record.commitDiscovery;
  const height = BigInt(head.number);
  if (saved && BigInt(saved.anchorBlockNumber) <= height) {
    const block = await request('eth_getBlockByNumber', [saved.anchorBlockNumber, false]);
    if (block?.number === saved.anchorBlockNumber && block.hash?.toLowerCase() === saved.anchorBlockHash) {
      previous = saved;
      start = BigInt(saved.anchorBlockNumber) + (saved.logIndex === undefined ? 1n : 0n);
    }
  }
  if (start > height) {
    await verifyRecoveryAnchor(request, previous);
    await verifyRecoveryAnchor(request, record);
    return { batch: previous, candidates: [], end: height, height };
  }

  const end = start + HISTORY_BATCH - 1n < height ? start + HISTORY_BATCH - 1n : height;
  const toBlock = '0x' + end.toString(16);
  const tip = end === height ? head : await request('eth_getBlockByNumber', [toBlock, false]);
  if (tip?.number !== toBlock || !HASH.test(tip.hash)) throw new Error('Commit discovery block unavailable.');
  const batch = { anchorBlockNumber: toBlock, anchorBlockHash: tip.hash.toLowerCase() };
  const logs = await request('eth_getLogs', [{ address: record.contract, topics, fromBlock: '0x' + start.toString(16), toBlock }]);
  if (!Array.isArray(logs)) throw new Error('Commit discovery logs unavailable.');
  const candidates = logs.filter(log => {
    if (log?.address?.toLowerCase() !== record.contract || log.topics?.length !== topics.length
      || !topics.every((topic, index) => log.topics[index]?.toLowerCase() === topic)) return false;
    if (log.removed || !QUANTITY.test(log.blockNumber) || !QUANTITY.test(log.logIndex) || !HASH.test(log.blockHash)
      || !HASH.test(log.transactionHash) || BigInt(log.blockNumber) < start || BigInt(log.blockNumber) > end) {
      throw new Error('Invalid matching log in Commit discovery.');
    }
    return previous?.logIndex === undefined || log.blockNumber !== previous.anchorBlockNumber
      || BigInt(log.logIndex) > BigInt(previous.logIndex);
  }).sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));

  return { batch, candidates, previous, end, height };
}

async function discoverGenesisCommitment(record, session, budget, topics) {
  const pair = createGenesisRecoveryReader(budget).pair();
  const { request } = pair;
  if (await request('eth_chainId', []) !== '0x1d') throw new Error('Unexpected Genesis chain ID.');
  await verifyRecoveryAnchor(request, record);
  const { block, child } = await genesisCommitmentCheckpoint(pair, record.anchorBlockNumber, record);
  const { batch, candidates, previous } = await scanCommitmentLogs(request, record, topics, block);
  const [log] = candidates;
  const discovery = log ? { anchorBlockNumber: log.blockNumber, anchorBlockHash: log.blockHash.toLowerCase(),
    transactionHash: log.transactionHash.toLowerCase() } : batch;
  await Promise.all([
    verifyRecoveryAnchor(request, record),
    verifyRecoveryAnchor(request, discovery),
    ...(previous ? [verifyRecoveryAnchor(request, previous)] : []),
    recheckGenesisCommitmentCheckpoint(request, block, child)
  ]);
  assertSession(session);
  assertPendingRecordUnchanged(storedRecord, record);
  if (JSON.stringify(record.commitDiscovery) !== JSON.stringify(discovery)) save({ ...record, commitDiscovery: discovery });
  return Boolean(log);
}

async function resetDisplacedDiscovery(record, session, budget) {
  const request = createGenesisRecoveryReader(budget).pair().request;
  const discovery = record.commitDiscovery;
  let current;
  try {
    current = await request('eth_getBlockByNumber', [discovery.anchorBlockNumber, false]);
  } catch { return; }
  if (current?.number !== discovery.anchorBlockNumber || !HASH.test(current.hash)
    || current.hash.toLowerCase() === discovery.anchorBlockHash) return;
  assertSession(session);
  assertPendingRecordUnchanged(storedRecord, record);
  const { commitDiscovery, commitHistory, ...pending } = record;
  save(pending);
  return true;
}

async function discoverCommitment(request, record, intent, topics) {
  await verifyRecoveryAnchor(request, record);
  const head = await request('eth_getBlockByNumber', ['latest', false]);
  const { batch, candidates, previous, end, height } = await scanCommitmentLogs(request, record, topics, head);
  const checked = candidates.slice(0, DISCOVERY_CANDIDATES);
  let result;
  for (const log of checked) {
    try {
      const candidate = await verifyTransactionCandidate(request, record, { ...intent, hash: log.transactionHash.toLowerCase() });
      if (candidate.state !== 'success' || candidate.block.number !== log.blockNumber
        || candidate.block.hash.toLowerCase() !== log.blockHash.toLowerCase()) {
        throw new Error('Commit discovery log has no matching canonical receipt. Check pending status again.');
      }
      result = candidate;
      break;
    } catch (error) {
      if (!(error instanceof TransactionIntentMismatchError)) throw error;
    }
  }

  const partial = !result && candidates.length > checked.length;
  const last = checked.at(-1);
  const checkpoint = partial
    ? { anchorBlockNumber: last.blockNumber, anchorBlockHash: last.blockHash.toLowerCase(), logIndex: last.logIndex }
    : batch;
  if (previous) await verifyRecoveryAnchor(request, previous);
  if (partial) await verifyRecoveryAnchor(request, checkpoint);
  await verifyRecoveryAnchor(request, batch);
  await verifyRecoveryAnchor(request, record);
  return { result, checkpoint, complete: !partial && end === height };
}

async function checkLiveCommitment(record, abi, block, fromBlock, accountTopic, hash, request) {
  const committed = abi.eventIdentifiers['NameCommitted(address,bytes32,uint256)'];
  const cancelled = abi.eventIdentifiers['CommitmentCancelled(address,bytes32)'];
  const filter = { address: record.contract, topics: [[committed, cancelled], accountTopic, record.commitment] };
  if (!HASH.test(block?.hash) || ![block.number, block.timestamp].every(value => QUANTITY.test(value))
    || BigInt(block.number) < BigInt(fromBlock)) throw new Error('Commitment status block unavailable.');

  let start = BigInt(fromBlock);
  let last;
  let checkpoint;
  const saved = record.commitHistory;
  const height = BigInt(block.number);
  if (saved?.commitTxHash === hash && BigInt(saved.last.blockNumber) >= start && BigInt(saved.anchorBlockNumber) <= height) {
    const previous = await request('eth_getBlockByNumber', [saved.anchorBlockNumber, false]);
    if (previous?.number === saved.anchorBlockNumber && previous.hash === saved.anchorBlockHash) {
      checkpoint = saved;
      last = saved.last;
      start = BigInt(saved.anchorBlockNumber) + 1n;
    }
  }
  let history = checkpoint;
  if (start <= height) {
    const end = start + HISTORY_BATCH - 1n < height ? start + HISTORY_BATCH - 1n : height;
    const anchorBlockNumber = '0x' + end.toString(16);
    const tip = end === height ? block : await request('eth_getBlockByNumber', [anchorBlockNumber, false]);
    if (tip?.number !== anchorBlockNumber || !HASH.test(tip.hash)) throw new Error('Commitment history block unavailable.');
    const anchor = { anchorBlockNumber, anchorBlockHash: tip.hash };
    // Include the commit receipt block because cancellation or recommit may occur in that block.
    const logs = await request('eth_getLogs', [{ ...filter, fromBlock: '0x' + start.toString(16), toBlock: anchorBlockNumber }]);
    if (!Array.isArray(logs)) throw new Error('Commitment history unavailable.');
    for (const log of logs) {
      if (log.removed || log.address?.toLowerCase() !== record.contract || log.topics?.length !== 3
        || ![committed, cancelled].includes(log.topics[0]) || log.topics[1] !== accountTopic || log.topics[2] !== record.commitment
        || !HASH.test(log.blockHash) || ![log.blockNumber, log.logIndex].every(value => QUANTITY.test(value))
        || BigInt(log.blockNumber) < start || BigInt(log.blockNumber) > end
        || (log.topics[0] === committed ? !HASH.test(log.data) : log.data !== '0x')) {
        throw new Error('Invalid commitment history.');
      }
      if (!last || BigInt(log.blockNumber) > BigInt(last.blockNumber)
        || (BigInt(log.blockNumber) === BigInt(last.blockNumber) && BigInt(log.logIndex) > BigInt(last.logIndex))) {
        last = { blockNumber: log.blockNumber, blockHash: log.blockHash, logIndex: log.logIndex,
          data: log.data, kind: log.topics[0] === committed ? 'committed' : 'cancelled' };
      }
    }
    if (!last) throw new Error('Commitment history unavailable.');
    if (checkpoint) await verifyRecoveryAnchor(request, checkpoint);
    await verifyRecoveryAnchor(request, anchor);
    history = { ...anchor, commitTxHash: hash, last };
  }
  const lastBlock = await verifyRecoveryAnchor(request, { anchorBlockNumber: last.blockNumber, anchorBlockHash: last.blockHash });
  const wasCancelled = last.kind === 'cancelled';
  const expires = wasCancelled ? null : BigInt(last.data);
  if (expires !== null && expires !== BigInt(lastBlock.timestamp) + 86400n) throw new Error('Invalid current commitment deadline.');
  if (BigInt(history.anchorBlockNumber) !== height) return { state: 'historyPending', expires: null, history };
  if (history.anchorBlockHash !== block.hash) throw new Error('Commitment history head changed. Check pending status again.');
  if (last === checkpoint?.last) {
    // Verify a saved event before using its deadline for reveal or discard.
    const logs = await request('eth_getLogs', [{ ...filter, blockHash: last.blockHash }]);
    if (!Array.isArray(logs) || !logs.some(log => log.address === record.contract && !log.removed
      && log.blockHash === last.blockHash && log.blockNumber === last.blockNumber && log.logIndex === last.logIndex
      && log.data === last.data && log.topics?.length === 3 && log.topics[0] === (wasCancelled ? cancelled : committed)
      && log.topics[1] === accountTopic && log.topics[2] === record.commitment)
      || logs.some(log => !QUANTITY.test(log.logIndex) || BigInt(log.logIndex) > BigInt(last.logIndex))) {
      throw new Error('Saved commitment event could not be verified.');
    }
  }

  // Probe the private mapping at the same verified head used for the history.
  const blockRef = { blockHash: block.hash, requireCanonical: true };
  await verifyRegistryRuntime(await request('eth_getCode', [record.contract, blockRef]), abi.runtimeCodeSha256, 'Local RPC');
  let exists;
  try {
    const data = abi.methodIdentifiers['cancelCommitment(bytes32)'] + record.commitment.slice(2);
    exists = await request('eth_call', [{ from: record.account, to: record.contract, data }, blockRef], true) === '0x';
    if (!exists) throw new Error('Invalid commitment status response.');
  } catch (error) {
    const revert = typeof error.data === 'string' ? error.data : error.data?.data;
    if (typeof revert !== 'string' || revert.toLowerCase() !== abi.errorIdentifiers['InvalidCommitment()']) throw error;
    exists = false;
  }
  // The Genesis caller rechecks this same history tip with its linked descendant.
  if (record.chainId !== '0x1d') await verifyRecoveryAnchor(request, history);
  if (wasCancelled && !exists) return { state: 'cancelled', expires, history };
  if (wasCancelled) throw new Error('Commitment state and history disagree.');
  const now = BigInt(block.timestamp);
  return { state: !exists ? 'inactive' : now > expires ? 'expired' : now < expires - 86400n + 60n ? 'waiting' : 'committed',
    expires, history };
}

function registrationInput(record, abi) {
  const label = Array.from(new TextEncoder().encode(record.label), byte => byte.toString(16).padStart(2, '0')).join('');
  return abi.methodIdentifiers['register(string,uint256,bytes32)'] + word(96) + word(record.numYears)
    + record.secret.slice(2) + word(record.label.length) + label.padEnd(Math.ceil(record.label.length / 32) * 64, '0');
}

export function quoteRegistration() {
  return withRegistrationLock((context, session) => quoteCommitment(context, storedRecord(context), session));
}

async function quoteCommitment(context, record, session) {
  const progress = await checkCommitment(record, session);
  if (progress.state !== 'committed') throw new Error('A mature, unexpired commitment with no unresolved reveal is required.');
  return readRegistrationQuote(record, progress, session, context);
}

async function readRegistrationQuote(record, progress, session, context, reader) {
  const snapshot = reader ? await reader.snapshot() : await readTransactionSnapshot(context);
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
    const genesis = context.chainId === '0x1d';
    const abi = await metadata(context);
    if (!genesis) await verifyRuntimeCode(context, abi);
    await assertNoOtherPendingTransactions(context, session, 'registration');
    assertSession(session);
    const progress = await checkCommitment(storedRecord(context), session);
    if (progress.state !== 'committed') throw new Error('A mature, unexpired commitment with no unresolved reveal is required.');
    const record = storedRecord(context);
    if (record?.commitTxHash !== progress.hash) throw new Error('The saved commitment changed. Check pending status again.');
    const reader = genesis ? null : await createRegistry({ address: record.contract, rpcUrl: localEndpoint(),
      expectedChainId: 31337n, abiVersion: localRegistry.abiVersion });
    const quote = await readRegistrationQuote(record, progress, session, context, reader);
    requireRegistrationQuote(acceptedQuote, quote);
    const nonce = await transactionPreflightRpc(context, 'eth_getTransactionCount', [record.account, 'pending']);
    if (typeof nonce !== 'string' || !QUANTITY.test(nonce)) throw new Error('Invalid account nonce.');
    const balance = await transactionPreflightRpc(context, 'eth_getBalance', [record.account, 'pending']);
    if (genesis && !QUANTITY.test(balance)) throw new Error('Invalid Genesis account balance.');
    if (BigInt(balance) < BigInt(quote.price)) throw new Error('Insufficient balance for the registration price.');
    if (!genesis) requireRegistrationQuote(quote, await readRegistrationQuote(record, progress, session, context, reader));
    const { anchorBlockNumber, anchorBlockHash, assertSigningDeadline } = await (genesis
      ? validateWalletTransactionContext(context, record) : validateWalletTransactionContext(record));
    assertSession(session);
    const key = storageKey(record);
    const previous = assertSigningDeadline ? localStorage.getItem(key) : null;
    assertPendingRecordUnchanged(storedRecord, record);
    // Leave transaction simulation and gas estimation to the selected wallet.
    const transaction = { from: record.account, to: record.contract, chainId: record.chainId, nonce,
      value: '0x' + BigInt(quote.price).toString(16), data: registrationInput(record, abi) };
    const anchor = { anchorBlockNumber, anchorBlockHash };
    let pending = { ...record, revealTxHash: null, reveal: { state: 'requesting', nonce, price: quote.price, anchor } };
    saveBeforeSigning(key, pending, save, assertSigningDeadline, { previous });
    let hash;
    try {
      hash = await session.provider.request({ method: 'eth_sendTransaction', params: [transaction] });
    } catch (error) {
      let rejected = false;
      try {
        rejected = walletErrorCodes(error).slice(0, 2).includes(4001);
      } catch { /* Malformed wallet errors can contain calldata. Keep the outcome uncertain. */ }
      assertSession(session);
      assertPendingRecordUnchanged(storedRecord, pending);
      pending.reveal.state = rejected ? 'rejected' : 'uncertain';
      save(pending);
      return { state: rejected ? 'revealRejected' : 'revealUnknown', label: record.label, numYears: record.numYears };
    }
    assertPendingRecordUnchanged(storedRecord, pending);
    if (typeof hash !== 'string' || !HASH.test(hash)) {
      assertSession(session);
      pending.reveal.state = 'uncertain'; save(pending);
      return { state: 'revealUnknown', label: record.label, numYears: record.numYears };
    }
    pending = { ...pending, revealTxHash: hash.toLowerCase(), reveal: { ...pending.reveal, state: 'submitted' } };
    save(pending);
    assertSession(session);
    return reconcileReveal(pending, abi, session);
  });
}

async function reconcileReveal(record, abi, session, settle = true, budget = createRecoveryBudget(rpc, record.chainId), candidateHash) {
  verifyStoredCommitment(record);
  const request = budget.request;
  const genesis = record.chainId === '0x1d';
  // Verify both histories for immediate and reload recovery.
  if (!genesis) await verifyRecoveryAnchor(request, record);
  if (!record.reveal.anchor) {
    if (candidateHash !== undefined) throw new Error('This saved Reveal has no signing anchor and remains unresolved.');
    assertSession(session);
    return { label: record.label, numYears: record.numYears, hash: record.revealTxHash,
      state: 'revealUnknown', detail: 'This saved reveal has no signing anchor. Check the original transaction in your wallet.' };
  }
  const { anchorBlockNumber, anchorBlockHash } = record.reveal.anchor;
  const signingContext = { ...record, anchorBlockNumber, anchorBlockHash, ...(genesis && {
    commitAnchor: { anchorBlockNumber: record.anchorBlockNumber, anchorBlockHash: record.anchorBlockHash }
  }) };
  if (!genesis) await verifyRuntimeCode(record, abi, request);
  async function readFinal(snapshot, { receipt, block }) {
    if (!Array.isArray(receipt.logs)) throw new Error('Invalid registration receipt logs.');
    const id = await snapshot.idOf(record.label);
    const topic = abi.eventIdentifiers['NameRegistered(uint256,string,address,uint256)'];
    const ownerTopic = '0x' + record.account.slice(2).padStart(64, '0');
    const labelHex = Array.from(new TextEncoder().encode(record.label), byte => byte.toString(16).padStart(2, '0')).join('');
    const expectedData = '0x' + word(64) + word(BigInt(block.timestamp) + BigInt(record.numYears) * 365n * 86400n)
      + word(record.label.length) + labelHex.padEnd(Math.ceil(record.label.length / 32) * 64, '0');
    const events = receipt.logs.filter(log => log.address?.toLowerCase() === record.contract && log.removed !== true
      && log.topics?.length === 3 && log.topics[0]?.toLowerCase() === topic
      && log.topics[1]?.toLowerCase() === '0x' + word(id) && log.topics[2]?.toLowerCase() === ownerTopic
      && log.data?.toLowerCase() === expectedData);
    if (events.length !== 1) throw new Error('Matching registration event missing.');
    const [owner, resolved, expiry] = await Promise.all([snapshot.ownerOf(id), snapshot.resolve(record.label), snapshot.expiries(id)]);
    return { owner, resolved, expiry: expiry.toString() };
  }
  const result = await recoverOperation(budget, signingContext, {
    hash: record.revealTxHash, nonce: record.reveal.nonce, nonceVerified: record.reveal.nonceVerified,
    submittedNonce: record.reveal.submittedNonce, replacementCursor: record.reveal.replacementCursor,
    input: registrationInput(record, abi), value: record.reveal.price
  }, candidateHash, {
    reads: 10,
    async check(result, { request }) {
      if (result.state === 'success') return readFinal(await genesisOperationSnapshot(record, result.block, request), result);
    }
  });
  const { state, hash, block } = result;
  const summary = { label: record.label, numYears: record.numYears, hash, detail: result.detail };
  const bindNonce = settle && result.submittedNonce !== undefined && record.reveal.submittedNonce === undefined && !record.reveal.nonceVerified;
  function retainProvisionalReveal() {
    if (bindNonce) save({ ...record, reveal: { ...record.reveal, submittedNonce: result.submittedNonce } });
    return { ...summary, state: 'revealFinalityPending' };
  }
  assertSession(session);
  if (state === 'pending' || state === 'unknown') {
    const progress = settle && replacementProgress(record.reveal, result);
    if (candidateHash !== undefined || bindNonce || progress) {
      if (!genesis) await verifyRecoveryAnchor(request, record);
      if (!genesis) await recheckRecovery(request, signingContext, result);
      assertSession(session);
      assertPendingRecordUnchanged(storedRecord, record);
    }
    if (bindNonce || progress) save({ ...record, reveal: { ...record.reveal, ...progress,
      ...(bindNonce ? { submittedNonce: result.submittedNonce } : {}) } });
    return { ...summary, state: result.reviewState ?? (state === 'pending' ? 'revealPending' : 'revealUnknown') };
  }
  if (state !== 'success') {
    const awaitingFinality = !genesis && !result.reviewState && !await hasLocalFinality(request, signingContext, block);
    if (!genesis) await verifyRecoveryAnchor(request, record);
    if (!genesis) await recheckRecovery(request, signingContext, result);
    assertSession(session);
    assertPendingRecordUnchanged(storedRecord, record);
    if (awaitingFinality) return retainProvisionalReveal();
    if (settle && !result.reviewState) save({ ...record, reveal: null, revealTxHash: null });
    return { ...summary, state: result.reviewState ?? (state === 'reverted' ? 'revealReverted' : 'revealCancelled') };
  }
  const final = genesis ? result.inspection : await budget.read(20, async () => {
    const reader = await createRegistry({ address: record.contract, rpcUrl: localEndpoint(), expectedChainId: 31337n, abiVersion: localRegistry.abiVersion });
    return readFinal(await reader.snapshot(), result);
  });
  if (!genesis) await budget.read(8, validateRegistrationContext);
  const awaitingFinality = !genesis && !result.reviewState && !await hasLocalFinality(request, signingContext, block);
  if (!genesis) await verifyRecoveryAnchor(request, record);
  if (!genesis) await recheckRecovery(request, signingContext, result);
  assertSession(session);
  assertPendingRecordUnchanged(storedRecord, record);
  if (awaitingFinality) return retainProvisionalReveal();
  if (settle && !result.reviewState) {
    try { localStorage.removeItem(storageKey(record)); } catch { throw new Error('Registration confirmed; secret cleanup failed. Check status again.'); }
  }
  return { ...summary, state: result.reviewState ?? 'registered', ...final };
}
