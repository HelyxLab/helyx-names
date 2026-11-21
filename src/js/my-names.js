import { TRANSFER_LOG_RANGE } from './registry.js';

const LOG_PAGES = 4;
const OWNER_CHECKS = 24;
const DETAIL_PAGE = 6;
const GRACE = 30n * 86400n;

function anchorOf(snapshot) {
  return { blockNumber: snapshot.blockNumber, blockHash: snapshot.blockHash };
}

async function requireCanonical(registry, anchor) {
  if (!await registry.isCanonical(anchor)) throw new Error('The registry snapshot changed. Refresh My Names to restart.');
}

function newProgress(key, target, balance, previous, resume) {
  if (resume && previous.balance === balance) return { ...previous, owned: new Set(previous.owned),
    seen: new Set(previous.seen), queued: [...previous.queued], details: new Map(previous.details), issue: '' };
  const queued = previous ? [...previous.owned] : [];
  return { key, target, balance, seen: new Set(queued), queued, owned: new Set(), details: new Map(),
    nextBlock: target.blockNumber, range: TRANSFER_LOG_RANGE, issue: '' };
}

async function discover(registry, snapshot, deployment, state, account, deadline, signal) {
  let logPages = 0;
  let ownerChecks = 0;
  let rangeRetries = 0;
  while (BigInt(state.owned.size) < state.balance && performance.now() < deadline) {
    signal?.throwIfAborted();
    if (state.queued.length) {
      if (ownerChecks >= OWNER_CHECKS) break;
      const group = state.queued.slice(0, Math.min(4, OWNER_CHECKS - ownerChecks));
      const owners = await Promise.allSettled(group.map(id => snapshot.ownerOf(id)));
      ownerChecks += group.length;
      state.queued.splice(0, group.length);
      for (let index = 0; index < group.length; index++) {
        const result = owners[index];
        if (result.status === 'rejected') state.queued.push(group[index]);
        else if (result.value === account) state.owned.add(group[index]);
      }
      if (owners.some(result => result.status === 'rejected')) {
        state.issue = 'Some ownership reads failed. Continue to retry.';
        break;
      }
      continue;
    }
    if (state.nextBlock < deployment.blockNumber || logPages >= LOG_PAGES) break;
    const lower = state.nextBlock - state.range + 1n;
    const fromBlock = lower < deployment.blockNumber ? deployment.blockNumber : lower;
    logPages++;
    let ids;
    try {
      ids = await registry.incomingTransferIds(account, fromBlock, state.nextBlock);
    } catch (error) {
      signal?.throwIfAborted();
      const limited = error.status === 429 || error.status === 413 || error.code === -32005 || error.code === -32602;
      if (!limited || logPages >= LOG_PAGES || (error.status !== 429 && fromBlock === state.nextBlock)) {
        state.issue = 'Transfer history could not be read. Continue to retry.';
        break;
      }
      if (error.status !== 429) state.range = (state.nextBlock - fromBlock + 1n) / 2n;
      await new Promise(resolve => setTimeout(resolve, 150 * 2 ** rangeRetries++));
      continue;
    }
    await requireCanonical(registry, state.target);
    for (const id of ids) {
      if (!state.seen.has(id)) {
        state.seen.add(id);
        state.queued.push(id);
      }
    }
    state.nextBlock = fromBlock - 1n;
  }
}

async function loadDetails(snapshot, state, deadline, signal) {
  const unattempted = [...state.owned].filter(id => !state.details.has(id));
  const missing = unattempted.length ? unattempted : [...state.owned].filter(id => state.details.get(id) === null);
  for (const id of missing.slice(0, DETAIL_PAGE)) {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) break;
    try {
      const label = await snapshot.nameOf(id);
      const [reportedId, expiry, version, resolved] = await Promise.all([
        snapshot.idOf(label), snapshot.expiries(id), snapshot.registrationVersions(id), snapshot.resolve(label)
      ]);
      if (reportedId !== id) throw new Error('Name does not match its token ID.');
      const status = snapshot.timestamp <= expiry ? 'Active' : snapshot.timestamp <= expiry + GRACE
        ? 'In grace period' : 'Expired · available for re-registration';
      state.details.set(id, { id, label, expiry, version, resolved, status });
    } catch {
      signal?.throwIfAborted();
      state.details.set(id, null);
    }
  }
}

export async function readMyNames(registry, { account, deploymentTxHash, previous, resume = false, signal }) {
  const deadline = performance.now() + 6000;
  account = account.toLowerCase();
  const scope = registry.identity + ':' + account + ':' + deploymentTxHash;
  const cached = previous?.scope === scope && await registry.isCanonical(previous.target) ? previous : null;
  const snapshot = await registry.snapshot(resume && cached ? cached.target : undefined);
  const target = anchorOf(snapshot);
  const balance = await snapshot.balanceOf(account);
  if (balance === 0n) {
    await requireCanonical(registry, target);
    return { scope, target, balance, owned: new Set(), details: new Map(), complete: true };
  }

  let deployment;
  try {
    deployment = await registry.deploymentAnchor(deploymentTxHash);
    if (deployment.blockNumber > target.blockNumber) throw new Error();
  } catch {
    signal?.throwIfAborted();
    await requireCanonical(registry, target);
    return { target, balance, owned: new Set(), details: new Map(), complete: false, canContinue: false,
      issue: 'The creation receipt could not be verified. Check the registry deployment transaction hash and refresh.' };
  }

  const key = scope + ':' + deployment.blockHash;
  const sameDeployment = cached?.key === key ? cached : null;
  const sameSnapshot = resume && sameDeployment?.target.blockHash === target.blockHash;
  const state = newProgress(key, target, balance, sameDeployment, sameSnapshot);
  state.scope = scope;
  await discover(registry, snapshot, deployment, state, account, deadline, signal);
  if (BigInt(state.owned.size) > balance) throw new Error('Registry ownership responses disagree with the wallet balance.');
  await loadDetails(snapshot, state, deadline, signal);
  await requireCanonical(registry, target);
  signal?.throwIfAborted();

  state.complete = BigInt(state.owned.size) === balance;
  state.canContinue = !state.complete && (state.queued.length > 0 || state.nextBlock >= deployment.blockNumber);
  if (!state.complete && !state.canContinue) state.issue = 'The available Transfer history could not account for every name.';
  return state;
}
