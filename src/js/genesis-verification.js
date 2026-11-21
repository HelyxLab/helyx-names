const expectedChainId = '0x1d';

const hash = value => hex(value, /^0x[0-9a-f]{64}$/i);
const address = value => hex(value, /^0x[0-9a-f]{40}$/i);
const bytes = value => hex(value, /^0x(?:[0-9a-f]{2})*$/i);

function hex(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Invalid hex value.');
  return value.toLowerCase();
}

function quantity(value) {
  return '0x' + BigInt(hex(value, /^0x[0-9a-f]{1,64}$/i)).toString(16);
}

function normalizeHeight(value) {
  if ((typeof value === 'bigint' || Number.isSafeInteger(value)) && value >= 0) {
    value = '0x' + value.toString(16);
  }
  return quantity(value);
}

function normalizeBlock(value) {
  if (!Array.isArray(value.transactions)) throw new Error('Invalid transaction list.');
  const transactions = Array.from(value.transactions, hash);
  if (new Set(transactions).size !== transactions.length) throw new Error('Duplicate transaction hashes.');
  return {
    number: quantity(value.number), hash: hash(value.hash), parentHash: hash(value.parentHash),
    timestamp: quantity(value.timestamp), transactions
  };
}

function normalizeTransaction(value, hashField = 'hash') {
  return {
    hash: hash(value[hashField]), blockHash: hash(value.blockHash), blockNumber: quantity(value.blockNumber),
    transactionIndex: quantity(value.transactionIndex), from: address(value.from),
    to: value.to === null ? null : address(value.to)
  };
}

function normalizeReceipt(value) {
  const transaction = normalizeTransaction(value, 'transactionHash');
  const status = quantity(value.status);
  if (status !== '0x0' && status !== '0x1') throw new Error('Invalid receipt status.');
  const contractAddress = value.contractAddress === null ? null : address(value.contractAddress);
  const expectsContractAddress = transaction.to === null && status === '0x1';
  if (expectsContractAddress !== (contractAddress !== null)) {
    throw new Error('Invalid receipt contract address.');
  }
  let previousIndex = -1n;
  if (!Array.isArray(value.logs)) throw new Error('Invalid receipt logs.');
  const logs = Array.from(value.logs, log => {
    const logIndex = quantity(log.logIndex);
    if (log.removed !== false || BigInt(logIndex) <= previousIndex || !Array.isArray(log.topics) || log.topics.length > 4
      || hash(log.transactionHash) !== transaction.hash || hash(log.blockHash) !== transaction.blockHash
      || quantity(log.blockNumber) !== transaction.blockNumber || quantity(log.transactionIndex) !== transaction.transactionIndex) {
      throw new Error('Invalid receipt log.');
    }
    previousIndex = BigInt(logIndex);
    return { logIndex, address: address(log.address), topics: Array.from(log.topics, hash), data: bytes(log.data) };
  });
  const { hash: transactionHash, ...position } = transaction;
  return { transactionHash, ...position, status, contractAddress, logs };
}

class EvidenceIssue extends Error {
  constructor(status, reason, method) {
    super(reason);
    this.evidence = { status, reason, method };
  }
}

async function inspect(client, height, transactionHash, timeoutMs) {
  const evidence = {};
  const controller = new AbortController();
  let timer, method;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new EvidenceIssue('unavailable', 'timeout', method));
      controller.abort();
    }, timeoutMs);
  });

  async function read(name, params, normalize) {
    method = name;
    let value;
    try {
      value = await Promise.race([deadline, client(name, params, { signal: controller.signal })]);
    } catch (error) {
      if (error instanceof EvidenceIssue) throw error;
      throw new EvidenceIssue('unavailable', 'rpc-error', name);
    }
    if (value === null) throw new EvidenceIssue('inconclusive', 'missing-data', name);
    try {
      return normalize(value);
    } catch {
      throw new EvidenceIssue('inconclusive', 'malformed-data', name);
    }
  }

  try {
    evidence.chainId = await read('eth_chainId', [], quantity);
    if (evidence.chainId !== expectedChainId) throw new EvidenceIssue('disagreement', 'wrong-chain', method);
    evidence.head = await read('eth_blockNumber', [], quantity);
    if (BigInt(evidence.head) < BigInt(height)) throw new EvidenceIssue('lag', 'head-below-height', method);
    const block = await read('eth_getBlockByNumber', [height, false], normalizeBlock);
    if (block.number !== height) throw new EvidenceIssue('inconclusive', 'wrong-height', method);
    evidence.block = block;
    if (transactionHash === undefined) return evidence;

    const index = block.transactions.indexOf(transactionHash);
    if (index === -1) throw new EvidenceIssue('inconclusive', 'missing-membership', method);
    const tx = await read('eth_getTransactionByHash', [transactionHash], normalizeTransaction);
    if (tx.hash !== transactionHash || tx.blockHash !== block.hash || tx.blockNumber !== height
      || BigInt(tx.transactionIndex) !== BigInt(index)) {
      throw new EvidenceIssue('inconclusive', 'transaction-location-mismatch', method);
    }
    evidence.transaction = tx;
    const receipt = await read('eth_getTransactionReceipt', [transactionHash], normalizeReceipt);
    if (receipt.transactionHash !== tx.hash || receipt.blockHash !== tx.blockHash || receipt.blockNumber !== tx.blockNumber
      || receipt.transactionIndex !== tx.transactionIndex || receipt.from !== tx.from || receipt.to !== tx.to) {
      throw new EvidenceIssue('inconclusive', 'receipt-transaction-mismatch', method);
    }
    evidence.receipt = receipt;
  } catch (error) {
    if (!(error instanceof EvidenceIssue)) throw error;
    evidence.issue = error.evidence;
  } finally {
    clearTimeout(timer);
  }
  return evidence;
}

/**
 * Compare provider-reported evidence for a pinned Genesis EVM height.
 * Each client is a function (method, params, { signal }) returning the JSON-RPC
 * result or rejecting on a transport or RPC error. The timeout covers all reads
 * for each provider. The result includes normalized evidence and any issue for
 * each provider, in input order. Agreement describes only the compared fields.
 * The comparison does not authenticate consensus or execution.
 */
export async function compareGenesisRpc({ clients, height, transactionHash, timeoutMs = 5000 }) {
  if (!Array.isArray(clients) || clients.length !== 2 || typeof clients[0] !== 'function' || typeof clients[1] !== 'function') {
    throw new TypeError('Supply two Genesis RPC clients.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) {
    throw new RangeError('The RPC timeout must be between 1 and 30000 ms.');
  }
  height = normalizeHeight(height);
  if (transactionHash !== undefined) transactionHash = hash(transactionHash);

  const providers = await Promise.all(clients.map(client => inspect(client, height, transactionHash, timeoutMs)));
  const result = { height, ...(transactionHash !== undefined && { transactionHash }), providers };
  for (const field of ['block', 'transaction', 'receipt']) {
    const [left, right] = providers.map(provider => provider[field]);
    if (left && right && JSON.stringify(left) !== JSON.stringify(right)) {
      return { ...result, status: 'disagreement', reason: field + '-mismatch' };
    }
  }
  for (const status of ['disagreement', 'unavailable', 'inconclusive', 'lag']) {
    const issue = providers.find(provider => provider.issue?.status === status)?.issue;
    if (issue) return { ...result, status, reason: issue.reason };
  }
  return { ...result, status: 'agreement' };
}
