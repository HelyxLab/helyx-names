import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverFlask } from '../src/js/flask-discovery.mjs';

const privateOrigin = 'http://127.0.0.1:8000';
const info = {
  rdns: 'io.metamask.flask',
  uuid: '50000000-0000-4000-8000-000000000000',
  name: 'MetaMask Flask',
  icon: 'data:image/svg+xml,<svg/>',
};

function provider() {
  const unexpectedCall = () => assert.fail('Discovery must not call provider methods');
  return { request: unexpectedCall, on: unexpectedCall, removeListener: unexpectedCall };
}

function fixture(origin = privateOrigin) {
  const browser = new EventTarget();
  browser.location = { origin };
  browser.Event = Event;
  Object.defineProperty(browser, 'ethereum', {
    get: () => assert.fail('Discovery must not read the legacy provider'),
  });
  const states = [];
  return {
    browser,
    states,
    start: () => discoverFlask(browser, (state) => states.push(state)),
    announce: (detail) => browser.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail })),
  };
}

test('registers before requesting discovery and never calls provider methods', () => {
  const { browser, states, start, announce } = fixture();
  let requests = 0;
  browser.addEventListener('eip6963:requestProvider', () => {
    requests++;
    announce({ info, provider: provider() });
  });
  start();
  assert.equal(requests, 1);
  assert.deepEqual(states, ['waiting', 'detected']);
});

test('uses exact Flask RDNS and accepts a delayed announcement alongside other wallets', async () => {
  const { states, start, announce } = fixture();
  start();
  for (const rdns of ['io.metamask', 'io.rabby', 'IO.METAMASK.FLASK', 'io.metamask.flask.extra']) {
    announce({ info: { ...info, rdns }, provider: { ...provider(), isMetaMask: true } });
  }
  assert.deepEqual(states, ['waiting']);
  await new Promise((resolve) => setImmediate(resolve));
  announce({ info, provider: provider() });
  announce({ info: { ...info, rdns: 'io.rabby' }, provider: provider() });
  assert.deepEqual(states, ['waiting', 'detected']);
});

test('deduplicates repeated announcements of the same provider object', () => {
  const { states, start, announce } = fixture();
  const sameProvider = provider();
  start();
  announce({ info, provider: sameProvider });
  announce({ info: { ...info }, provider: sameProvider });
  announce({ info: { ...info, uuid: '60000000-0000-4000-8000-000000000000' }, provider: sameProvider });
  assert.deepEqual(states, ['waiting', 'detected']);
});

for (const uuid of [info.uuid, '60000000-0000-4000-8000-000000000000']) {
  test('distinct providers stay ambiguous with ' + (uuid === info.uuid ? 'matching' : 'different') + ' UUIDs', () => {
    const { states, start, announce } = fixture();
    const first = provider();
    start();
    announce({ info, provider: first });
    announce({ info: { ...info, uuid }, provider: provider() });
    announce({ info, provider: first });
    announce({ info, provider: provider() });
    assert.deepEqual(states, ['waiting', 'detected', 'ambiguous']);
  });
}

test('ignores missing, malformed and throwing announcements before and after detection', () => {
  const { browser, states, start, announce } = fixture();
  const malformed = [
    undefined, null, 'wallet', {}, { info: null, provider: provider() },
    { info: { ...info, uuid: 'invalid' }, provider: provider() },
    { info: { ...info, name: '' }, provider: provider() },
    { info: { ...info, icon: 99 }, provider: provider() },
    { info, provider: null },
    { info, provider: { ...provider(), request: true } },
    { info, provider: { ...provider(), on: undefined } },
    { info, provider: { ...provider(), removeListener: undefined } },
    { info, provider: { ...provider(), get request() { throw new Error('malformed'); } } },
  ];
  start();
  browser.dispatchEvent(new Event('eip6963:announceProvider'));
  for (const detail of malformed) announce(detail);
  assert.deepEqual(states, ['waiting']);
  announce({ info, provider: provider() });
  for (const detail of malformed) announce(detail);
  assert.deepEqual(states, ['waiting', 'detected']);
});

test('does not subscribe, request discovery or accept announcements outside the exact origin', () => {
  for (const origin of [
    'http://localhost:8000', 'http://127.0.0.2:8000', 'http://127.0.0.1:8001',
    'https://127.0.0.1:8000', 'http://127.0.0.1', 'http://[::1]:8000',
    'https://helyx.example', 'null',
  ]) {
    const { browser, states, start, announce } = fixture(origin);
    browser.addEventListener('eip6963:requestProvider', () => assert.fail('Unexpected discovery request'));
    browser.addEventListener = () => assert.fail('Unexpected discovery subscription');
    start();
    announce({ info, provider: provider() });
    assert.deepEqual(states, ['outside-origin'], origin);
  }
});
