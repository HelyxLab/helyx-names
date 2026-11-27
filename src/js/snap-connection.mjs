import { discoverFlask, isPrivateSnapOrigin } from './flask-discovery.mjs';

const SNAP_ID = 'local:http://127.0.0.1:8080';
const SNAP_VERSION = '0.1.0';
const SLOW_REQUEST_MS = 15_000;
const VERSION_FORMAT = /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const MALFORMED = Symbol('malformed response');
const WALLET_UNAVAILABLE = Symbol('wallet unavailable');

const messages = {
  'outside-origin': 'This preview is available only at http://127.0.0.1:8000.',
  waiting: 'Open MetaMask Flask. If it does not appear here, reload the page.',
  ambiguous: 'Multiple wallets announced MetaMask Flask. Reload with only one Flask provider.',
  checking: 'Checking the Helyx Names Snap connection.',
  absent: 'The Helyx Names Snap is not connected to this site.',
  requesting: 'Check MetaMask Flask for the installation or connection request.',
  confirming: 'Confirming the Helyx Names Snap connection.',
  slow: 'MetaMask Flask is taking longer than expected. Check Flask and wait for the current request to finish.',
  rejected: 'You declined the request in MetaMask Flask. Refresh the connection status if you want to try again.',
  unauthorized: 'MetaMask Flask did not authorize this request. Check the site and Snap permissions in Flask, then refresh the connection status.',
  unsupported: 'This wallet does not support the required Snap method. Open this page with an up-to-date MetaMask Flask.',
  pending: 'MetaMask Flask reported a pending or unavailable request. Resolve any open request in Flask before reopening this page.',
  disconnected: 'MetaMask Flask is disconnected. Reconnect it, then refresh the connection status.',
  'network-disconnected': 'MetaMask Flask is disconnected from the requested network. Check its network connection, then refresh the connection status.',
  unavailable: 'Could not reach MetaMask Flask. Open it, then refresh the connection status.',
  malformed: 'MetaMask Flask returned an invalid response. Refresh the connection status.',
  'install-failed': 'Could not install or connect the Snap. Check Flask and the local Snap server, then refresh the connection status.',
  unconfirmed: 'Could not confirm the Snap connection for this site. Check the Snap in Flask, then refresh the connection status.',
  'check-failed': 'Could not check the Snap connection. Open MetaMask Flask, then refresh the connection status.',
};

function isRecord(value) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readOwnValue(record, key) {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

function readErrorCode(error) {
  try {
    const code = readOwnValue(error, 'code');
    return Number.isInteger(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

function readSnap(result, install) {
  if (!isRecord(result) || Object.hasOwn(result, 'error') || Object.hasOwn(result, 'jsonrpc')) throw MALFORMED;
  if (!Object.hasOwn(result, SNAP_ID)) {
    if (install) throw MALFORMED;
    return null;
  }

  const snap = readOwnValue(result, SNAP_ID);
  if (!isRecord(snap)) throw MALFORMED;
  if (Object.hasOwn(snap, 'error')) {
    const code = install ? readErrorCode(readOwnValue(snap, 'error')) : undefined;
    if (code === undefined) throw MALFORMED;
    throw { code };
  }

  const id = readOwnValue(snap, 'id');
  const version = readOwnValue(snap, 'version');
  const enabled = readOwnValue(snap, 'enabled');
  const blocked = readOwnValue(snap, 'blocked');
  if (
    id !== SNAP_ID ||
    typeof version !== 'string' || version.length > 128 || version.trim() !== version ||
    !VERSION_FORMAT.test(version) ||
    typeof enabled !== 'boolean' || typeof blocked !== 'boolean'
  ) throw MALFORMED;

  return { version, enabled, blocked };
}

function failureState(error, phase) {
  if (error === MALFORMED) return 'malformed';
  if (error === WALLET_UNAVAILABLE) return 'unavailable';
  switch (readErrorCode(error)) {
    case 4001: return 'rejected';
    case 4100: return 'unauthorized';
    case 4200:
    case -32601:
    case -32004: return 'unsupported';
    case -32002: return 'pending';
    case 4900: return 'disconnected';
    case 4901: return 'network-disconnected';
    default:
      if (phase === 'requesting') return 'install-failed';
      return phase === 'confirming' ? 'unconfirmed' : 'check-failed';
  }
}

function isReady(snap) {
  return snap.version === SNAP_VERSION && snap.enabled && !snap.blocked;
}

function describeSnap(snap) {
  const { version, enabled, blocked } = snap;
  if (isReady(snap)) return `Helyx Names Snap ${version} is connected and enabled.`;
  const status = [];
  if (blocked) status.push('blocked');
  if (!enabled) status.push('disabled');
  if (version !== SNAP_VERSION) status.push('incompatible version');
  return `Helyx Names Snap ${version} is connected to this site (${status.join(', ')}).`;
}

export function mountSnapConnection(browser, installButton, refreshButton, status) {
  let provider = null;
  let busy = false;
  let state = 'waiting';
  let walletReportedPending = false;

  function isCurrent(selected) {
    return selected !== null && provider === selected && isPrivateSnapOrigin(browser);
  }

  function updateButtons() {
    const idle = isCurrent(provider) && !busy;
    installButton.disabled = !idle || state !== 'absent' || walletReportedPending;
    refreshButton.disabled = !idle;
  }

  function render(next, snap) {
    state = next;
    const message = next === 'absent' && walletReportedPending ? 'pending' : next;
    status.textContent = snap ? describeSnap(snap) : messages[message];
    updateButtons();
  }

  async function requestSnap(selected, payload) {
    if (!isCurrent(selected)) throw WALLET_UNAVAILABLE;
    let method;
    try {
      method = selected.request;
    } catch {
      throw WALLET_UNAVAILABLE;
    }
    if (!isCurrent(selected) || typeof method !== 'function') throw WALLET_UNAVAILABLE;

    // A slow request still owns the operation. The timer only updates the message.
    const timer = browser.setTimeout(() => {
      if (isCurrent(selected)) render('slow');
    }, SLOW_REQUEST_MS);
    try {
      const result = await Reflect.apply(method, selected, [payload]);
      if (!isCurrent(selected)) throw WALLET_UNAVAILABLE;
      return readSnap(result, payload.method === 'wallet_requestSnaps');
    } finally {
      browser.clearTimeout(timer);
    }
  }

  async function run(selected, install) {
    if (busy || !isCurrent(selected)) return;
    busy = true;
    let phase = 'checking';
    render(phase);
    try {
      const connected = await requestSnap(selected, { method: 'wallet_getSnaps' });
      if (!isCurrent(selected)) return;
      if (connected || !install) {
        if (connected) render('connected', connected);
        else render('absent');
        return;
      }

      phase = 'requesting';
      render(phase);
      const installed = await requestSnap(selected, {
        method: 'wallet_requestSnaps',
        params: { [SNAP_ID]: { version: SNAP_VERSION } },
      });
      if (!isCurrent(selected)) return;
      if (!isReady(installed)) {
        render('unconfirmed');
        return;
      }

      phase = 'confirming';
      render(phase);
      const confirmed = await requestSnap(selected, { method: 'wallet_getSnaps' });
      if (!isCurrent(selected)) return;
      if (confirmed) render('connected', confirmed);
      else render('unconfirmed');
    } catch (error) {
      if (!isCurrent(selected)) return;
      const failure = failureState(error, phase);
      if (!isCurrent(selected)) return;
      // A status read cannot establish that a wallet-reported request ended.
      if (failure === 'pending') walletReportedPending = true;
      render(failure);
    } finally {
      busy = false;
      updateButtons();
    }
  }

  installButton.addEventListener('click', (event) => {
    if (!event.isTrusted || state !== 'absent' || walletReportedPending) return;
    void run(provider, true);
  });

  refreshButton.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    void run(provider, false);
  });

  discoverFlask(browser, (discovery, selected = null) => {
    provider = selected;
    if (discovery === 'detected') void run(selected, false);
    else render(discovery);
  });
}
