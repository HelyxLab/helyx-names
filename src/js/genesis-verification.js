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

async function readEvidence(client, name, params, normalize, { deadline, signal, budget }) {
  const request = () => {
    signal.throwIfAborted();
    return client(name, params, { signal });
  };
  let value;
  try {
    value = await Promise.race([deadline, budget ? budget.read(1, request) : request()]);
  } catch {
    throw new EvidenceIssue('unavailable', signal.aborted ? 'timeout' : 'rpc-error', name);
  }
  if (value === null) throw new EvidenceIssue('inconclusive', 'missing-data', name);
  try {
    return normalize(value);
  } catch {
    throw new EvidenceIssue('inconclusive', 'malformed-data', name);
  }
}

async function inspect(evidence, read, height, transactionHash, settlement) {
  const method = 'eth_getBlockByNumber';
  try {
    evidence.chainId = await read('eth_chainId', [], quantity);
    if (evidence.chainId !== expectedChainId) throw new EvidenceIssue('disagreement', 'wrong-chain', 'eth_chainId');
    evidence.head = await read('eth_blockNumber', [], quantity);
    if (BigInt(evidence.head) < BigInt(height)) throw new EvidenceIssue('lag', 'head-below-height', 'eth_blockNumber');
    const block = await read('eth_getBlockByNumber', [height, false], normalizeBlock);
    if (block.number !== height) throw new EvidenceIssue('inconclusive', 'wrong-height', method);
    evidence.block = block;
    if (transactionHash === undefined) return;

    const index = block.transactions.indexOf(transactionHash);
    if (index === -1) throw new EvidenceIssue('inconclusive', 'missing-membership', method);
    const tx = await read('eth_getTransactionByHash', [transactionHash], value => {
      const transaction = normalizeTransaction(value);
      if (!settlement) return transaction;
      return { ...transaction, chainId: quantity(value.chainId), nonce: quantity(value.nonce),
        input: bytes(value.input), value: quantity(value.value) };
    });
    if (settlement && tx.chainId !== expectedChainId) {
      throw new EvidenceIssue('disagreement', 'wrong-transaction-chain', 'eth_getTransactionByHash');
    }
    if (tx.hash !== transactionHash || tx.blockHash !== block.hash || tx.blockNumber !== height
      || BigInt(tx.transactionIndex) !== BigInt(index)) {
      throw new EvidenceIssue(settlement ? 'disagreement' : 'inconclusive',
        'transaction-location-mismatch', 'eth_getTransactionByHash');
    }
    evidence.transaction = tx;
    const receipt = await read('eth_getTransactionReceipt', [transactionHash], value => {
      const normalized = normalizeReceipt(value);
      if (!settlement) return normalized;
      if (normalized.status === '0x0' && normalized.logs.length) throw new Error('Reverted receipt has logs.');
      return { ...normalized, gasUsed: quantity(value.gasUsed) };
    });
    if (receipt.transactionHash !== tx.hash || receipt.blockHash !== tx.blockHash || receipt.blockNumber !== tx.blockNumber
      || receipt.transactionIndex !== tx.transactionIndex || receipt.from !== tx.from || receipt.to !== tx.to) {
      throw new EvidenceIssue(settlement ? 'disagreement' : 'inconclusive',
        'receipt-transaction-mismatch', 'eth_getTransactionReceipt');
    }
    evidence.receipt = receipt;
  } catch (error) {
    if (!(error instanceof EvidenceIssue)) throw error;
    evidence.issue = error.evidence;
  }
}

/**
 * Compare provider-reported evidence for a pinned Genesis EVM height.
 * Each client is a function (method, params, { signal }) returning the JSON-RPC
 * result or rejecting on a transport or RPC error. The timeout covers all reads
 * for each provider. The result includes normalized evidence and any issue for
 * each provider, in input order. Agreement describes only the compared fields.
 * The comparison does not authenticate consensus or execution.
 */
export async function compareGenesisRpc({ clients, height, transactionHash, timeoutMs }) {
  return compare({ clients, height, transactionHash, timeoutMs });
}

/**
 * Corroborate settlement evidence for a transaction at a numbered height.
 * The caller supplies one recovery budget (read(count, action)) for every RPC
 * read. Agreement is provider evidence, with operation validation left to the caller.
 */
export async function compareGenesisSettlement({ clients, height, transactionHash, timeoutMs, budget }) {
  if (!budget || typeof budget.read !== 'function') throw new TypeError('Supply a shared recovery budget.');
  if (Array.isArray(clients) && clients.length === 2 && clients[0] === clients[1]) throw new TypeError('Supply two distinct Genesis RPC clients.');
  return compare({ clients, height, transactionHash: hash(transactionHash), timeoutMs, budget });
}

async function compare({ clients, height, transactionHash, timeoutMs = 5000, budget }) {
  if (!Array.isArray(clients) || clients.length !== 2 || typeof clients[0] !== 'function' || typeof clients[1] !== 'function') {
    throw new TypeError('Supply two Genesis RPC clients.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) {
    throw new RangeError('The RPC timeout must be between 1 and 30000 ms.');
  }
  height = normalizeHeight(height);
  if (transactionHash !== undefined) transactionHash = hash(transactionHash);

  const childHeight = budget && normalizeHeight(BigInt(height) + 1n);
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Genesis verification deadline reached.'));
      controller.abort();
    }, timeoutMs);
  });
  const readers = clients.map(client => (name, params, normalize) =>
    readEvidence(client, name, params, normalize, { deadline, signal: controller.signal, budget }));
  const providers = clients.map(() => ({}));
  const result = { height, ...(transactionHash !== undefined && { transactionHash }), providers };

  try {
    await Promise.all(readers.map((read, index) => inspect(providers[index], read, height, transactionHash, Boolean(budget))));
    let outcome = comparisonResult(result);
    if (!budget || outcome.status !== 'agreement') return outcome;

    await readBlocks(readers, providers, childHeight, (provider, block, method) => {
      if (block.number !== childHeight) throw new EvidenceIssue('inconclusive', 'wrong-height', method);
      if (block.parentHash !== provider.block.hash || block.hash === provider.block.hash) {
        throw new EvidenceIssue('disagreement', 'unlinked-descendant', method);
      }
      provider.descendant = block;
    }, true);
    outcome = comparisonResult(result);
    if (outcome.status !== 'agreement') return outcome;

    for (const field of ['block', 'descendant']) {
      await readBlocks(readers, providers, providers[0][field].number, (provider, block, method) => {
        if (JSON.stringify(block) !== JSON.stringify(provider[field])) {
          throw new EvidenceIssue('disagreement', 'changed-block', method);
        }
      });
      outcome = comparisonResult(result);
      if (outcome.status !== 'agreement') return outcome;
    }
    return outcome;
  } finally {
    clearTimeout(timer);
    if (budget) controller.abort();
  }
}

async function readBlocks(readers, providers, height, validate, checkHead = false) {
  const method = 'eth_getBlockByNumber';
  await Promise.all(readers.map(async (read, index) => {
    const provider = providers[index];
    try {
      if (checkHead && BigInt(provider.head) < BigInt(height)) {
        throw new EvidenceIssue('lag', 'head-below-descendant', 'eth_blockNumber');
      }
      validate(provider, await read(method, [height, false], normalizeBlock), method);
    } catch (error) {
      if (!(error instanceof EvidenceIssue)) throw error;
      provider.issue = error.evidence;
    }
  }));
}

function comparisonResult(result) {
  const { providers } = result;
  for (const field of ['block', 'transaction', 'receipt', 'descendant']) {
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
