const HASH = /^0x[0-9a-f]{64}$/i;
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const SEARCH_BLOCKS = 16n;
const REQUEST_LIMIT = 56;
const TIME_LIMIT = 5000;

export class TransactionIntentMismatchError extends Error {}

export function normalizeCandidateHash(hash) {
  if (typeof hash !== 'string' || hash.length !== 66 || !HASH.test(hash)) {
    throw new Error('Enter a transaction hash with 0x followed by 64 hexadecimal digits.');
  }
  return hash.toLowerCase();
}

export function createRecoveryBudget(rpc) {
  const deadline = performance.now() + TIME_LIMIT;
  let remaining = REQUEST_LIMIT;
  // Fixed-size snapshot and context reads reserve their RPC count as a group.
  // Only read operations may run through this budget.
  async function read(count, action) {
    const error = new Error('Recovery search budget reached. Check pending status again.');
    const time = deadline - performance.now();
    if (time <= 0 || count > remaining) throw error;
    remaining -= count;
    let timer;
    try {
      const result = await Promise.race([
        new Promise((_, reject) => { timer = setTimeout(() => reject(error), time); }),
        action()
      ]);
      if (performance.now() >= deadline) throw error;
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
  return { read, request: (...args) => read(1, () => rpc(...args)) };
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

async function canonicalReceipt(request, record, tx, receipt, foundBlock) {
  if (!receipt) return null;
  if (!tx || !HASH.test(receipt.blockHash) || !QUANTITY.test(receipt.blockNumber)
    || BigInt(receipt.blockNumber) < BigInt(record.anchorBlockNumber)
    || tx.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase()
    || receipt.transactionHash?.toLowerCase() !== tx.hash.toLowerCase()
    || receipt.from?.toLowerCase() !== tx.from.toLowerCase()
    || receipt.to?.toLowerCase() !== tx.to?.toLowerCase()
    || !['0x0', '0x1'].includes(receipt.status)) {
    throw new Error('Invalid transaction receipt. Check pending status again.');
  }
  if (foundBlock) {
    if (!sameQuantity(receipt.blockNumber, foundBlock.number) || receipt.blockHash.toLowerCase() !== foundBlock.hash.toLowerCase()) {
      throw new Error('Replacement receipt does not match the canonical block.');
    }
    return foundBlock;
  }
  const block = await request('eth_getBlockByNumber', [receipt.blockNumber, false]);
  if (!sameQuantity(block?.number, receipt.blockNumber) || !HASH.test(block.hash)) {
    throw new Error('Transaction receipt block unavailable.');
  }
  return block.hash.toLowerCase() === receipt.blockHash.toLowerCase() ? block : null;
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
  if (!sameQuantity(tx.blockNumber, block.number)) {
    throw new Error('Candidate transaction and receipt block numbers disagree. Check pending status again.');
  }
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

export async function recoverOperation(request, record, intent, candidateHash) {
  if (candidateHash === undefined) return recoverTransaction(request, record, intent);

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

export async function recoverTransaction(request, record, intent) {
  const { hash } = intent;
  await verifyRecoveryAnchor(request, record);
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

  const head = await request('eth_getBlockByNumber', ['latest', false]);
  if (!HASH.test(head?.hash) || !QUANTITY.test(head?.number)) throw new Error('Canonical recovery head unavailable.');
  const anchor = BigInt(record.anchorBlockNumber);
  const height = BigInt(head.number);
  if (height < anchor) throw new Error('Recovery head is behind the saved anchor.');
  const blockRef = { blockHash: head.hash, requireCanonical: true };
  const count = await request('eth_getTransactionCount', [record.account, blockRef]);
  if (!QUANTITY.test(count)) throw new Error('Invalid mined nonce response.');
  if (BigInt(count) <= BigInt(submittedNonce)) return pending;

  let expectedHash = head.hash;
  for (let number = height; number >= anchor && height - number < SEARCH_BLOCKS; number--) {
    const tag = '0x' + number.toString(16);
    const block = await request('eth_getBlockByNumber', [tag, true]);
    if (!sameQuantity(block?.number, tag) || block.hash?.toLowerCase() !== expectedHash.toLowerCase()
      || !Array.isArray(block.transactions) || block.transactions.some(tx => !HASH.test(tx?.hash))) {
      throw new Error('Canonical recovery block unavailable.');
    }
    const candidates = block.transactions.filter(tx => tx.from?.toLowerCase() === record.account
      && sameQuantity(tx.nonce, submittedNonce));
    if (candidates.length > 1) throw new Error('Conflicting transactions in recovery block.');
    const [tx] = candidates;
    if (tx) {
      if (!matchesSender(tx, record)) return pending;
      const exact = matchesIntent(tx, record, intent);
      const selfSend = tx.hash.toLowerCase() !== hash && isSelfSend(tx, record);
      if (!exact && !selfSend) return pending;
      const receipt = await request('eth_getTransactionReceipt', [tx.hash]);
      if (!await canonicalReceipt(request, record, tx, receipt, block)) return pending;
      if (!exact && !await isCanonicalCancellation(request, record, receipt, block)) return pending;
      await verifyBlock(request, head.number, head.hash);
      const state = exact ? (receipt.status === '0x1' ? 'success' : 'reverted') : 'transactionCancelled';
      return { state, hash: tx.hash.toLowerCase(), receipt, block, submittedNonce };
    }
    if (number === anchor) break;
    if (!HASH.test(block.parentHash)) throw new Error('Canonical recovery parent unavailable.');
    expectedHash = block.parentHash;
  }
  return pending;
}
