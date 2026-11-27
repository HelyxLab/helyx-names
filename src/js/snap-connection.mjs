import { discoverFlask, isPrivateSnapOrigin } from './flask-discovery.mjs';
import {
  COORDINATION_UNAVAILABLE, REQUEST_RECORD_KEY, readRequestRecord, requestRecordState, withRequestLock, writeRequestRecord,
} from './snap-request-coordination.mjs';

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
  'lock-busy': 'Another page is handling a Snap request. Check MetaMask Flask, then refresh the connection status.',
  'record-pending': 'An earlier Snap request still has an unresolved record.',
  'record-changed': 'The request record changed. Verify the current outcome in MetaMask Flask before clearing it.',
  'record-cleared': 'The request record was cleared. Refresh the connection status before trying again.',
  'coordination-unavailable': 'Installation needs browser coordination and site storage. Check your browser settings, then refresh the connection status.',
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
  for (const key of Reflect.ownKeys(result)) {
    if (key === SNAP_ID) continue;
    const entry = readOwnValue(result, key);
    if (entry && readOwnValue(entry, 'id') === SNAP_ID) throw MALFORMED;
  }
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
  if (error === COORDINATION_UNAVAILABLE) return 'coordination-unavailable';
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

export function mountSnapConnection(browser, { install, refresh, clear, status, requestStatus }) {
  let provider = null;
  let busy = false;
  let state = 'waiting';
  let walletReportedPending = false;
  let clearing = false;
  let requestPhase;

  function isCurrent(selected) {
    return selected !== null && provider === selected && isPrivateSnapOrigin(browser);
  }

  function setAvailable(button, available) {
    // A focused button stays focused while disabled. On blur it leaves the tab order.
    const keepFocus = !available && browser.document.activeElement === button;
    button.disabled = !available && !keepFocus;
    if (keepFocus) button.setAttribute('aria-disabled', 'true');
    else button.removeAttribute('aria-disabled');
  }

  for (const button of [install, refresh, clear]) {
    button.addEventListener('blur', () => {
      if (button.getAttribute('aria-disabled') === 'true') {
        button.disabled = true;
        button.removeAttribute('aria-disabled');
      }
    });
  }

  function updateButtons() {
    const current = isCurrent(provider);
    const idle = current && !busy;
    const record = current ? requestRecordState(browser) : 'clear';
    setAvailable(install, idle && state === 'absent' && !walletReportedPending && record === 'clear');
    setAvailable(refresh, idle);
    setAvailable(clear, idle && record === 'unresolved');
    const hideClear = record !== 'unresolved' && !clearing;
    if (hideClear && idle && browser.document.activeElement === clear) refresh.focus();
    clear.hidden = hideClear;
    if (record === 'unresolved') {
      requestStatus.textContent = 'An earlier request is unresolved. Clear its record only after you verify the outcome in MetaMask Flask.';
    } else if (record === 'unavailable' && state !== 'coordination-unavailable') {
      requestStatus.textContent = messages['coordination-unavailable'];
    } else {
      requestStatus.textContent = '';
    }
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
    requestPhase = state;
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

  async function checkConnection(selected) {
    const connected = await requestSnap(selected, { method: 'wallet_getSnaps' });
    if (!isCurrent(selected)) return;
    if (connected) render('connected', connected);
    else render('absent');
  }

  function clearInstallRecord(storage, attempt) {
    if (readRequestRecord(storage) !== attempt) throw COORDINATION_UNAVAILABLE;
    writeRequestRecord(storage, null);
  }

  async function installSnap(selected, storage) {
    if (!isCurrent(selected)) return;
    if (readRequestRecord(storage) !== null) {
      render('record-pending');
      return;
    }

    const connected = await requestSnap(selected, { method: 'wallet_getSnaps' });
    if (!isCurrent(selected)) return;
    if (connected) {
      render('connected', connected);
      return;
    }

    if (readRequestRecord(storage) !== null) {
      render('record-pending');
      return;
    }

    let attempt;
    try {
      attempt = browser.crypto.randomUUID();
    } catch {
      throw COORDINATION_UNAVAILABLE;
    }
    writeRequestRecord(storage, attempt);
    render('requesting');
    let installed;
    try {
      installed = await requestSnap(selected, {
        method: 'wallet_requestSnaps',
        params: { [SNAP_ID]: { version: SNAP_VERSION } },
      });
    } catch (error) {
      // Only a rejection for this request establishes an outcome without a status read.
      if (isCurrent(selected) && readErrorCode(error) === 4001 && isCurrent(selected)) {
        clearInstallRecord(storage, attempt);
      }
      throw error;
    }
    if (!isCurrent(selected)) return;
    if (!isReady(installed)) {
      render('unconfirmed');
      return;
    }

    render('confirming');
    const confirmed = await requestSnap(selected, { method: 'wallet_getSnaps' });
    if (!isCurrent(selected)) return;
    if (confirmed && isReady(confirmed)) clearInstallRecord(storage, attempt);
    if (confirmed) render('connected', confirmed);
    else render('unconfirmed');
  }

  async function run(selected, action, recordToClear) {
    if (busy || !isCurrent(selected)) return;
    busy = true;
    clearing = action === 'clear';
    if (!clearing) render('checking');
    else updateButtons();
    try {
      if (action === 'check') await checkConnection(selected);
      else {
        const result = await withRequestLock(browser, (storage) => {
          if (!isCurrent(selected)) return;
          if (action === 'install') return installSnap(selected, storage);
          if (readRequestRecord(storage) !== recordToClear) {
            render('record-changed');
            return;
          }
          writeRequestRecord(storage, null);
          walletReportedPending = false;
          render('record-cleared');
        });
        if (isCurrent(selected) && result === 'lock-busy') render(result);
      }
    } catch (error) {
      if (!isCurrent(selected)) return;
      const failure = failureState(error, state === 'slow' ? requestPhase : state);
      if (!isCurrent(selected)) return;
      if (failure === 'pending') walletReportedPending = true;
      render(failure);
    } finally {
      clearing = false;
      busy = false;
      updateButtons();
    }
  }

  install.addEventListener('click', (event) => {
    if (
      !event.isTrusted || state !== 'absent' || walletReportedPending || !isCurrent(provider) ||
      requestRecordState(browser) !== 'clear'
    ) return;
    void run(provider, 'install');
  });

  refresh.addEventListener('click', (event) => {
    if (event.isTrusted) void run(provider, 'check');
  });

  clear.addEventListener('click', (event) => {
    if (!event.isTrusted || busy || !isCurrent(provider) || requestRecordState(browser) !== 'unresolved') return;
    const selected = provider;
    let record;
    try {
      record = readRequestRecord(browser.localStorage);
    } catch {
      render('coordination-unavailable');
      return;
    }
    if (record === null) return;
    const verified = browser.confirm(
      'Clear the request record only if you verified in MetaMask Flask that the earlier request finished or was dismissed. Clearing this record cannot cancel a wallet request.',
    );
    if (verified) void run(selected, 'clear', record);
  });

  browser.addEventListener('storage', (event) => {
    if (event.key === null || event.key === REQUEST_RECORD_KEY) updateButtons();
  });

  discoverFlask(browser, (discovery, selected = null) => {
    provider = selected;
    if (discovery === 'detected') void run(selected, 'check');
    else render(discovery);
  });
}
