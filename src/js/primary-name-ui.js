import { localRegistry, walletNetworkMode } from './registry.local.js';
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
  if (walletNetworkMode !== 'local' || localRegistry.abiVersion !== '5.1') return () => {};
  const panel = document.getElementById('primary-name');
  const value = document.getElementById('primary-name-value');
  const status = document.getElementById('primary-name-status');
  const form = document.getElementById('primary-name-form');
  const input = document.getElementById('primary-name-input');
  const set = document.getElementById('primary-name-set');
  const clear = document.getElementById('primary-name-clear');
  const check = document.getElementById('primary-name-check');
  let session, lookup, busy, verified, unresolved, primaryName;

  function current(view) {
    return view && view === session && view.wallet === getWalletSession();
  }

  function render() {
    if (verified && primaryName) value.setAttribute('data-has-name', '');
    else value.removeAttribute('data-has-name');
    input.disabled = set.disabled = !session || busy || !verified || unresolved;
    clear.disabled = set.disabled || !primaryName;
    check.disabled = !session || busy;
  }

  async function refreshName() {
    const view = session;
    if (!current(view)) return false;
    lookup?.abort();
    const request = new AbortController();
    lookup = request;
    verified = false;
    primaryName = undefined;
    value.textContent = 'Checking your primary name…';
    render();
    let deploymentVerified = false;
    try {
      const registry = await createRegistry({ ...localRegistry, expectedChainId: localRegistry.chainId, signal: request.signal });
      await registry.deploymentAnchor(localRegistry.deploymentTxHash);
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
      value.textContent = deploymentVerified ? 'Could not read the primary name.' : 'Could not verify the configured Anvil 5.1 registry.';
      return deploymentVerified;
    } finally {
      if (lookup === request) render();
    }
  }

  async function run(action, checking = false) {
    const view = session;
    if (!current(view) || busy || (!checking && (!verified || unresolved))) return;
    busy = true;
    status.textContent = checking ? 'Checking primary name status…' : 'Waiting for your wallet and verification…';
    render();
    try {
      if (checking && !await refreshName()) {
        if (current(view)) status.textContent = 'Check status again to verify the registry.';
        return;
      }
      if (!current(view)) return;
      const result = await action();
      if (!current(view)) return;
      unresolved = !settled.includes(result.state);
      status.textContent = Object.hasOwn(messages, result.state) ? messages[result.state] : messages.unknown;
      if (result.state === 'success') {
        if (!checking) input.value = '';
        await refreshName();
      }
    } catch {
      if (!current(view)) return;
      unresolved = true;
      status.textContent = 'Could not verify the primary name update. Check status before trying again.';
    } finally {
      if (current(view)) {
        busy = false;
        render();
      }
    }
  }

  const checkStatus = () => run(recoverPrimaryName, true);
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
    reset();
    const wallet = getWalletSession();
    if (wallet.account && wallet.chainId === '0x7a69') session = { wallet };
    if (session) return checkStatus();
    value.textContent = 'Connect a Local Anvil wallet to manage its primary name.';
  }
  onWalletSessionChange(connect);
  window.addEventListener('pagehide', reset);
  window.addEventListener('pageshow', event => { if (event.persisted) connect(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !busy) checkStatus();
  });
  window.addEventListener('storage', event => {
    if (!current(session) || event.storageArea !== window.localStorage) return;
    const key = pendingOperationKey('primaryName', {
      account: session.wallet.account.toLowerCase(), contract: localRegistry.address.toLowerCase()
    });
    if (event.key === key) checkStatus();
  });
  panel.hidden = false;
  connect();
  return () => { if (!busy) refreshName(); };
}
