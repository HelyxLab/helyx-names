import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { mountSnapConnection } from '../src/js/snap-connection.mjs';
import { REQUEST_RECORD_KEY } from '../src/js/snap-request-coordination.mjs';

const ORIGIN = 'http://127.0.0.1:8000';
const ID = 'local:http://127.0.0.1:8080';
const VERSION = '0.1.0';
const GET = { method: 'wallet_getSnaps' };
const INSTALL = { method: 'wallet_requestSnaps', params: { [ID]: { version: VERSION } } };
const READY = 'Helyx Names Snap 0.1.0 is connected and enabled.';
const ABSENT = 'The Helyx Names Snap is not connected to this site.';
const MALFORMED = 'MetaMask Flask returned an invalid response. Refresh the connection status.';
const CHECK_FAILED = 'Could not check the Snap connection. Open MetaMask Flask, then refresh the connection status.';
const INSTALL_FAILED = 'Could not install or connect the Snap. Check Flask and the local Snap server, then refresh the connection status.';
const UNCONFIRMED = 'Could not confirm the Snap connection for this site. Check the Snap in Flask, then refresh the connection status.';
const REJECTED = 'You declined the request in MetaMask Flask. Refresh the connection status if you want to try again.';
const PENDING = 'MetaMask Flask reported a pending or unavailable request. Resolve any open request in Flask before reopening this page.';
const SLOW = 'MetaMask Flask is taking longer than expected. Check Flask and wait for the current request to finish.';
const AMBIGUOUS = 'Multiple wallets announced MetaMask Flask. Reload with only one Flask provider.';

function snap(props) {
  return { [ID]: { id: ID, enabled: true, blocked: false, version: VERSION, ...props } };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function coordination() {
  const records = new Map();
  let locked = false;
  return {
    storage: {
      getItem: (key) => records.get(key) ?? null,
      setItem: (key, value) => records.set(key, value),
      removeItem: (key) => records.delete(key),
    },
    locks: {
      async request(name, options, handle) {
        assert.equal(name, REQUEST_RECORD_KEY);
        assert.deepEqual(options, { mode: 'exclusive', ifAvailable: true });
        if (locked) return handle(null);
        locked = true;
        try {
          return await handle({});
        } finally {
          locked = false;
        }
      },
    },
  };
}

function fixture(replies, origin = ORIGIN, shared = coordination()) {
  const browser = new EventTarget();
  browser.Event = Event;
  browser.location = { origin };
  browser.navigator = { locks: shared.locks };
  browser.localStorage = shared.storage;
  browser.crypto = globalThis.crypto;
  browser.document = { activeElement: null };
  browser.confirm = () => true;
  const timers = new Set();
  browser.setTimeout = (callback, delay) => {
    assert.equal(delay, 15_000);
    timers.add(callback);
    return callback;
  };
  browser.clearTimeout = (timer) => timers.delete(timer);
  const calls = [];
  const candidate = {
    request(payload) {
      assert.equal(this, candidate);
      calls.push(payload);
      assert.ok(replies.length, 'Unexpected wallet RPC');
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
    on() {},
    removeListener() {},
  };
  function makeButton() {
    const listeners = {};
    const attributes = new Map();
    return {
      disabled: true,
      addEventListener: (name, listener) => { listeners[name] = listener; },
      setAttribute: (name, value) => attributes.set(name, value),
      getAttribute: (name) => attributes.get(name),
      removeAttribute: (name) => attributes.delete(name),
      click: (isTrusted = true) => listeners.click({ isTrusted }),
      focus() {
        browser.document.activeElement?.blur();
        browser.document.activeElement = this;
      },
      blur() {
        browser.document.activeElement = null;
        listeners.blur();
      },
    };
  }

  const button = makeButton();
  const refreshButton = makeButton();
  const clearButton = makeButton();
  const status = { textContent: '' };
  const requestStatus = { textContent: '' };
  mountSnapConnection(browser, {
    install: button, refresh: refreshButton, clear: clearButton, status, requestStatus,
  });

  return {
    browser, calls, button, refreshButton, clearButton, status, requestStatus, timers,
    click: button.click,
    refresh: refreshButton.click,
    record: () => shared.storage.getItem(REQUEST_RECORD_KEY),
    storageChanged() {
      const event = new Event('storage');
      event.key = REQUEST_RECORD_KEY;
      browser.dispatchEvent(event);
    },
    fireTimers() {
      for (const callback of timers) {
        timers.delete(callback);
        callback();
      }
    },
    announce(provider = candidate, rdns = 'io.metamask.flask') {
      browser.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
        detail: {
          info: {
            rdns, uuid: '50000000-0000-4000-8000-000000000000',
            name: 'Test wallet', icon: 'data:image/svg+xml,<svg/>',
          },
          provider,
        },
      }));
    },
    announceSecond() {
      this.announce({ ...candidate, request: () => assert.fail('Ambiguous provider used') });
    },
  };
}

function expectStatus(page, text, disabled = true) {
  assert.equal(page.status.textContent, text);
  assert.equal(page.button.disabled, disabled);
}

test('checks the selected Flask provider and displays an existing compatible connection', async () => {
  const page = fixture([snap()]);
  page.announce(undefined, 'io.metamask');
  page.announce(undefined, 'io.rabby');
  assert.deepEqual(page.calls, []);
  page.announce();
  page.announce();
  assert.equal(page.button.disabled, true);
  await setImmediate();
  expectStatus(page, READY);
  page.click();
  assert.deepEqual(page.calls, [GET]);
});

test('requires a trusted click and confirms installation with a separate read', async () => {
  const install = deferred();
  const confirmation = deferred();
  const unrelated = { 'npm:other': { id: 'npm:other' } };
  const page = fixture([unrelated, {}, install.promise, confirmation.promise]);
  page.announce();
  await setImmediate();
  expectStatus(page, ABSENT, false);
  page.click(false);
  assert.deepEqual(page.calls, [GET]);

  page.click();
  page.click();
  await setImmediate();
  page.click();
  assert.deepEqual(page.calls, [GET, GET, INSTALL]);
  assert.equal(page.button.disabled, true);

  install.resolve(snap());
  await setImmediate();
  assert.deepEqual(page.calls, [GET, GET, INSTALL, GET]);
  assert.notEqual(page.status.textContent, READY);
  assert.equal(page.button.disabled, true);

  confirmation.resolve(snap());
  await setImmediate();
  expectStatus(page, READY);
  page.click();
  assert.deepEqual(page.calls, [GET, GET, INSTALL, GET]);
});

test('never sends an installation request while the initial connection check is pending', async () => {
  const initial = deferred();
  const page = fixture([initial.promise]);
  page.announce();
  page.click();
  assert.deepEqual(page.calls, [GET]);
  initial.resolve({});
  await setImmediate();
  expectStatus(page, ABSENT, false);
  assert.deepEqual(page.calls, [GET]);
});

for (const { props, text } of [
  { props: { version: '0.2.0' }, text: 'Helyx Names Snap 0.2.0 is connected to this site (incompatible version).' },
  { props: { enabled: false }, text: 'Helyx Names Snap 0.1.0 is connected to this site (disabled).' },
  { props: { blocked: true }, text: 'Helyx Names Snap 0.1.0 is connected to this site (blocked).' },
]) {
  test('keeps installation disabled for ' + text, async () => {
    const page = fixture([snap(props)]);
    page.announce();
    await setImmediate();
    expectStatus(page, text);
    page.click();
    assert.deepEqual(page.calls, [GET]);
  });
}

test('rechecks absence on click and avoids replacing a newly connected incompatible version', async () => {
  const page = fixture([{}, snap({ version: '1.0.0-beta.1' })]);
  page.announce();
  await setImmediate();
  page.click();
  await setImmediate();
  expectStatus(page, 'Helyx Names Snap 1.0.0-beta.1 is connected to this site (incompatible version).');
  assert.deepEqual(page.calls, [GET, GET]);
});

test('fails closed on malformed connection results and avoids reading metadata getters', async () => {
  let getterReads = 0;
  const accessor = Object.defineProperty(snap(), ID, { get() { getterReads++; } });
  const inherited = Object.create(snap());
  const malformed = [
    [], null, undefined, 'response', new Date(), accessor, inherited,
    { [ID]: null }, snap({ id: 'npm:other' }), snap({ enabled: 'true' }),
    snap({ blocked: undefined }), snap({ version: '0.1.0\n' }), snap({ version: '' }),
    snap({ version: '0.1.0+<script>' }), snap({ error: { code: 4001 } }),
  ];
  for (const response of malformed) {
    const page = fixture([response]);
    page.announce();
    await setImmediate();
    expectStatus(page, MALFORMED);
    page.click();
    assert.deepEqual(page.calls, [GET]);
  }
  assert.equal(getterReads, 0);
});

test('does not confirm an unsuccessful installation response or retry it', async () => {
  for (const [response, expected] of [
    [{}, MALFORMED], [snap({ id: 'npm:other' }), MALFORMED], [snap({ version: '0.2.0' }), UNCONFIRMED],
    [snap({ enabled: false }), UNCONFIRMED], [snap({ blocked: true }), UNCONFIRMED],
    [{ [ID]: { error: { code: 4001 } } }, REJECTED],
    [new Error('provider error with private details'), INSTALL_FAILED],
  ]) {
    const page = fixture([{}, {}, response]);
    page.announce();
    await setImmediate();
    page.click();
    await setImmediate();
    expectStatus(page, expected);
    page.click();
    assert.deepEqual(page.calls, [GET, GET, INSTALL]);
  }
});

test('handles failed initial, pre-install and confirmation reads without retrying', async () => {
  for (const [sequence, expected] of [
    [[new Error('unavailable')], CHECK_FAILED],
    [[{}, new Error('unavailable')], CHECK_FAILED],
    [[{}, {}, snap(), new Error('unavailable')], UNCONFIRMED],
  ]) {
    const page = fixture(sequence);
    page.announce();
    await setImmediate();
    page.click();
    await setImmediate();
    expectStatus(page, expected);
    const completed = [...page.calls];
    page.click();
    assert.deepEqual(page.calls, completed);
  }
});

test('requires a matching enabled and unblocked connection in the confirmation read', async () => {
  for (const [result, expected] of [
    [{}, UNCONFIRMED],
    [snap({ id: 'npm:other' }), MALFORMED],
    [snap({ blocked: true }), 'Helyx Names Snap 0.1.0 is connected to this site (blocked).'],
    [snap({ enabled: false }), 'Helyx Names Snap 0.1.0 is connected to this site (disabled).'],
    [snap({ version: '0.2.0' }), 'Helyx Names Snap 0.2.0 is connected to this site (incompatible version).'],
  ]) {
    const page = fixture([{}, {}, snap(), result]);
    page.announce();
    await setImmediate();
    page.click();
    await setImmediate();
    expectStatus(page, expected);
    assert.deepEqual(page.calls, [GET, GET, INSTALL, GET]);
  }
});

for (const [phase, before, lateResult, expectedCalls] of [
  ['initial read', [], {}, [GET]],
  ['pre-install read', [{}], {}, [GET, GET]],
  ['installation', [{}, {}], snap(), [GET, GET, INSTALL]],
  ['confirmation', [{}, {}, snap()], snap(), [GET, GET, INSTALL, GET]],
]) {
  test('provider ambiguity discards the pending ' + phase + ' result', async () => {
    const pending = deferred();
    let inspected = false;
    const response = new Proxy(lateResult, {
      getPrototypeOf(target) {
        inspected = true;
        return Reflect.getPrototypeOf(target);
      },
    });
    const page = fixture([...before, pending.promise]);
    page.announce();
    await setImmediate();
    if (before.length) page.click();
    await setImmediate();
    assert.deepEqual(page.calls, expectedCalls);

    page.announceSecond();
    expectStatus(page, AMBIGUOUS);
    pending.resolve(response);
    await setImmediate();
    expectStatus(page, AMBIGUOUS);
    page.click();
    assert.deepEqual(page.calls, expectedCalls);
    assert.equal(inspected, false);
  });
}

test('provider ambiguity also suppresses a late rejected request', async () => {
  const pending = deferred();
  const page = fixture([pending.promise]);
  page.announce();
  page.announceSecond();
  pending.reject(new Error('unavailable'));
  await setImmediate();
  expectStatus(page, AMBIGUOUS);
  assert.deepEqual(page.calls, [GET]);
});

test('blocks all wallet requests off-origin, including a click after the origin changes', async () => {
  for (const origin of ['http://localhost:8000', 'http://127.0.0.1:8080', 'https://127.0.0.1:8000', 'null']) {
    const page = fixture([], origin);
    page.announce();
    page.click();
    assert.deepEqual(page.calls, []);
    expectStatus(page, 'This preview is available only at http://127.0.0.1:8000.');
  }

  const page = fixture([{}]);
  page.announce();
  await setImmediate();
  page.browser.location.origin = 'http://localhost:8000';
  page.click();
  assert.deepEqual(page.calls, [GET]);
});

test('rechecks origin before issuing a follow-up request', async () => {
  const pending = deferred();
  const page = fixture([{}, pending.promise]);
  page.announce();
  await setImmediate();
  page.click();
  page.browser.location.origin = 'https://127.0.0.1:8000';
  pending.resolve({});
  await setImmediate();
  assert.equal(page.button.disabled, true);
  assert.deepEqual(page.calls, [GET, GET]);
});

function rpcError(code) {
  return Object.assign(new Error('Private provider message'), {
    code,
    data: { origin: 'private user data' },
  });
}

test('classifies documented errors using only the numeric provider code', async () => {
  for (const [code, text] of [
    [4001, REJECTED],
    [4100, 'MetaMask Flask did not authorize this request. Check the site and Snap permissions in Flask, then refresh the connection status.'],
    [4200, 'This wallet does not support the required Snap method. Open this page with an up-to-date MetaMask Flask.'],
    [-32601, 'This wallet does not support the required Snap method. Open this page with an up-to-date MetaMask Flask.'],
    [-32004, 'This wallet does not support the required Snap method. Open this page with an up-to-date MetaMask Flask.'],
    [-32002, PENDING],
    [4900, 'MetaMask Flask is disconnected. Reconnect it, then refresh the connection status.'],
    [4901, 'MetaMask Flask is disconnected from the requested network. Check its network connection, then refresh the connection status.'],
    [-32603, CHECK_FAILED],
    ['4001', CHECK_FAILED],
  ]) {
    const page = fixture([rpcError(code)]);
    page.announce();
    await setImmediate();
    expectStatus(page, text);
    assert.equal(page.refreshButton.disabled, false);
    assert.equal(page.timers.size, 0);
    assert.deepEqual(page.calls, [GET]);
  }
});

test('does not read provider error message, data or code accessors', async () => {
  const error = new Error();
  let reads = 0;
  for (const field of ['message', 'data', 'code']) {
    Object.defineProperty(error, field, { get() { reads++; throw new Error('Sensitive'); } });
  }
  const page = fixture([error]);
  page.announce();
  await setImmediate();
  expectStatus(page, CHECK_FAILED);
  assert.equal(reads, 0);
});

test('rejects malformed envelopes and never uses error entries for unrelated Snaps', async () => {
  for (const result of [{ error: { code: 4001 } }, { jsonrpc: '2.0', result: {} }]) {
    const page = fixture([result]);
    page.announce();
    await setImmediate();
    expectStatus(page, MALFORMED);
  }
  const page = fixture([{}, {}, { 'npm:unrelated': { error: { code: 4001 } } }]);
  page.announce();
  await setImmediate();
  page.click();
  await setImmediate();
  expectStatus(page, MALFORMED);
  assert.deepEqual(page.calls, [GET, GET, INSTALL]);
});

test('refresh checks external changes without requesting permissions', async () => {
  const page = fixture([snap(), snap({ enabled: false }), {}, snap(), {}]);
  page.announce();
  await setImmediate();
  expectStatus(page, READY);
  page.refresh(false);
  assert.deepEqual(page.calls, [GET]);
  page.refresh();
  page.refresh();
  await setImmediate();
  expectStatus(page, 'Helyx Names Snap 0.1.0 is connected to this site (disabled).');
  page.refresh();
  await setImmediate();
  expectStatus(page, ABSENT, false);
  page.refresh();
  await setImmediate();
  expectStatus(page, READY);
  page.refresh();
  await setImmediate();
  expectStatus(page, ABSENT, false);
  assert.deepEqual(page.calls, [GET, GET, GET, GET, GET]);
});

test('refresh recovers from rejection and requires a new explicit installation click', async () => {
  const page = fixture([{}, {}, rpcError(4001), {}, {}, snap(), snap()]);
  page.announce();
  await setImmediate();
  page.click();
  await setImmediate();
  expectStatus(page, REJECTED);
  page.click();
  assert.deepEqual(page.calls, [GET, GET, INSTALL]);
  page.refresh();
  await setImmediate();
  expectStatus(page, ABSENT, false);
  assert.deepEqual(page.calls, [GET, GET, INSTALL, GET]);
  page.click();
  await setImmediate();
  expectStatus(page, READY);
  assert.deepEqual(page.calls, [GET, GET, INSTALL, GET, GET, INSTALL, GET]);
});

test('wallet-reported pending state cannot be cleared by an empty status read', async () => {
  for (const response of [rpcError(-32002), { [ID]: { error: { code: -32002 } } }]) {
    const page = fixture([{}, {}, response, {}, snap()]);
    page.announce();
    await setImmediate();
    page.click();
    await setImmediate();
    expectStatus(page, PENDING);
    page.refresh();
    await setImmediate();
    expectStatus(page, PENDING);
    page.click();
    assert.deepEqual(page.calls, [GET, GET, INSTALL, GET]);
    page.refresh();
    await setImmediate();
    expectStatus(page, READY);
    assert.deepEqual(page.calls, [GET, GET, INSTALL, GET, GET]);
  }
});

test('slow installation remains locked until the actual request settles', async () => {
  const pending = deferred();
  const page = fixture([{}, {}, pending.promise, snap()]);
  page.announce();
  await setImmediate();
  page.click();
  await setImmediate();
  assert.equal(page.timers.size, 1);
  page.fireTimers();
  expectStatus(page, SLOW);
  assert.equal(page.refreshButton.disabled, true);
  page.click();
  page.refresh();
  await setImmediate();
  assert.deepEqual(page.calls, [GET, GET, INSTALL]);
  pending.resolve(snap());
  await setImmediate();
  expectStatus(page, READY);
  assert.equal(page.refreshButton.disabled, false);
  assert.deepEqual(page.calls, [GET, GET, INSTALL, GET]);
  assert.equal(page.timers.size, 0);
});

test('slow refresh stays locked and its timer cannot overwrite provider ambiguity', async () => {
  for (const showSlowFirst of [true, false]) {
    const pending = deferred();
    const page = fixture([snap(), pending.promise]);
    page.announce();
    await setImmediate();
    page.refresh();
    if (showSlowFirst) {
      page.fireTimers();
      expectStatus(page, SLOW);
      assert.equal(page.refreshButton.disabled, true);
    }
    page.announceSecond();
    page.fireTimers();
    expectStatus(page, AMBIGUOUS);
    pending.resolve({});
    await setImmediate();
    expectStatus(page, AMBIGUOUS);
    assert.equal(page.refreshButton.disabled, true);
    page.refresh();
    assert.deepEqual(page.calls, [GET, GET]);
  }
});

test('does not call a disappeared wallet interface and can refresh after it recovers', async () => {
  const pending = deferred();
  const page = fixture([pending.promise]);
  const candidate = {
    request: () => pending.promise,
    on() {},
    removeListener() {},
  };
  page.announce(candidate);
  pending.resolve(snap());
  await setImmediate();
  expectStatus(page, READY);
  candidate.request = undefined;
  page.refresh();
  await setImmediate();
  expectStatus(page, 'Could not reach MetaMask Flask. Open it, then refresh the connection status.');
  candidate.request = () => ({});
  page.refresh();
  await setImmediate();
  expectStatus(page, ABSENT, false);
});

test('an off-origin refresh cannot access the selected wallet', async () => {
  const page = fixture([snap()]);
  page.announce();
  await setImmediate();
  page.browser.location.origin = 'http://localhost:8000';
  page.refresh();
  await setImmediate();
  assert.deepEqual(page.calls, [GET]);
});

test('a second tab can read its status but cannot send another pending installation', async () => {
  const pending = deferred();
  const shared = coordination();
  const first = fixture([{}, {}, pending.promise, snap()], ORIGIN, shared);
  const second = fixture([{}, {}, snap()], ORIGIN, shared);
  first.announce();
  second.announce();
  await setImmediate();
  first.click();
  await setImmediate();
  assert.ok(first.record());
  second.storageChanged();
  assert.equal(second.button.disabled, true);
  second.click();
  second.refresh();
  await setImmediate();
  expectStatus(second, ABSENT);
  assert.deepEqual(first.calls, [GET, GET, INSTALL]);
  assert.deepEqual(second.calls, [GET, GET]);

  second.clearButton.click();
  await setImmediate();
  assert.ok(second.record());
  assert.match(second.status.textContent, /Another page/);
  pending.resolve(snap());
  await setImmediate();
  expectStatus(first, READY);
  assert.equal(first.record(), null);
  second.refresh();
  await setImmediate();
  expectStatus(second, READY);
  assert.deepEqual(second.calls, [GET, GET, GET]);
});

test('a fresh page keeps an unresolved record after the initiating tab disappears', async () => {
  const pending = deferred();
  const shared = coordination();
  const first = fixture([{}, {}, pending.promise], ORIGIN, shared);
  first.announce();
  await setImmediate();
  first.click();
  await setImmediate();
  first.fireTimers();
  assert.deepEqual(first.calls, [GET, GET, INSTALL]);
  const marker = first.record();
  assert.ok(marker);

  // The old document releases its browser lock on teardown, but the storage area survives.
  const reloaded = fixture([{}, {}, snap()], ORIGIN, { ...coordination(), storage: shared.storage });
  reloaded.announce();
  await setImmediate();
  expectStatus(reloaded, ABSENT);
  reloaded.click();
  reloaded.refresh();
  await setImmediate();
  assert.equal(reloaded.record(), marker);
  expectStatus(reloaded, ABSENT);

  reloaded.refresh();
  await setImmediate();
  expectStatus(reloaded, READY);
  assert.equal(reloaded.record(), marker);
  assert.deepEqual(reloaded.calls, [GET, GET, GET]);
});

test('requires a separate origin permission even when the same Snap is already installed', async () => {
  const installed = snap();
  const otherOrigin = 'http://127.0.0.1:8001';
  const allowedOrigins = new Set([otherOrigin]);
  const walletStatus = () => allowedOrigins.has(ORIGIN) ? installed : {};
  const calls = [];
  const wallet = {
    request(payload) {
      calls.push(payload);
      if (payload.method === GET.method) return walletStatus();
      assert.deepEqual(payload, INSTALL);
      allowedOrigins.add(ORIGIN);
      return installed;
    },
    on() {},
    removeListener() {},
  };
  const page = fixture([]);
  page.announce(wallet);
  await setImmediate();
  expectStatus(page, ABSENT, false);
  page.refresh();
  await setImmediate();
  assert.deepEqual(calls, [GET, GET]);

  page.click();
  await setImmediate();
  expectStatus(page, READY);
  assert.deepEqual(calls, [GET, GET, GET, INSTALL, GET]);
  allowedOrigins.delete(ORIGIN);
  page.refresh();
  await setImmediate();
  expectStatus(page, ABSENT, false);
  assert.ok(allowedOrigins.has(otherOrigin));
  assert.deepEqual(calls, [GET, GET, GET, INSTALL, GET, GET]);
});

test('ambiguity raised during response validation stops installation after the preflight read', async () => {
  const page = fixture([{}, new Proxy({}, {
    getPrototypeOf(target) {
      page.announceSecond();
      return Reflect.getPrototypeOf(target);
    },
  })]);
  page.announce();
  await setImmediate();
  page.click();
  await setImmediate();
  expectStatus(page, AMBIGUOUS);
  assert.equal(page.refreshButton.disabled, true);
  assert.deepEqual(page.calls, [GET, GET]);
});

test('ambiguity raised by a provider method accessor blocks the captured method', async () => {
  const page = fixture([]);
  let calls = 0;
  const request = () => {
    calls++;
    return {};
  };
  const wallet = { request, on() {}, removeListener() {} };
  page.announce(wallet);
  await setImmediate();
  expectStatus(page, ABSENT, false);
  Object.defineProperty(wallet, 'request', {
    get() {
      page.announceSecond();
      return request;
    },
  });
  page.refresh();
  await setImmediate();
  expectStatus(page, AMBIGUOUS);
  assert.equal(page.refreshButton.disabled, true);
  assert.equal(calls, 1);
});

test('checks only own data fields of the target entry and ignores unrelated metadata', async () => {
  let unsafeReads = 0;
  const unsafe = () => { unsafeReads++; throw new Error('Unsafe provider accessor'); };
  const valid = Object.assign(Object.create(null), snap());
  Object.defineProperty(valid, 'npm:unrelated', { get: unsafe, enumerable: true });
  const invalid = snap();
  Object.defineProperty(invalid[ID], 'enabled', { get: unsafe, enumerable: true });

  const page = fixture([valid, invalid]);
  page.announce();
  await setImmediate();
  expectStatus(page, READY);
  page.refresh();
  await setImmediate();
  expectStatus(page, MALFORMED);
  assert.equal(unsafeReads, 0);
  assert.deepEqual(page.calls, [GET, GET]);
});

test('lock contention before the record is written does not queue an install', async () => {
  const preflight = deferred();
  const shared = coordination();
  const first = fixture([{}, preflight.promise, snap(), snap()], ORIGIN, shared);
  const second = fixture([{}], ORIGIN, shared);
  first.announce();
  second.announce();
  await setImmediate();
  first.click();
  second.click();
  await setImmediate();
  assert.equal(first.record(), null);
  assert.match(second.status.textContent, /Another page/);
  assert.deepEqual(second.calls, [GET]);

  preflight.resolve({});
  await setImmediate();
  expectStatus(first, READY);
  assert.deepEqual(first.calls, [GET, GET, INSTALL, GET]);
  assert.deepEqual(second.calls, [GET]);
});

test('missing locks and unreadable storage disable installation while read-only refresh works', async () => {
  for (const makeUnavailable of [
    (browser) => { browser.navigator.locks = undefined; },
    (browser) => { Object.defineProperty(browser, 'localStorage', { get() { throw new Error('Denied'); } }); },
    (browser) => { browser.localStorage.getItem = () => { throw new Error('Denied'); }; },
  ]) {
    const page = fixture([{}, snap()]);
    makeUnavailable(page.browser);
    page.announce();
    await setImmediate();
    expectStatus(page, ABSENT);
    assert.match(page.requestStatus.textContent, /coordination and site storage/);
    page.click();
    page.refresh();
    await setImmediate();
    expectStatus(page, READY);
    assert.deepEqual(page.calls, [GET, GET]);
  }
});

test('lock failures and unverified storage writes block dispatch', async () => {
  for (const fail of [
    (browser) => { browser.navigator.locks.request = async () => { throw new Error('Denied'); }; },
    (browser) => { browser.localStorage.setItem = () => { throw new Error('Quota'); }; },
    (browser) => { browser.localStorage.setItem = () => {}; },
  ]) {
    const page = fixture([{}, {}]);
    page.announce();
    await setImmediate();
    fail(page.browser);
    page.click();
    await setImmediate();
    assert.match(page.status.textContent, /coordination and site storage/);
    assert.equal(page.button.disabled, true);
    assert.equal(page.refreshButton.disabled, false);
    assert.ok(page.calls.every(({ method }) => method === GET.method));
  }
});

test('marks an attempt before calling the provider and retains it after an uncertain failure', async () => {
  const page = fixture([]);
  let attempt;
  const wallet = {
    request(payload) {
      if (payload.method === GET.method) return {};
      assert.deepEqual(payload, INSTALL);
      attempt = page.record();
      assert.match(attempt, /^[0-9a-f-]{36}$/);
      throw rpcError(-32603);
    },
    on() {},
    removeListener() {},
  };
  page.announce(wallet);
  await setImmediate();
  page.click();
  await setImmediate();
  expectStatus(page, INSTALL_FAILED);
  page.refresh();
  await setImmediate();
  expectStatus(page, ABSENT);
  assert.equal(page.record(), attempt);
});

test('a confirmed rejection clears only its own attempted request', async () => {
  const page = fixture([{}, {}, rpcError(4001), {}]);
  page.announce();
  await setImmediate();
  page.click();
  await setImmediate();
  expectStatus(page, REJECTED);
  assert.equal(page.record(), null);
  page.refresh();
  await setImmediate();
  expectStatus(page, ABSENT, false);
  assert.deepEqual(page.calls, [GET, GET, INSTALL, GET]);
});

test('a valid install response followed by an empty or failed confirmation preserves the record', async () => {
  for (const confirmation of [{}, rpcError(4900)]) {
    const page = fixture([{}, {}, snap(), confirmation, snap()]);
    page.announce();
    await setImmediate();
    page.click();
    await setImmediate();
    const attempt = page.record();
    assert.ok(attempt);
    page.refresh();
    await setImmediate();
    expectStatus(page, READY);
    assert.equal(page.record(), attempt);
  }
});

test('explicit recovery clears only the verified record and performs no wallet request', async () => {
  const shared = coordination();
  const page = fixture([{}, {}], ORIGIN, shared);
  shared.storage.setItem(REQUEST_RECORD_KEY, 'attempt-one');
  page.announce();
  await setImmediate();

  page.browser.confirm = () => false;
  page.clearButton.click();
  assert.equal(page.record(), 'attempt-one');
  page.browser.confirm = () => {
    shared.storage.setItem(REQUEST_RECORD_KEY, 'attempt-two');
    return true;
  };
  page.clearButton.click();
  await setImmediate();
  assert.equal(page.record(), 'attempt-two');
  assert.match(page.status.textContent, /record changed/);

  page.browser.confirm = () => true;
  page.clearButton.focus();
  page.clearButton.click();
  await setImmediate();
  assert.equal(page.record(), null);
  assert.equal(page.browser.document.activeElement, page.refreshButton);
  assert.equal(page.clearButton.hidden, true);
  assert.equal(page.button.disabled, true);
  assert.deepEqual(page.calls, [GET]);
  page.refresh();
  await setImmediate();
  expectStatus(page, ABSENT, false);
  assert.deepEqual(page.calls, [GET, GET]);
});

test('a failed storage removal cannot report recovery or permit another installation', async () => {
  const shared = coordination();
  shared.storage.setItem(REQUEST_RECORD_KEY, 'attempt');
  shared.storage.removeItem = () => {};
  const page = fixture([{}, {}], ORIGIN, shared);
  page.announce();
  await setImmediate();
  page.clearButton.click();
  await setImmediate();
  assert.match(page.status.textContent, /coordination and site storage/);
  page.refresh();
  await setImmediate();
  expectStatus(page, ABSENT);
  assert.equal(page.record(), 'attempt');
  assert.deepEqual(page.calls, [GET, GET]);
});

test('a contradictory target identifier is malformed even in the presence of a valid entry', async () => {
  const wrongEntry = ['npm:unrelated', snap()[ID]];
  for (const reply of [
    Object.fromEntries([wrongEntry]),
    Object.fromEntries([[ID, snap()[ID]], wrongEntry]),
  ]) {
    const page = fixture([reply]);
    page.announce();
    await setImmediate();
    expectStatus(page, MALFORMED);
    page.click();
    assert.deepEqual(page.calls, [GET]);
  }

  const page = fixture([{}, Object.fromEntries([wrongEntry])]);
  page.announce();
  await setImmediate();
  page.click();
  await setImmediate();
  expectStatus(page, MALFORMED);
  assert.deepEqual(page.calls, [GET, GET]);
  assert.equal(page.record(), null);
});

test('focused buttons stay accessible but cannot be reactivated during requests', async () => {
  const pending = deferred();
  const page = fixture([{}, pending.promise]);
  page.announce();
  await setImmediate();
  page.refreshButton.focus();
  page.refresh();
  assert.equal(page.browser.document.activeElement, page.refreshButton);
  assert.equal(page.refreshButton.disabled, false);
  assert.equal(page.refreshButton.getAttribute('aria-disabled'), 'true');
  page.refresh();
  page.click();
  assert.deepEqual(page.calls, [GET, GET]);

  page.refreshButton.blur();
  const otherControl = {};
  page.browser.document.activeElement = otherControl;
  assert.equal(page.refreshButton.disabled, true);
  pending.resolve({});
  await setImmediate();
  assert.equal(page.browser.document.activeElement, otherControl);
  assert.equal(page.refreshButton.disabled, false);
  assert.equal(page.refreshButton.getAttribute('aria-disabled'), undefined);
});
