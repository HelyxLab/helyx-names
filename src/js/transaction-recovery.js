import { localRegistry } from './registry.local.js';
import { createGenesisSettlementClients, genesisRegistry, readGenesisSettlementEvidence } from './registry.production.js';

const GENESIS_CHAIN = '0x1d';
const GENESIS_CURSOR_VERSION = 1;
// Preserve capacity after discovery for evidence, pinned code (registry and
// cancellation), final paired block rechecks, and up to two saved anchors.
const GENESIS_EVIDENCE_READS = 16;
const GENESIS_SETTLEMENT_RESERVE = GENESIS_EVIDENCE_READS + 4 + 4 + 4;
const HASH = /^0x[0-9a-f]{64}$/i;
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const SEARCH_BLOCKS = 12n;
const REQUEST_LIMIT = 56;
const TIME_LIMIT = 5000;
const GENESIS_RECOVERY_LIMIT = 15000;
// Leave five seconds of the same attempt for settlement and canonical rechecks.
const GENESIS_HISTORICAL_SCAN_LIMIT = 10000;
// Retain the existing Anvil historical discovery and recheck deadlines.
const HISTORICAL_SCAN_LIMIT = 8500;
const HISTORICAL_RECOVERY_LIMIT = 12000;

export class TransactionIntentMismatchError extends Error {}

export class RecoveryBudgetError extends Error {
  constructor(resource) {
    super('Recovery ' + resource + ' budget reached. Check pending status again.');
  }
}

export function normalizeCandidateHash(hash) {
  if (typeof hash !== 'string' || hash.length !== 66 || !HASH.test(hash)) {
    throw new Error('Enter a transaction hash with 0x followed by 64 hexadecimal digits.');
  }
  return hash.toLowerCase();
}

export function createRecoveryBudget(rpc, chainId, { timeoutMs } = {}) {
  const genesis = chainId === GENESIS_CHAIN;
  const startedAt = performance.now();
  let deadline = startedAt + (timeoutMs ?? (genesis ? GENESIS_RECOVERY_LIMIT : TIME_LIMIT));
  let remaining = REQUEST_LIMIT;

  function requireReads(count, limit = deadline) {
    const time = limit - performance.now();
    if (time <= 0) throw new RecoveryBudgetError('time');
    if (count > remaining) throw new RecoveryBudgetError('request');
    return time;
  }
  // Fixed-size snapshot and context reads reserve their RPC count as a group.
  // Only read operations may run through this budget.
  async function read(count, action, limit = deadline, reserve = 0) {
    const time = requireReads(count + reserve, limit);
    remaining -= count;
    const controller = new AbortController();
    let timer;
    try {
      const result = await Promise.race([
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new RecoveryBudgetError('time'));
            controller.abort();
          }, Math.ceil(time));
        }),
        action(controller.signal)
      ]);
      requireReads(0, limit);
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
  function startHistoricalScan(reserve = 0) {
    if (!genesis) deadline = startedAt + HISTORICAL_RECOVERY_LIMIT;
    const scanDeadline = startedAt + (genesis ? GENESIS_HISTORICAL_SCAN_LIMIT : HISTORICAL_SCAN_LIMIT);
    let slowestRead = 0;
    async function scanRead(action) {
      const started = performance.now();
      const result = await read(1, action, scanDeadline, reserve);
      slowestRead = Math.max(slowestRead, performance.now() - started);
      return result;
    }
    return {
      read: scanRead,
      request: (...args) => scanRead(() => rpc(...args)),
      canContinue: () => (reserve === 0 || remaining > reserve) && scanDeadline - performance.now() > slowestRead
    };
  }
  return { read, request: (...args) => read(1, () => rpc(...args)), startHistoricalScan, requireReads };
}

function sameQuantity(value, expected) {
  return typeof value === 'string' && QUANTITY.test(value) && BigInt(value) === BigInt(expected);
}

function matchesSender(tx, record) {
  return tx?.from?.toLowerCase() === record.account && sameQuantity(tx.chainId, record.chainId);
}

async function verifyBlock(request, number, hash) {
  const block = await request('eth_getBlockByNumber', [number, false]);
  if (!HASH.test(hash) || !sameQuantity(block?.number, number) || block.hash?.toLowerCase() !== hash.toLowerCase()) {
    throw new Error('Local chain reset, reorganized, or block unavailable. Check pending status again.');
  }
  return block;
}

export function verifyRecoveryAnchor(request, record) {
  return verifyBlock(request, record.anchorBlockNumber, record.anchorBlockHash);
}

export async function recheckRecovery(request, record, result) {
  if (record.chainId === GENESIS_CHAIN) throw new Error('Genesis recovery requires corroborated rechecks.');
  await verifyRecoveryAnchor(request, record);
  if (result.block) await verifyBlock(request, result.block.number, result.block.hash);
}

export async function hasLocalFinality(request, record, included) {
  const depth = localRegistry.finalityDescendants;
  if (record.chainId !== '0x7a69' || localRegistry.chainId !== 31337n
    || !Number.isSafeInteger(depth) || depth < 1 || !QUANTITY.test(included?.number) || !HASH.test(included?.hash)) return false;

  try {
    let parent = included;
    for (let offset = 1; offset <= depth; offset++) {
      const height = '0x' + (BigInt(included.number) + BigInt(offset)).toString(16);
      const child = await request('eth_getBlockByNumber', [height, false]);
      if (!sameQuantity(child?.number, height) || !HASH.test(child.hash)
        || child.parentHash?.toLowerCase() !== parent.hash.toLowerCase()) return false;
      parent = child;
    }
    await verifyBlock(request, parent.number, parent.hash);
    await verifyBlock(request, included.number, included.hash);
    return true;
  } catch {
    return false;
  }
}

export async function hasLocalFinalizedTimestamp(request, record, head, timestamp) {
  const depth = localRegistry.finalityDescendants;
  if (!Number.isSafeInteger(depth) || depth < 1 || !QUANTITY.test(head?.number) || BigInt(head.number) < BigInt(depth)) return false;
  try {
    const height = '0x' + (BigInt(head.number) - BigInt(depth)).toString(16);
    const block = await request('eth_getBlockByNumber', [height, false]);
    return sameQuantity(block?.number, height) && QUANTITY.test(block.timestamp)
      && BigInt(block.timestamp) > timestamp && await hasLocalFinality(request, record, block);
  } catch {
    return false;
  }
}

async function canonicalReceipt(request, record, tx, receipt, foundBlock) {
  if (!receipt) return null;
  if (!tx || !HASH.test(receipt.blockHash) || typeof receipt.blockNumber !== 'string' || !QUANTITY.test(receipt.blockNumber)
    || BigInt(receipt.blockNumber) < BigInt(record.anchorBlockNumber)
    || tx.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase()
    || receipt.transactionHash?.toLowerCase() !== tx.hash.toLowerCase()
    || receipt.from?.toLowerCase() !== tx.from.toLowerCase()
    || receipt.to?.toLowerCase() !== tx.to?.toLowerCase()
    || !['0x0', '0x1'].includes(receipt.status)) {
    throw new Error('Invalid transaction receipt. Check pending status again.');
  }
  const block = foundBlock ?? await request('eth_getBlockByNumber', [receipt.blockNumber, false]);
  if (!sameQuantity(block?.number, receipt.blockNumber) || !HASH.test(block.hash)) {
    throw new Error('Transaction receipt block unavailable.');
  }
  // A receipt from an old branch can still lead to a canonical replacement.
  if (block.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) return null;
  if (!sameQuantity(tx.blockNumber, receipt.blockNumber)) {
    throw new Error('Transaction and receipt block numbers disagree. Check pending status again.');
  }
  if (typeof receipt.transactionIndex !== 'string' || !QUANTITY.test(receipt.transactionIndex)
    || !sameQuantity(tx.transactionIndex, receipt.transactionIndex)) {
    throw new Error('Transaction and receipt indices disagree or are unavailable. Check pending status again.');
  }
  const included = Array.isArray(block.transactions) ? block.transactions[BigInt(receipt.transactionIndex)] : undefined;
  if ((typeof included === 'string' ? included : included?.hash)?.toLowerCase() !== tx.hash.toLowerCase()) {
    throw new Error('Transaction is missing from the canonical receipt position. Check pending status again.');
  }
  if (!Array.isArray(receipt.logs) || receipt.logs.some(log => log?.transactionHash?.toLowerCase() !== tx.hash.toLowerCase()
    || log.blockHash?.toLowerCase() !== block.hash.toLowerCase() || !sameQuantity(log.blockNumber, receipt.blockNumber)
    || !sameQuantity(log.transactionIndex, receipt.transactionIndex))) {
    throw new Error('Receipt log position does not match the canonical transaction. Check pending status again.');
  }
  return block;
}

function matchesIntent(tx, record, { input, value }) {
  return matchesSender(tx, record) && tx.to?.toLowerCase() === record.contract
    && tx.input?.toLowerCase() === input && sameQuantity(tx.value, value);
}

function isSelfSend(tx, record) {
  return tx.to?.toLowerCase() === record.account && tx.input === '0x' && sameQuantity(tx.value, 0n);
}

async function isCanonicalCancellation(request, record, receipt, block) {
  return receipt.status === '0x1' && sameQuantity(receipt.gasUsed, 21000n)
    && Array.isArray(receipt.logs) && receipt.logs.length === 0
    && await request('eth_getCode', [record.account, { blockHash: block.hash, requireCanonical: true }]) === '0x';
}

async function readMatchingTransaction(request, record, intent, expectedNonce, allowCancellation) {
  const { hash } = intent;
  const tx = hash ? await request('eth_getTransactionByHash', [hash]) : null;
  if (tx && tx.hash?.toLowerCase() !== hash) throw new Error('RPC returned a different transaction hash.');
  const cancellation = allowCancellation && expectedNonce !== undefined && tx && matchesSender(tx, record) && isSelfSend(tx, record);
  if (tx && (!(matchesIntent(tx, record, intent) || cancellation)
    || typeof tx.nonce !== 'string' || !QUANTITY.test(tx.nonce)
    || (expectedNonce !== undefined && !sameQuantity(tx.nonce, expectedNonce)))) {
    throw new TransactionIntentMismatchError('Wallet transaction does not match the saved intent.');
  }
  return tx;
}

export function verifyTransactionCandidate(request, record, intent, allowCancellation = false) {
  if (record.chainId === GENESIS_CHAIN) return Promise.reject(new Error('Use Genesis recovery to check this transaction.'));
  return checkCandidate(request, record, intent, allowCancellation);
}

async function checkCandidate(request, record, intent, allowCancellation, policy) {
  // A candidate lookup establishes chain facts about this hash, without binding it to a wallet request.
  if (!policy) await verifyRecoveryAnchor(request, record);
  const tx = await readMatchingTransaction(request, record, intent, intent.nonce, allowCancellation);
  if (!tx) throw new Error('Transaction hash was not found on Local Anvil. Check the hash in your wallet.');
  const { hash } = intent;
  const { receipt, block, descendant } = await readInclusion(request, record, tx, policy);
  const nonce = tx.nonce.toLowerCase();
  if (!receipt && tx.blockHash == null && tx.blockNumber == null) return { state: 'pending', hash, nonce };
  if (!block) throw new Error('The candidate has no canonical receipt. Check its status in your wallet.');
  const corroborated = policy ? { descendant } : {};
  if (!matchesIntent(tx, record, intent)) {
    if (!await isCanonicalCancellation(policy?.agree ?? request, record, receipt, block)) {
      throw new Error('The candidate could not be verified as a cancellation. The operation remains unresolved.');
    }
    return { state: 'transactionCancelled', hash, receipt, block, nonce, ...corroborated };
  }
  return { state: receipt.status === '0x1' ? 'success' : 'reverted', hash, receipt, block, nonce, ...corroborated };
}

async function readInclusion(request, record, tx, policy, foundBlock) {
  if (policy) {
    if (!foundBlock && tx.blockHash == null && tx.blockNumber == null) return { receipt: null, block: null };
    return policy.inclusion(tx, foundBlock);
  }
  const receipt = await request('eth_getTransactionReceipt', [tx.hash.toLowerCase()]);
  return { receipt, block: await canonicalReceipt(request, record, tx, receipt, foundBlock) };
}

function verifiedNonce(intent, policy) {
  if (policy) return intent.hash && QUANTITY.test(intent.submittedNonce) ? intent.submittedNonce : undefined;
  // The legacy flag is only set after checking the original wallet hash against the stored nonce.
  return intent.hash ? intent.submittedNonce ?? (intent.nonceVerified === true ? intent.nonce : undefined) : undefined;
}

export async function recoverOperation(budget, record, intent, candidateHash, inspect) {
  if (record.chainId === GENESIS_CHAIN) return recoverGenesis(budget, record, intent, candidateHash, inspect);
  if (record.chainId !== '0x7a69') throw new Error('Unsupported transaction recovery chain.');
  return recover(budget, record, intent, candidateHash);
}

async function recover(budget, record, intent, candidateHash, policy) {
  if (candidateHash === undefined) return findTransaction(budget, record, intent, policy);

  const request = policy?.request ?? budget.request;
  const submittedNonce = verifiedNonce(intent, policy);
  const original = candidateHash === intent.hash;
  const result = await checkCandidate(request, record, { ...intent, hash: candidateHash, nonce: submittedNonce },
    !original && submittedNonce !== undefined, policy);
  // A different hash can settle only through a previously verified nonce for the original wallet request.
  if (result.state === 'pending') result.reviewState = 'candidatePending';
  else if (!original && submittedNonce === undefined) {
    result.reviewState = result.state === 'success' ? 'candidateConfirmed' : 'candidateReverted';
  }
  if (original) {
    result.submittedNonce = policy && result.state === 'pending' ? await policy.pendingNonce(intent, result.nonce) : result.nonce;
  }
  return result;
}

export function recoverTransaction(budget, record, intent) {
  return recoverOperation(budget, record, intent);
}

async function findTransaction(budget, record, intent, policy) {
  const request = policy?.request ?? budget.request;
  const { hash } = intent;
  const anchor = policy?.anchor ?? await verifyRecoveryAnchor(request, record);
  let submittedNonce = verifiedNonce(intent, policy);
  const original = await readMatchingTransaction(request, record, intent, submittedNonce);
  if (original) {
    const included = await readInclusion(request, record, original, policy);
    if (included.block) return { state: included.receipt.status === '0x1' ? 'success' : 'reverted', hash,
      ...included, submittedNonce: original.nonce.toLowerCase() };
    if (!included.receipt && original.blockHash == null && original.blockNumber == null) {
      submittedNonce = policy ? (submittedNonce ?? await policy.pendingNonce(intent, original.nonce)) : original.nonce.toLowerCase();
    }
  }

  const pending = { state: original ? 'pending' : 'unknown', hash, submittedNonce };
  if (submittedNonce === undefined) return { ...pending,
    detail: 'Check the original transaction in your wallet. Its submitted nonce could not be verified.' };

  try {
    return await scanReplacements(budget, record, intent, anchor, pending, policy);
  } catch (error) {
    if (policy) return { ...pending, submittedNonce: verifiedNonce(intent, policy),
      detail: error instanceof RecoveryBudgetError ? error.message
        : 'Genesis replacement search could not be corroborated. Check pending status again.' };
    return { ...pending, detail: 'Historical replacement search paused. Canonical history could not be verified; check pending status again.' };
  }
}

function matchesCursor(cursor, hash, nonce, anchor) {
  return cursor?.hash === hash && cursor?.nonce === nonce && typeof cursor.blockNumber === 'string'
    && QUANTITY.test(cursor.blockNumber) && typeof cursor.blockHash === 'string' && HASH.test(cursor.blockHash)
    && BigInt(cursor.blockNumber) >= BigInt(anchor.number);
}

export function replacementProgress(record, result) {
  const cursor = result.replacementCursor;
  return cursor && JSON.stringify(cursor) !== JSON.stringify(record.replacementCursor) ? { replacementCursor: cursor } : null;
}

async function scanReplacements(budget, record, intent, anchor, pending, policy) {
  // Discovery uses a shorter deadline. The request reserve also covers
  // rechecking the discovery head and anchor if it finds a candidate.
  const scan = budget.startHistoricalScan(policy ? GENESIS_SETTLEMENT_RESERVE + 2 + policy.inspectionReads : 0);
  const request = policy ? (method, params) => scan.read(signal => policy.client(method, params, { signal })) : scan.request;
  const verify = policy?.request ?? budget.request;
  const { hash, submittedNonce } = pending;
  const head = await request('eth_getBlockByNumber', ['latest', false]);
  if (!HASH.test(head?.hash) || !QUANTITY.test(head?.number)) throw new Error('Canonical recovery head unavailable.');
  const height = BigInt(head.number);
  if (height < BigInt(anchor.number)) throw new Error('Recovery head is behind the saved anchor.');
  const blockRef = { blockHash: head.hash, requireCanonical: true };
  const count = await request('eth_getTransactionCount', [record.account, blockRef]);
  if (!QUANTITY.test(count)) throw new Error('Invalid mined nonce response.');
  if (BigInt(count) <= BigInt(submittedNonce)) return pending;

  let number = BigInt(anchor.number);
  let previous;
  const saved = intent.replacementCursor;
  // Older Genesis cursors may have skipped blocks based on one provider's list.
  if ((!policy || saved?.version === GENESIS_CURSOR_VERSION) && matchesCursor(saved, hash, submittedNonce, anchor)) {
    if (BigInt(saved.blockNumber) > height) throw new Error('Recovery head is behind the saved cursor.');
    const block = await request('eth_getBlockByNumber', [saved.blockNumber, false]);
    if (!sameQuantity(block?.number, saved.blockNumber) || !HASH.test(block.hash)) throw new Error('Recovery cursor block unavailable.');
    if (block.hash.toLowerCase() === saved.blockHash.toLowerCase()) {
      previous = block;
      number = BigInt(block.number) + 1n;
    }
  }

  const limit = number + SEARCH_BLOCKS;
  let scanned;
  let paused = false;
  let budgetDetail = '';
  try {
    for (; number <= height && number < limit; number++) {
      const tag = '0x' + number.toString(16);
      const block = await request('eth_getBlockByNumber', [tag, true]);
      if (!sameQuantity(block?.number, tag) || !HASH.test(block.hash)
        || (!previous && block.hash.toLowerCase() !== anchor.hash.toLowerCase())
        || (previous && block.parentHash?.toLowerCase() !== previous.hash.toLowerCase())
        || (number === height && block.hash.toLowerCase() !== head.hash.toLowerCase())
        || !Array.isArray(block.transactions) || block.transactions.some(tx => !HASH.test(tx?.hash)
          || !/^0x[0-9a-f]{40}$/i.test(tx.from) || !QUANTITY.test(tx.nonce))) {
        throw new Error('Canonical recovery block unavailable.');
      }
      const candidates = block.transactions.filter(tx => tx.from?.toLowerCase() === record.account
        && sameQuantity(tx.nonce, submittedNonce));
      if (candidates.length > 1) return { ...pending, detail: 'Conflicting transactions at the verified nonce. Recovery is unresolved.' };
      const [tx] = candidates;
      if (tx) {
        if (!matchesSender(tx, record) || !sameQuantity(tx.blockNumber, block.number)) throw new Error('Invalid replacement transaction.');
        const exact = matchesIntent(tx, record, intent);
        const selfSend = tx.hash.toLowerCase() !== hash && isSelfSend(tx, record);
        if (!exact && !selfSend) return { ...pending, detail: 'An unrecognized transaction used the verified nonce. Recovery is unresolved.' };
        const included = await readInclusion(request, record, tx, policy, block);
        if (!included.block) throw new Error('Replacement receipt unavailable.');
        const { receipt } = included;
        if (!exact && !await isCanonicalCancellation(policy?.agree ?? request, record, receipt, included.block)) {
          return { ...pending, detail: 'The same-nonce transaction could not be verified as a cancellation. Recovery is unresolved.' };
        }
        await verifyBlock(policy ? verify : request, head.number, head.hash);
        await verifyRecoveryAnchor(policy ? verify : request, record);
        const state = exact ? (receipt.status === '0x1' ? 'success' : 'reverted') : 'transactionCancelled';
        return { state, hash: tx.hash.toLowerCase(), ...included, submittedNonce };
      }
      // Compare the fields used to rule out a replacement before checkpointing.
      if (policy) {
        const other = await scan.read(signal => policy.witness('eth_getBlockByNumber', [tag, true], { signal }));
        if (!sameQuantity(other?.number, tag) || other.hash?.toLowerCase() !== block.hash.toLowerCase()
          || !Array.isArray(other.transactions) || other.transactions.length !== block.transactions.length
          || block.transactions.some((tx, index) => {
            const witness = other.transactions[index];
            return witness?.hash?.toLowerCase() !== tx.hash.toLowerCase()
              || witness.from?.toLowerCase() !== tx.from.toLowerCase() || !sameQuantity(witness.nonce, tx.nonce);
          })) {
          throw new Error('Genesis RPCs disagree on the historical transaction list.');
        }
      }
      previous = scanned = block;
      if (!scan.canContinue()) break;
    }
  } catch (error) {
    if (!scanned) {
      if (error instanceof RecoveryBudgetError) throw error;
      throw new Error('No historical block could be verified.');
    }
    if (error instanceof RecoveryBudgetError) budgetDetail = ' ' + error.message;
    paused = true;
  }

  if (scanned) {
    // A failed or timed-out read leaves a gap. Only checkpoint the contiguous
    // prefix before it, after independently rechecking the numbered headers.
    await Promise.all([
      verifyRecoveryAnchor(verify, record),
      verifyBlock(verify, head.number, head.hash),
      ...(scanned.number === head.number ? [] : [verifyBlock(verify, scanned.number, scanned.hash)])
    ]);
  }
  const replacementCursor = { hash, nonce: submittedNonce, blockNumber: previous.number, blockHash: previous.hash.toLowerCase(),
    ...(policy ? { version: GENESIS_CURSOR_VERSION } : {}) };
  const reached = BigInt(previous.number);
  return { ...pending, replacementCursor,
    detail: (paused ? 'Historical replacement search paused after verifying through block '
      : 'Historical replacement search verified through block ') + reached + ' of ' + height
      + '. No verified replacement found yet; the operation remains unresolved.' + budgetDetail };
}

export function assertGenesisRecoveryDeployment({ chainId, contract, deploymentTxHash }) {
  const deployment = genesisRegistry.deployment;
  if (!sameQuantity(chainId, genesisRegistry.chainId) || typeof deployment?.address !== 'string'
    || !/^0x[0-9a-f]{40}$/i.test(deployment.address) || /^0x0{40}$/i.test(deployment.address)
    || !HASH.test(deployment.deploymentTxHash) || !HASH.test(deployment.runtimeCodeSha256)
    || /^0x0{64}$/i.test(deployment.deploymentTxHash) || /^0x0{64}$/i.test(deployment.runtimeCodeSha256)
    || typeof contract !== 'string' || contract.toLowerCase() !== deployment.address.toLowerCase()
    || typeof deploymentTxHash !== 'string' || deploymentTxHash.toLowerCase() !== deployment.deploymentTxHash.toLowerCase()) {
    throw new Error('Genesis recovery requires the configured registry deployment identity.');
  }
  return deployment;
}

export function createGenesisRecoveryReader(budget) {
  const clients = createGenesisSettlementClients();
  const requests = clients.map(client => (method, params, includeRevertData = false) =>
    budget.read(1, signal => client(method, params, { signal, includeRevertData })));
  const onBoth = check => Promise.all(requests.map(check));

  function pair(reserve = 0) {
    function readBoth(method, params, includeRevertData = false) {
      budget.requireReads(2 + reserve);
      return onBoth(async read => {
        try {
          return { result: await read(method, params, includeRevertData) };
        } catch (error) {
          const data = typeof error.data === 'string' ? error.data : error.data?.data;
          if (method !== 'eth_call' || !includeRevertData || !Number.isSafeInteger(error.code)
            || typeof data !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(data)) throw error;
          return { revert: data.toLowerCase(), code: error.code };
        }
      });
    }
    async function request(method, params, includeRevertData) {
      const [left, right] = await readBoth(method, params, includeRevertData);
      const comparable = response => {
        if (method === 'eth_getBlockByNumber' && response.result) {
          const { number, hash, parentHash, timestamp } = response.result;
          return { number, hash, parentHash, timestamp };
        }
        return typeof response.result === 'string' ? response.result.toLowerCase() : response;
      };
      if (JSON.stringify(comparable(left)) !== JSON.stringify(comparable(right))) {
        throw new Error('Genesis RPCs disagree on the requested recovery evidence.');
      }
      if (left.revert) throw Object.assign(new Error('Corroborated Genesis call revert.'), { data: left.revert, code: left.code });
      return typeof left.result === 'string' ? left.result.toLowerCase() : left.result;
    }
    return { request, readBoth };
  }
  return { clients, requests, onBoth, pair };
}

async function recoverGenesis(budget, record, intent, candidateHash, inspect) {
  const deployment = assertGenesisRecoveryDeployment(record);
  if (intent.hash != null && normalizeCandidateHash(intent.hash) !== intent.hash) throw new Error('Invalid saved wallet hash.');
  if (candidateHash !== undefined) candidateHash = normalizeCandidateHash(candidateHash);
  const { getWalletSession } = await import('./wallet.js');
  const session = getWalletSession();
  function assertSession() {
    if (getWalletSession() !== session || typeof session?.provider?.request !== 'function'
      || session.chainId !== GENESIS_CHAIN || !/^0x[0-9a-f]{40}$/.test(record.account)
      || session.account?.toLowerCase() !== record.account) {
      throw new Error('Wallet session changed. Check pending status again.');
    }
  }
  assertSession();

  const { clients: [primary, witness], requests: [request, corroborate], onBoth, pair } = createGenesisRecoveryReader(budget);
  const anchors = [record];
  for (const anchor of [record.reveal?.anchor, record.commitAnchor]) {
    if (anchor && !anchors.some(saved => saved.anchorBlockNumber === anchor.anchorBlockNumber
      && saved.anchorBlockHash === anchor.anchorBlockHash)) anchors.push(anchor);
  }
  const checkAnchors = () => onBoth(read => Promise.all(anchors.map(anchor => verifyRecoveryAnchor(read, anchor))));
  const { request: agree } = pair();

  async function checkRuntime(blockHash) {
    const { verifyRegistryRuntime } = await import('./registry.js');
    const code = await agree('eth_getCode', [record.contract, { blockHash, requireCanonical: true }]);
    await verifyRegistryRuntime(code, deployment.runtimeCodeSha256, 'Genesis RPCs');
  }

  const policy = {
    client: primary,
    witness,
    inspectionReads: inspect?.reads ?? 0,
    request,
    agree,
    async pendingNonce(savedIntent, nonce) {
      const tx = await readMatchingTransaction(corroborate, record, savedIntent, nonce).catch(error => {
        if (error instanceof RecoveryBudgetError) throw error;
        return null;
      });
      if (!tx || tx.blockHash != null || tx.blockNumber != null) {
        throw new Error('Genesis RPCs did not corroborate the original pending transaction.');
      }
      await checkRuntime(policy.anchor.hash);
      return nonce.toLowerCase();
    },
    async inclusion(tx, discoveredBlock) {
      if (!QUANTITY.test(tx.blockNumber) || anchors.some(anchor => BigInt(tx.blockNumber) < BigInt(anchor.anchorBlockNumber))
        || !HASH.test(tx.blockHash) || (discoveredBlock && tx.blockHash.toLowerCase() !== discoveredBlock.hash.toLowerCase())) {
        throw new Error('Genesis receipt block does not match the discovered transaction.');
      }
      const mandatoryReads = GENESIS_EVIDENCE_READS + 2 + 4 + 2 * anchors.length
        + (isSelfSend(tx, record) ? 2 : 0) + (discoveredBlock ? 2 : 0) + policy.inspectionReads;
      budget.requireReads(mandatoryReads);
      // The shared budget caps the verifier at the attempt's original deadline.
      const evidence = await readGenesisSettlementEvidence({ height: tx.blockNumber, transactionHash: tx.hash,
        budget, timeoutMs: GENESIS_RECOVERY_LIMIT });
      if (evidence.status !== 'agreement') {
        budget.requireReads(0);
        throw new Error('Genesis settlement evidence is incomplete or conflicting.');
      }
      const { transaction, receipt, block, descendant } = evidence.providers[0];
      for (const field of ['hash', 'chainId', 'from', 'to', 'nonce', 'input', 'value', 'blockHash', 'blockNumber', 'transactionIndex']) {
        if (transaction[field] !== tx[field]?.toLowerCase()) {
          throw new Error('Corroborated Genesis transaction differs from the discovered transaction.');
        }
      }
      await checkRuntime(block.hash);
      const { transactionHash, blockHash, blockNumber, transactionIndex } = receipt;
      const logs = receipt.logs.map(log => ({ ...log, transactionHash, blockHash, blockNumber, transactionIndex, removed: false }));
      return { receipt: { ...receipt, logs }, block, descendant };
    }
  };

  try {
    const chains = await onBoth(read => read('eth_chainId', []));
    if (!chains.every(chain => sameQuantity(chain, genesisRegistry.chainId))) throw new Error('Unexpected Genesis chain ID.');
    const [[anchor]] = await checkAnchors();
    policy.anchor = anchor;
    const result = await recover(budget, record, intent, candidateHash, policy);
    if (result.block && inspect) result.inspection = await inspect.check(result, pair(4 + 2 * anchors.length));
    if (result.block) {
      await onBoth(read => Promise.all([result.block, result.descendant].map(block => verifyBlock(read, block.number, block.hash))));
    }
    if (result.replacementCursor) {
      const { blockNumber, blockHash } = result.replacementCursor;
      await onBoth(read => verifyBlock(read, blockNumber, blockHash));
    }
    await checkAnchors();
    assertSession();
    return result;
  } catch (error) {
    assertSession();
    if (error instanceof TransactionIntentMismatchError) throw error;
    return { state: 'unknown', hash: intent.hash,
      detail: error instanceof RecoveryBudgetError ? error.message
        : 'Genesis recovery evidence could not be corroborated. Check pending status again.' };
  }
}
