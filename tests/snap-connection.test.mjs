import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { mountSnapConnection } from '../src/js/snap-connection.mjs';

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

function fixture(replies, origin = ORIGIN) {
  const browser = new EventTarget();
  browser.Event = Event;
  browser.location = { origin };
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
    let clickListener;
    return {
      disabled: true,
      addEventListener(name, listener) {
        assert.equal(name, 'click');
        clickListener = listener;
      },
      click: (isTrusted = true) => clickListener({ isTrusted }),
    };
  }

  const button = makeButton();
  const refreshButton = makeButton();
  const status = { textContent: '' };
  mountSnapConnection(browser, button, refreshButton, status);

  return {
    browser, calls, button, refreshButton, status, timers,
    click: button.click,
    refresh: refreshButton.click,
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
