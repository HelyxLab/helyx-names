import { genesisTransactionMode, isGenesisTransactionSession, localRegistry, walletNetworkMode } from './registry.local.js';
import { genesisRegistry } from './registry.production.js';
import { createRegistry, normalizeName } from './registry.js';
import { getWalletSession, onWalletSessionChange } from './wallet.js';
import { clearPrimaryName, recoverPrimaryName, setPrimaryName } from './primary-name.js';
import { pendingOperationKey } from './transaction-coordination.js';

const messages = {
  none: '',
  success: 'Primary name update confirmed.',
  rejected: 'Wallet request declined.',
  pending: 'Primary name update pending confirmation.',
  unknown: 'Submission outcome unknown. Check your wallet and check status again.',
  finalityPending: 'Receipt found. Waiting for Local Anvil finality.',
  reverted: 'Primary name update reverted.',
  transactionCancelled: 'Primary name update cancelled in the wallet.'
};
const settled = ['none', 'success', 'rejected', 'reverted', 'transactionCancelled'];

export function bindPrimaryName() {
  const local = walletNetworkMode === 'local';
  const genesisMode = local ? null : genesisTransactionMode();
  if (local ? localRegistry.abiVersion !== '5.1' : !genesisMode || !genesisRegistry.deployment) return () => {};
  const paused = genesisMode === 'paused';
  const deployment = local ? localRegistry : genesisRegistry.deployment;
  const chainId = local ? '0x7a69' : '0x1d';
  // Keep the same number of checks while giving Genesis blocks and RPCs longer to catch up.
  const retryDelays = local ? [3000, 6000, 12000, 12000] : [15000, 15000, 30000, 30000];
  const panel = document.getElementById('primary-name');
  const value = document.getElementById('primary-name-value');
  const status = document.getElementById('primary-name-status');
  const form = document.getElementById('primary-name-form');
  const input = document.getElementById('primary-name-input');
  const set = document.getElementById('primary-name-set');
  const clear = document.getElementById('primary-name-clear');
  const check = document.getElementById('primary-name-check');
  let session, lookup, busy, verified, unresolved, primaryName;
  let recovery;
  let pageActive = true;

  function current(view) {
    return view && view === session && view.wallet === getWalletSession();
  }

  function render() {
    if (verified && primaryName) value.setAttribute('data-has-name', '');
    else value.removeAttribute('data-has-name');
    input.disabled = set.disabled = paused || !session || busy || !verified || unresolved;
    clear.disabled = set.disabled || !primaryName;
    check.disabled = !session || busy;
  }

  async function refreshName() {
    const view = session;
    if (!current(view)) return false;
    view.refreshPending = false;
    lookup?.abort();
    const request = new AbortController();
    lookup = request;
    verified = false;
    primaryName = undefined;
    value.textContent = 'Checking your primary name…';
    render();
    let deploymentVerified = false;
    try {
      const registry = await createRegistry({ address: deployment.address, abiVersion: '5.1',
        rpcUrl: local ? localRegistry.rpcUrl : genesisRegistry.rpcUrl,
        expectedChainId: local ? localRegistry.chainId : genesisRegistry.chainId, signal: request.signal });
      await registry.deploymentAnchor(deployment.deploymentTxHash);
      if (!current(view) || lookup !== request) return false;
      deploymentVerified = true;
      const name = await registry.reverseResolve(view.wallet.account);
      if (!current(view) || lookup !== request) return false;
      primaryName = name;
      value.textContent = name || 'No primary name selected.';
      verified = true;
      return true;
    } catch {
      if (!current(view) || lookup !== request) return false;
      value.textContent = deploymentVerified ? 'Could not read the primary name.'
        : local ? 'Could not verify the configured Anvil 5.1 registry.' : 'Could not verify the configured Genesis L1 registry.';
      return deploymentVerified;
    } finally {
      if (lookup === request) render();
    }
  }

  function cancelTimer(view) {
    clearTimeout(view?.timer);
    if (view) view.timer = undefined;
  }

  function scheduleCheck(view) {
    if (!current(view) || busy || view.retry === undefined || view.timer !== undefined) return;
    if (view.retry === retryDelays.length) {
      view.retry = undefined;
      status.textContent += ' Automatic checks stopped. Use Check Status to check again.';
      return;
    }
    if (document.visibilityState !== 'visible') return;
    view.timer = setTimeout(() => {
      view.timer = undefined;
      if (!current(view) || document.visibilityState !== 'visible') return;
      view.retry++;
      return run(recoverPrimaryName, 'automatic');
    }, retryDelays[view.retry]);
  }

  async function run(action, mode = 'submit') {
    const view = session;
    const checking = mode !== 'submit';
    if (!current(view) || busy || (!checking && (paused || !verified || unresolved))) return;
    cancelTimer(view);
    busy = true;
    status.textContent = checking
      ? (local ? 'Checking primary name status…' : 'Checking primary name status with both RPC providers…')
      : 'Verifying the update. Confirm in your wallet when prompted.';
    render();
    try {
      if (mode === 'manual' && !await refreshName()) {
        if (current(view)) status.textContent = 'Check status again to verify the registry.';
        return;
      }
      // A previous wallet session may still have a recovery call in flight.
      while (checking && recovery && current(view)) await recovery.catch(() => {});
      if (!current(view)) return;
      const operation = action();
      if (checking) recovery = operation;
      let result;
      try {
        result = await operation;
      } finally {
        if (checking) recovery = undefined;
      }
      if (!current(view)) return;
      const monitoring = view.retry !== undefined;
      unresolved = !settled.includes(result.state);
      status.textContent = paused && result.state === 'none' ? 'Primary name changes are paused.'
        : Object.hasOwn(messages, result.state) ? messages[result.state] : messages.unknown;
      if (!local && result.state === 'pending') {
        status.textContent = 'Waiting for block inclusion or confirmation from both RPC providers. This can take several blocks. Do not submit again.';
      } else if (!local && result.state === 'finalityPending') {
        status.textContent = 'Included in a block. Waiting for confirmation from both RPC providers. Do not submit again.';
      } else if (result.state === 'unknown') {
        status.textContent = 'Submission outcome unknown. Check your wallet and status before submitting again.';
      }
      if (!unresolved) view.retry = undefined;
      else if (!checking && result.hash && ['pending', 'finalityPending', 'unknown'].includes(result.state)) view.retry = 0;
      if (result.state === 'success') {
        if (!checking || monitoring) input.value = '';
        await refreshName();
      } else if (monitoring && result.state === 'none') {
        await refreshName();
      }
    } catch {
      if (!current(view)) return;
      unresolved = true;
      status.textContent = 'Could not verify the primary name update. Check status before trying again.';
    } finally {
      if (current(view)) {
        busy = false;
        if (view.refreshPending) refreshName();
        render();
        scheduleCheck(view);
      }
    }
  }

  const checkStatus = () => run(recoverPrimaryName, 'manual');
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (set.disabled) return;
    const label = normalizeName(input.value);
    if (!label) {
      input.setAttribute('aria-invalid', 'true');
      status.textContent = 'Enter a valid .gl1 name.';
      input.focus();
      return;
    }
    return run(() => setPrimaryName(label));
  });
  input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
  clear.addEventListener('click', () => {
    if (!clear.disabled) return run(clearPrimaryName);
  });
  check.addEventListener('click', checkStatus);

  function reset() {
    cancelTimer(session);
    lookup?.abort();
    lookup = session = null;
    busy = verified = false;
    primaryName = undefined;
    unresolved = true;
    input.value = status.textContent = '';
    input.removeAttribute('aria-invalid');
    render();
  }
  function connect() {
    if (!pageActive) return;
    reset();
    const wallet = getWalletSession();
    if (wallet.account && wallet.chainId === chainId && (local || isGenesisTransactionSession(wallet))) session = { wallet };
    if (session) return checkStatus();
    value.textContent = local ? 'Connect a Local Anvil wallet to manage its primary name.'
      : genesisMode === 'private' ? 'Connect an allowlisted Genesis L1 wallet to manage its primary name.'
        : 'Connect your Genesis L1 wallet to check its primary name.';
  }
  onWalletSessionChange(connect);
  window.addEventListener('pagehide', () => {
    pageActive = false;
    reset();
  });
  window.addEventListener('pageshow', event => {
    pageActive = true;
    if (event.persisted) connect();
  });
  const checkAfterEvent = () => session?.retry === undefined ? checkStatus() : scheduleCheck(session);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkAfterEvent();
    else cancelTimer(session);
  });
  window.addEventListener('storage', event => {
    if (!current(session) || event.storageArea !== window.localStorage) return;
    const key = pendingOperationKey('primaryName', {
      account: session.wallet.account.toLowerCase(), contract: deployment.address.toLowerCase(),
      ...(!local && { chainId, deploymentTxHash: deployment.deploymentTxHash })
    });
    if (event.key === key) checkAfterEvent();
  });
  panel.hidden = false;
  connect();
  return () => {
    if (busy) session.refreshPending = true;
    else refreshName();
  };
}
