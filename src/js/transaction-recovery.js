import { localRegistry } from './registry.local.js';

const HASH = /^0x[0-9a-f]{64}$/i;
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const SEARCH_BLOCKS = 12n;
const REQUEST_LIMIT = 56;
const TIME_LIMIT = 5000;
// Public RPCs can take over eight seconds for 12 block reads alone. Limit
// historical reads separately and leave time for canonical checks before saving.
const HISTORICAL_SCAN_LIMIT = 8500;
const HISTORICAL_RECOVERY_LIMIT = 12000;

export class TransactionIntentMismatchError extends Error {}

export function normalizeCandidateHash(hash) {
  if (typeof hash !== 'string' || hash.length !== 66 || !HASH.test(hash)) {
    throw new Error('Enter a transaction hash with 0x followed by 64 hexadecimal digits.');
  }
  return hash.toLowerCase();
}

export function createRecoveryBudget(rpc) {
  const startedAt = performance.now();
  let deadline = startedAt + TIME_LIMIT;
  let remaining = REQUEST_LIMIT;
  // Fixed-size snapshot and context reads reserve their RPC count as a group.
  // Only read operations may run through this budget.
  async function read(count, action, limit = deadline) {
    const error = new Error('Recovery search budget reached. Check pending status again.');
    const time = limit - performance.now();
    if (time <= 0 || count > remaining) throw error;
    remaining -= count;
    let timer;
    try {
      const result = await Promise.race([
        new Promise((_, reject) => { timer = setTimeout(() => reject(error), time); }),
        action()
      ]);
      if (performance.now() >= limit) throw error;
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
  function startHistoricalScan() {
    deadline = startedAt + HISTORICAL_RECOVERY_LIMIT;
    const scanDeadline = startedAt + HISTORICAL_SCAN_LIMIT;
    let slowestRead = 0;
    return {
      async request(...args) {
        const started = performance.now();
        const result = await read(1, () => rpc(...args), scanDeadline);
        slowestRead = Math.max(slowestRead, performance.now() - started);
        return result;
      },
      canContinue: () => scanDeadline - performance.now() > slowestRead
    };
  }
  return { read, request: (...args) => read(1, () => rpc(...args)), startHistoricalScan };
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

export async function verifyTransactionCandidate(request, record, intent, allowCancellation = false) {
  // A candidate lookup establishes chain facts about this hash, without binding it to a wallet request.
  await verifyRecoveryAnchor(request, record);
  const tx = await readMatchingTransaction(request, record, intent, intent.nonce, allowCancellation);
  if (!tx) throw new Error('Transaction hash was not found on Local Anvil. Check the hash in your wallet.');
  const { hash } = intent;
  const receipt = await request('eth_getTransactionReceipt', [hash]);
  const nonce = tx.nonce.toLowerCase();
  if (!receipt && tx.blockHash == null && tx.blockNumber == null) return { state: 'pending', hash, nonce };
  const block = await canonicalReceipt(request, record, tx, receipt);
  if (!block) throw new Error('The candidate has no canonical receipt. Check its status in your wallet.');
  if (!matchesIntent(tx, record, intent)) {
    if (!await isCanonicalCancellation(request, record, receipt, block)) {
      throw new Error('The candidate could not be verified as a cancellation. The operation remains unresolved.');
    }
    return { state: 'transactionCancelled', hash, receipt, block, nonce };
  }
  return { state: receipt.status === '0x1' ? 'success' : 'reverted', hash, receipt, block, nonce };
}

function verifiedNonce(intent) {
  // The legacy flag is only set after checking the original wallet hash against the stored nonce.
  return intent.hash ? intent.submittedNonce ?? (intent.nonceVerified === true ? intent.nonce : undefined) : undefined;
}

export async function recoverOperation(budget, record, intent, candidateHash) {
  if (candidateHash === undefined) return recoverTransaction(budget, record, intent);

  const { request } = budget;
  const submittedNonce = verifiedNonce(intent);
  const original = candidateHash === intent.hash;
  const result = await verifyTransactionCandidate(request, record, { ...intent, hash: candidateHash, nonce: submittedNonce },
    !original && submittedNonce !== undefined);
  // A different hash can settle only through a previously verified nonce for the original wallet request.
  if (result.state === 'pending') result.reviewState = 'candidatePending';
  else if (!original && submittedNonce === undefined) {
    result.reviewState = result.state === 'success' ? 'candidateConfirmed' : 'candidateReverted';
  }
  if (original) result.submittedNonce = result.nonce;
  return result;
}

export async function recoverTransaction(budget, record, intent) {
  const { request } = budget;
  const { hash } = intent;
  const anchor = await verifyRecoveryAnchor(request, record);
  let submittedNonce = verifiedNonce(intent);
  const original = await readMatchingTransaction(request, record, intent, submittedNonce);
  if (original) {
    const receipt = await request('eth_getTransactionReceipt', [hash]);
    const block = await canonicalReceipt(request, record, original, receipt);
    if (block) return { state: receipt.status === '0x1' ? 'success' : 'reverted', hash, receipt, block,
      submittedNonce: original.nonce.toLowerCase() };
    if (!receipt && original.blockHash == null && original.blockNumber == null) {
      submittedNonce = original.nonce.toLowerCase();
    }
  }

  const pending = { state: original ? 'pending' : 'unknown', hash, submittedNonce };
  if (submittedNonce === undefined) return { ...pending,
    detail: 'Check the original transaction in your wallet. Its submitted nonce could not be verified.' };

  try {
    return await scanReplacements(budget, record, intent, anchor, pending);
  } catch {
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

async function scanReplacements(budget, record, intent, anchor, pending) {
  const { request, canContinue } = budget.startHistoricalScan();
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
  if (matchesCursor(saved, hash, submittedNonce, anchor)) {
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
        const receipt = await request('eth_getTransactionReceipt', [tx.hash]);
        if (!await canonicalReceipt(request, record, tx, receipt, block)) throw new Error('Replacement receipt unavailable.');
        if (!exact && !await isCanonicalCancellation(request, record, receipt, block)) {
          return { ...pending, detail: 'The same-nonce transaction could not be verified as a cancellation. Recovery is unresolved.' };
        }
        await verifyBlock(request, head.number, head.hash);
        await verifyRecoveryAnchor(request, record);
        const state = exact ? (receipt.status === '0x1' ? 'success' : 'reverted') : 'transactionCancelled';
        return { state, hash: tx.hash.toLowerCase(), receipt, block, submittedNonce };
      }
      previous = scanned = block;
      if (!canContinue()) break;
    }
  } catch {
    if (!scanned) throw new Error('No historical block could be verified.');
    paused = true;
  }

  if (scanned) {
    // A failed or timed-out read leaves a gap. Only checkpoint the contiguous
    // prefix before it, after independently rechecking the numbered headers.
    const verify = budget.request;
    await Promise.all([
      verifyRecoveryAnchor(verify, record),
      verifyBlock(verify, head.number, head.hash),
      ...(scanned.number === head.number ? [] : [verifyBlock(verify, scanned.number, scanned.hash)])
    ]);
  }
  const replacementCursor = { hash, nonce: submittedNonce, blockNumber: previous.number, blockHash: previous.hash.toLowerCase() };
  const reached = BigInt(previous.number);
  return { ...pending, replacementCursor,
    detail: (paused ? 'Historical replacement search paused after verifying through block '
      : 'Historical replacement search verified through block ') + reached + ' of ' + height
      + '. No verified replacement found yet; the operation remains unresolved.' };
}
