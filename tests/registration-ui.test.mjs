import { bindPriceOverview, contractExplorerUrl, formatL1 } from '../src/js/price-overview.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { isShortNameReserved, normalizeName as normalizeInput } from '../src/js/registry.js';
import { genesisRegistry } from '../src/js/registry.production.js';
import { pendingOperationKey, TransactionLockBusyError } from '../src/js/transaction-coordination.js';

class Element {
  children = [];
  handlers = {};
  style = {};
  addEventListener(name, handler) { this.handlers[name] = handler; }
  append(...nodes) { this.children.push(...nodes); }
  after(...nodes) { this.siblings = [...(this.siblings ?? []), ...nodes]; }
  insertBefore(node, before) { this.children.splice(this.children.indexOf(before), 0, node); }
  replaceChildren(...nodes) { this.children = nodes; }
  get lastElementChild() { return this.children.at(-1); }
  setAttribute() {}
  removeAttribute() {}
  focus() {}
}

test('registration duration and pending status stay in sync', async t => {
  const source = readFileSync(new URL('../src/js/app.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, '');
  const zero = '0x' + '0'.repeat(40);
  let session = { account: '0x' + 'a'.repeat(40), chainId: '0x7a69' };
  const find = (root, predicate) => !root ? undefined
    : predicate(root) ? root : root.children.map(node => find(node, predicate)).find(Boolean);
  const event = { preventDefault() {} };
  const unit = 10n ** 18n;
  const requestedYears = [];
  let saved = { state: 'none' };
  let commitOutcome = 'pending';
  let commitRequest;
  let reportStage;
  let pendingCheck;
  let signingUnauthorized = false;
  let accessLost = false;
  let verifyHash;
  let verifyReveal;
  let walletOpen = false;
  let discardBusy = false;
  let checks = 0;
  let countdownStarts = 0;
  let registeredOwner = null;
  let available = true;
  let expiry = 0n;
  let blockTime = 1n;
  let openingTime = 0n;
  let shortPrices = { a: 41n * unit + 1n, a0: 23n * unit };
  const shortPriceRequests = [];
  const storage = {};
  const storageKey = pendingOperationKey('registration', { account: session.account, contract: session.account });
  const genesisDeployment = { ...genesisRegistry.deployment, blockNumber: 1n };
  async function openPage(name = 'lucas.gl1', genesisMode = null) {
    const results = new Element();
    const nav = new Element();
    const firstLink = new Element();
    nav.querySelector = () => firstLink;
    nav.contains = node => node === firstLink;
    const toggle = new Element();
    let expanded = 'false';
    toggle.getAttribute = () => expanded;
    toggle.setAttribute = (_name, value) => { expanded = value; };
    const media = new Element();
    const windowEvents = new Element();
    const timers = new Map();
    let nextTimer = 0;
    const nodes = { 'search-form': new Element(), 'search-input': new Element(), 'search-result-area': results,
      'search-status': new Element(), 'mobile-toggle': toggle };
    let sessionChanged;
    const document = {
      getElementById: id => nodes[id], querySelector: selector => selector === '.nav-links' ? nav : null,
      querySelectorAll: () => [], createElement: () => new Element(), addEventListener: (_name, handler) => handler()
    };
    toggle.focus = () => { document.activeElement = toggle; };
    firstLink.focus = () => { document.activeElement = firstLink; };
    runInNewContext(source, {
      bindPriceOverview, contractExplorerUrl, formatL1,
      document,
      window: { confirm: () => true, addEventListener: windowEvents.addEventListener.bind(windowEvents),
        localStorage: storage, matchMedia: () => media,
        location: { href: 'http://localhost/?name=' + encodeURIComponent(name) }, history: { replaceState() {} } },
      URL, setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer; },
      clearTimeout: id => timers.delete(id), clearInterval() {}, performance: { now: () => 0 },
      setInterval: () => ++countdownStarts,
      walletNetworkMode: genesisMode ? 'production' : 'local',
      genesisTransactionMode: () => genesisMode, isGenesisTransactionSession: wallet => wallet.chainId === '0x1d' && Boolean(wallet.account),
      genesisRegistry: { chainId: 29n, deployment: genesisDeployment },
      localRegistry: { rpcUrl: 'http://127.0.0.1:8545', address: session.account, chainId: 31337n },
      getWalletSession: () => session, onWalletSessionChange: handler => { sessionChanged = handler; },
      normalizeInput, isShortNameReserved,
      async recheckWalletAuthorization(expected) {
        assert.equal(expected, session);
        if (accessLost) {
          session = { ...session, account: '' };
          sessionChanged();
          return 'accessLost';
        }
      },
      createRegistry: async () => ({ snapshot: async () => ({
        timestamp: blockTime, blockNumber: 1n, idOf: async () => 1n, available: async () => available,
        shortNamesReleaseAt: async () => openingTime,
        ownerOf: async () => registeredOwner, resolve: async () => zero, expiries: async () => expiry,
        rentPrice: async (label, years) => {
          if (label.length < 3) {
            shortPriceRequests.push([label, years]);
            if (openingTime === 0n || blockTime < openingTime) throw new Error('Reserved quote unavailable');
            return shortPrices[label] * BigInt(years);
          }
          assert.equal(label, 'lucas');
          requestedYears.push(years);
          return years === 5 ? 9n * unit + 1n : 2n * unit;
        }
      }) }),
      pendingOperationKey, TransactionLockBusyError,
      verifyCommitmentTransaction: hash => verifyHash(hash),
      verifyRevealTransaction: hash => verifyReveal(hash),
      checkPendingCommitment: async () => {
        checks++;
        if (walletOpen) throw new TransactionLockBusyError();
        if (pendingCheck) {
          const check = pendingCheck;
          pendingCheck = null;
          return check.promise;
        }
        return saved;
      },
      recoverAddressChange: async () => ({ state: 'none' }),
      recoverRenewal: async () => ({ state: 'none' }),
      recoverTransfer: async () => ({ state: 'none' }),
      submitCommitment: async ({ label, numYears }, onStage) => {
        reportStage = onStage;
        if (walletOpen) throw new TransactionLockBusyError();
        if (commitRequest) {
          walletOpen = true;
          try { await commitRequest; } finally { walletOpen = false; }
        }
        saved = { state: commitOutcome, label, numYears };
        return { ...saved, signingUnauthorized, detail: signingUnauthorized ? 'Commit signing was unauthorized (4100). The submission remains unresolved.' : '' };
      },
      discardPendingRegistration: async () => {
        if (discardBusy) throw new TransactionLockBusyError();
        assert.equal(saved.state, 'rejected');
        saved = { state: 'none' };
      },
      quoteRegistration: async () => ({ ...saved, price: '1' }),
      completeRegistration: async () => {
        saved = { ...saved, revealRejected: true };
        return { ...saved, state: 'revealRejected', revealRejected: false };
      }
    });
    await new Promise(resolve => setImmediate(resolve));
    const form = find(results, node => node.className === 'set-address-form registration-form');
    const panel = results.siblings.find(node => node.className?.startsWith('search-result-card'));
    return { form, duration: find(form, node => node.children.length === 10),
      price: find(form, node => node.id === 'registration-price'),
      commit: find(form, node => node.type === 'submit'), panel, timers, searchStatus: nodes['search-status'],
      toggle, nav, firstLink, media, document, results, windowEvents, sessionChanged };
  }
  const page = await openPage();
  assert.equal(page.searchStatus.textContent, 'lucas.gl1. Available.');
  assert.equal(page.panel.className, 'search-result-card commitment-empty');
  assert.equal(find(page.results, node => node.textContent === 'Annual price'), undefined);
  page.toggle.handlers.click();
  assert.equal(page.toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(page.document.activeElement, page.firstLink);
  page.nav.handlers.keydown({ key: 'Escape' });
  assert.equal(page.toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(page.document.activeElement, page.toggle);
  page.toggle.handlers.click();
  page.media.handlers.change({ matches: false });
  assert.equal(page.toggle.getAttribute('aria-expanded'), 'false');
  page.media.handlers.change({ matches: true });
  assert.equal(page.document.activeElement, page.toggle);
  assert.deepEqual(page.nav.style, {});
  assert.equal(page.duration.value, '1');
  assert.deepEqual(page.duration.children.map(option => Number(option.value)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  page.duration.value = '5';
  await page.duration.handlers.change();
  assert.equal(requestedYears.at(-1), 5);
  assert.match(page.price.textContent, /9\.000000000000000001 L1/);
  assert.doesNotMatch(page.price.textContent, /wei/);
  assert(find(page.form, node => node.textContent === 'Network gas fees apply.'));
  assert.equal(page.commit.textContent, 'Commit name · 5 years · Local Anvil');
  await page.form.handlers.submit(event);
  assert.equal(saved.numYears, 5);
  const restored = await openPage();
  assert.equal(restored.duration.value, '5');
  assert.equal(restored.duration.disabled, true);
  assert.equal(restored.commit.disabled, true);
  assert.equal(restored.panel.className, 'search-result-card');

  await t.test('account changes hide old registration state and ignore late recovery', async () => {
    const originalSession = session;
    const page = await openPage();
    const original = saved;
    const check = Promise.withResolvers();
    pendingCheck = check;
    const button = find(page.panel, node => node.textContent === 'Check pending commitment');
    const recovery = button.handlers.click();
    session = { ...session, account: '0x' + 'b'.repeat(40) };
    page.sessionChanged();
    assert.doesNotMatch(page.panel.children[0].textContent, /lucas\.gl1/);
    check.resolve(original);
    await recovery;
    assert.doesNotMatch(page.panel.children[0].textContent, /lucas\.gl1/);
    assert.equal(saved, original);
    saved = { state: 'none' };
    await button.handlers.click();
    assert.match(page.panel.children[0].textContent, /No pending commitment/);
    session = originalSession;
  });

  await t.test('a signing authorization failure keeps pending recovery accessible across reload', async () => {
    saved = { state: 'none' };
    const page = await openPage();
    signingUnauthorized = true;
    commitOutcome = 'unknown';
    await page.form.handlers.submit(event);
    assert.ok(session.account);
    assert.match(page.panel.children[0].textContent, /signing was unauthorized/);
    assert.doesNotMatch(page.panel.children[0].textContent, /Reconnect Wallet/);
    const reloaded = await openPage();
    assert.equal(reloaded.commit.disabled, true);
    assert.match(reloaded.panel.children[0].textContent, /Submission outcome unknown/);
    const previousChecks = checks;
    await find(reloaded.panel, node => node.textContent === 'Check pending commitment').handlers.click();
    assert.equal(checks, previousChecks + 1);
    signingUnauthorized = false;
  });

  await t.test('verified account access loss prompts reconnect while preserving the saved attempt', async () => {
    const originalSession = session;
    saved = { state: 'none' };
    const page = await openPage();
    signingUnauthorized = accessLost = true;
    commitOutcome = 'unknown';
    await page.form.handlers.submit(event);
    assert.equal(session.account, '');
    assert.match(page.panel.children[0].textContent, /signing was unauthorized \(4100\).*access was lost.*Reconnect Wallet/);
    assert.equal(page.commit.disabled, true);
    assert.deepEqual({ ...saved }, { state: 'unknown', label: 'lucas', numYears: 1 });
    assert.equal(page.timers.size, 0);
    signingUnauthorized = accessLost = false;
    session = originalSession;
  });

  saved = { state: 'none' };
  await t.test('commit distinguishes preflight, wallet approval, mining and verified confirmation', async () => {
    const page = await openPage();
    const finish = Promise.withResolvers();
    commitRequest = finish.promise;
    commitOutcome = 'waiting';
    const submission = page.form.handlers.submit(event);
    assert.match(page.panel.children[0].textContent, /Verifying transaction prerequisites/);
    reportStage('wallet');
    assert.match(page.panel.children[0].textContent, /Waiting for wallet confirmation/);
    reportStage('blockchain');
    assert.match(page.panel.children[0].textContent, /Waiting for blockchain confirmation/);
    finish.resolve();
    await submission;
    commitRequest = null;
    assert.match(page.panel.children[0].textContent, /Commit transaction confirmed/);
  });

  await t.test('provisional Commit or Reveal shows finality pending and keeps registration controls blocked', async () => {
    for (const state of ['finalityPending', 'revealFinalityPending']) {
      saved = { state, label: 'lucas', numYears: 1 };
      const page = await openPage();
      assert.match(page.panel.children[0].textContent, /Waiting for Local Anvil/);
      assert.equal(page.commit.disabled, true);
      assert.equal(find(page.panel, node => node.textContent === 'Complete registration').hidden, true);
      assert.equal(find(page.panel, node => node.textContent.startsWith('Discard')).hidden, true);
      assert.ok(page.timers.size > 0);
    }
  });

  await t.test('Genesis discovery and verification keep polling with neutral copy and locked actions', async () => {
    const originalSession = session;
    session = { ...session, chainId: '0x1d' };
    try {
      saved = { state: 'commitScanning', label: 'lucas', numYears: 1 };
      const page = await openPage('lucas.gl1', 'private');
      const check = find(page.panel, node => node.textContent === 'Check pending commitment');
      const reveal = find(page.panel, node => node.textContent === 'Complete registration');
      const discard = find(page.panel, node => node.textContent.startsWith('Discard'));
      const assertPending = message => {
        assert.match(page.panel.children[0].textContent, message);
        assert.doesNotMatch(page.panel.children[0].textContent, /confirmed/i);
        assert.equal(page.commit.disabled, true);
        assert.equal(reveal.hidden, true);
        assert.equal(discard.hidden, true);
        assert.equal(page.timers.size, 1);
      };
      assertPending(/Searching on-chain history/);

      saved.state = 'commitCandidatePending';
      const [timer, poll] = page.timers.entries().next().value;
      page.timers.delete(timer);
      const beforePoll = checks;
      await poll();
      assert.equal(checks, beforePoll + 1);
      assertPending(/Found a possible Commit.*Checking its receipt/);

      for (const error of ['Recovery time budget reached', 'Genesis RPCs disagree']) {
        const delayed = Promise.withResolvers();
        pendingCheck = delayed;
        const manual = check.handlers.click();
        delayed.reject(new Error(error));
        await manual;
        assertPending(new RegExp(error));
      }

      saved.state = 'historyPending';
      await check.handlers.click();
      assertPending(/Checking the commitment history and reveal eligibility/);

      saved.state = 'expiredCommitUnbound';
      await check.handlers.click();
      assert.match(page.panel.children[0].textContent, /expired at the checked block.*wallet submission is still unresolved/);
      assert.doesNotMatch(page.panel.children[0].textContent, /Discard/);
      assert.equal(page.commit.disabled, true);
      assert.equal(reveal.hidden, true);
      assert.equal(discard.hidden, true);

      saved.state = 'committed';
      await check.handlers.click();
      assert.equal(reveal.hidden, false);
      assert.equal(discard.hidden, true);

      saved.state = 'expired';
      await check.handlers.click();
      assert.equal(reveal.hidden, true);
      assert.equal(discard.hidden, false);

      saved.state = 'revealUnknown';
      await check.handlers.click();
      assertPending(/Transaction outcome unknown.*before submitting again/);

      saved.state = 'revealPending';
      await check.handlers.click();
      assertPending(/Waiting for block inclusion.*both RPC providers.*Do not submit again/);
      assert.doesNotMatch(page.panel.children[0].textContent, /unknown|Anvil/i);

      saved.state = 'revealFinalityPending';
      await check.handlers.click();
      assertPending(/Included in a block.*both RPC providers/);
      assert.doesNotMatch(page.panel.children[0].textContent, /Anvil/i);
    } finally {
      session = originalSession;
    }
  });

  saved = { state: 'none' };
  commitOutcome = 'rejected';
  const rejected = await openPage();
  const before = checks;
  await rejected.form.handlers.submit(event);
  assert.equal(checks, before);
  assert.match(rejected.panel.children[0].textContent, /Wallet request declined/);
  assert.equal(find(rejected.panel, node => node.textContent === 'Discard unsubmitted attempt').hidden, false);
  assert.match((await openPage()).panel.children[0].textContent, /Wallet request declined/);

  await t.test('rejection and discard re-enable Commit in both open tabs without reload', async () => {
    saved = { state: 'none' };
    const first = await openPage();
    const second = await openPage();
    const reply = Promise.withResolvers();
    commitRequest = reply.promise;
    const submitted = first.form.handlers.submit(event);
    await second.form.handlers.submit(event);
    assert.match(second.panel.children[0].textContent, /operation is in progress/);
    reply.resolve();
    await submitted;
    commitRequest = null;
    assert.match(first.panel.children[0].textContent, /Wallet request declined/);
    assert.equal(first.commit.disabled, true);

    const stored = { key: storageKey, storageArea: storage };
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const before = checks;
    second.windowEvents.handlers.storage({ ...stored, key: storageKey + ':other' });
    second.windowEvents.handlers.storage({ ...stored, storageArea: {} });
    assert.equal(checks, before);
    second.windowEvents.handlers.storage({ ...stored, newValue: null });
    await flush();
    assert.match(second.panel.children[0].textContent, /Wallet request declined/);
    assert.doesNotMatch(second.panel.children[0].textContent, /operation is in progress/);
    assert.equal(second.commit.disabled, true, 'a storage event does not override the verified record');

    const discard = find(first.panel, node => node.textContent === 'Discard unsubmitted attempt');
    discardBusy = true;
    await discard.handlers.click();
    assert.equal(first.commit.disabled, true);
    assert.equal(first.timers.size, 1);
    discardBusy = false;
    await first.timers.values().next().value();
    assert.equal(discard.hidden, false, 'contention retries the status check, not discard');
    assert.equal(saved.state, 'rejected');
    await discard.handlers.click();
    assert.equal(first.commit.disabled, false);
    assert.equal(first.duration.disabled, false);
    assert.equal(discard.hidden, true);
    second.windowEvents.handlers.storage({ ...stored, newValue: null });
    await flush();
    assert.equal(second.commit.disabled, false);
    assert.equal(second.duration.disabled, false);
    assert.match(second.panel.children[0].textContent, /No pending commitment/);
  });

  saved = { state: 'committed', label: 'lucas', numYears: 5 };
  const reveal = await openPage();
  const complete = find(reveal.panel, node => node.textContent === 'Complete registration');
  await complete.handlers.click();
  assert.match(reveal.panel.children[0].textContent, /Wallet request declined/);
  assert.equal(complete.hidden, true);
  assert.equal(reveal.timers.size, 1);
  await reveal.timers.values().next().value();
  assert.match(reveal.panel.children[0].textContent, /Wallet request declined.*Ready to register/);
  assert.equal(complete.hidden, false);

  saved = { state: 'waiting', label: 'lucas', numYears: 5, blockTimestamp: '1000', revealAfter: '1060' };
  const waiting = await openPage();
  const starts = countdownStarts;
  const countdown = find(waiting.panel, node => node.className === 'registration-countdown');
  assert.equal(countdown.textContent, '01:00');
  await waiting.timers.values().next().value();
  assert.equal(countdownStarts, starts);
  assert.equal(countdown.textContent, '01:00');

  saved = { state: 'none' };
  commitOutcome = 'unknown';
  const uncertain = await openPage();
  await uncertain.form.handlers.submit(event);
  assert.match(uncertain.panel.children[0].textContent, /Submission outcome unknown/);
  assert.equal(uncertain.commit.disabled, true);
  assert.equal(uncertain.timers.size, 1);
  assert.equal(uncertain.panel.className, 'search-result-card');

  await t.test('unresolved Commit and Reveal share the hash form and keep unlinked candidates pending', async () => {
    let checks = 0;
    const hash = '0x' + 'a'.repeat(64);
    verifyHash = async candidate => {
      assert.equal(candidate, hash);
      checks++;
      return { state: 'candidateReverted' };
    };
    const open = find(uncertain.panel, node => node.textContent === 'Verify transaction hash');
    assert.equal(open.hidden, false);
    open.handlers.click();
    const form = find(uncertain.panel, node => node.id === 'commit-hash-verification');
    const field = find(form, node => node.type === 'text');
    const feedback = find(form, node => node.id === 'commit-hash-feedback');
    field.value = '0x1234';
    await form.handlers.submit(event);
    assert.match(feedback.textContent, /64 hexadecimal digits/);
    assert.equal(checks, 0);
    field.value = hash;
    await form.handlers.submit(event);
    assert.match(feedback.textContent, /included with a revert.*still unresolved/);
    assert.equal(checks, 1);
    assert.equal(find(uncertain.panel, node => node.textContent === 'Discard invalid attempt').hidden, true);
    saved = { label: 'lucas', numYears: 1, state: 'revealUnknown' };
    const reveal = await openPage();
    const verifyRevealButton = find(reveal.panel, node => node.textContent === 'Verify transaction hash');
    assert.equal(verifyRevealButton.hidden, false);
    verifyRevealButton.handlers.click();
    verifyReveal = async candidate => {
      assert.equal(candidate, hash);
      return { state: 'candidateConfirmed' };
    };
    const revealForm = find(reveal.panel, node => node.id === 'commit-hash-verification');
    find(revealForm, node => node.type === 'text').value = hash;
    await revealForm.handlers.submit(event);
    assert.match(find(revealForm, node => node.id === 'commit-hash-feedback').textContent, /included successfully.*still unresolved/);
    assert.equal(checks, 1, 'Reveal verification did not use the Commit handler');
    assert.equal(find(reveal.panel, node => node.textContent === 'Complete registration').hidden, true);
    assert.equal(verifyRevealButton.hidden, false);
  });

  await t.test('automatic discovery reports progress without unlocking an unresolved Commit', async () => {
    const previous = saved;
    saved = { state: 'unknown', label: 'lucas', numYears: 1, discovery: { block: '0x10', complete: false } };
    const page = await openPage();
    assert.match(page.panel.children[0].textContent, /Commit search reached block 16/);
    assert.equal(find(page.panel, node => node.textContent === 'Verify transaction hash').hidden, false);
    saved = { ...saved, discovery: { block: '0x11', complete: true } };
    await find(page.panel, node => node.textContent === 'Check pending commitment').handlers.click();
    assert.match(page.panel.children[0].textContent, /No matching Commit found through block 17.*attempt remains unresolved/);
    assert.equal(find(page.panel, node => node.textContent === 'Verify transaction hash').hidden, false);
    assert.equal(find(page.panel, node => node.textContent === 'Discard invalid attempt').hidden, true);
    assert.equal(page.commit.disabled, true);
    saved = previous;
  });

  await t.test('paused Genesis reload and storage changes check pending registration without enabling Reveal', async () => {
    const originalSession = session;
    const previous = saved;
    session = { ...session, chainId: '0x1d' };
    try {
      saved = { state: 'committed', label: 'lucas', numYears: 1 };
      const page = await openPage('lucas.gl1', 'paused');
      assert.equal(page.form, undefined);
      const reveal = find(page.panel, node => node.textContent === 'Complete registration');
      assert.equal(reveal.hidden, true);
      assert.match(page.panel.children[0].textContent, /Completing registration is paused/);
      assert(find(page.panel, node => /original browser profile, site origin, and wallet account/.test(node.textContent)));
      await reveal.handlers.click();
      assert.equal(saved.revealRejected, undefined);
      const event = { storageArea: storage, key: storageKey };
      const before = checks;
      page.windowEvents.handlers.storage(event);
      assert.equal(checks, before);
      saved = { ...saved, state: 'revealFinalityPending' };
      page.windowEvents.handlers.storage({ ...event, key: pendingOperationKey('registration', {
        account: session.account, contract: genesisDeployment.address, deploymentTxHash: genesisDeployment.deploymentTxHash,
        chainId: session.chainId
      }) });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(checks, before + 1);
      assert.match(page.panel.children[0].textContent, /Included in a block.*both RPC providers/);
      assert.equal(reveal.hidden, true);
    } finally {
      session = originalSession;
      saved = previous;
    }
  });

  registeredOwner = '0x' + 'b'.repeat(40);
  expiry = 100n;
  blockTime = 100n + 30n * 86400n + 1n;
  const expired = await openPage();
  assert.equal(expired.searchStatus.textContent, 'lucas.gl1. Available for re-registration.');
  assert(find(expired.results, node => node.textContent === 'Previous owner'));
  assert.equal(find(expired.results, node => node.textContent === 'Owner'), undefined);
  assert.equal(find(expired.results, node => node.textContent === 'Annual price'), undefined);
  available = false;
  blockTime--;
  const grace = await openPage();
  assert.equal(grace.searchStatus.textContent, 'lucas.gl1. Expired · Grace Period.');
  assert(find(grace.results, node => node.textContent === 'Owner'));
  blockTime = expiry;
  const active = await openPage();
  assert.equal(active.searchStatus.textContent, 'lucas.gl1. Active.');

  await t.test('short-name search skips reserved quotes and shows live annual prices at opening', async () => {
    saved = { state: 'none' };
    registeredOwner = null;
    available = true;
    blockTime = 99n;
    const unscheduled = await openPage('a.gl1');
    assert.equal(unscheduled.searchStatus.textContent, 'a.gl1. Reserved.');
    assert.equal(unscheduled.form, undefined);
    openingTime = 100n;
    const scheduled = await openPage('a0');
    assert.equal(scheduled.searchStatus.textContent, 'a0.gl1. Reserved.');
    assert.equal(scheduled.form, undefined);
    assert.deepEqual(shortPriceRequests, []);

    blockTime = openingTime;
    const one = await openPage('a.gl1');
    assert.equal(one.searchStatus.textContent, 'a.gl1. Available.');
    assert.equal(one.price.textContent, 'Annual price 41.000000000000000001 L1');
    assert.equal(one.commit.disabled, false);
    const two = await openPage('a0.gl1');
    assert.equal(two.price.textContent, 'Annual price 23 L1');
    shortPrices = { ...shortPrices, a0: 29n * unit };
    two.duration.value = '2';
    await two.duration.handlers.change();
    assert.equal(two.price.textContent, 'Registration price 58 L1 · Annual price 29 L1');
    assert.deepEqual(shortPriceRequests, [['a', 1], ['a0', 1], ['a0', 2], ['a0', 1]]);
  });
});

test('My Names is on demand, clears stale rows on session changes and links to name search', async () => {
  const source = readFileSync(new URL('../src/js/app.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, '');
  const htmlIds = ['search-form', 'search-input', 'search-result-area', 'search-status', 'my-names-status',
    'my-names-list', 'my-names-load', 'my-names-continue'];
  const nodes = Object.fromEntries(htmlIds.map(id => [id, new Element()]));
  const list = nodes['my-names-list'], load = nodes['my-names-load'], status = nodes['my-names-status'];
  const address = '0x' + 'a'.repeat(40);
  const other = '0x' + 'b'.repeat(40);
  let session = { account: '', chainId: null };
  const listeners = [];
  let inFlight, reads = 0;
  const replies = [];
  const result = { target: { blockNumber: 4n }, balance: 2n, owned: new Set([1n]), canContinue: true,
    details: new Map([[1n, { label: 'a', expiry: 90n, resolved: address, status: 'Active' }]]) };
  runInNewContext(source, {
    bindPriceOverview, contractExplorerUrl, formatL1,
    document: {
      getElementById: id => nodes[id], querySelector: selector => selector === '#my-names' ? new Element() : null,
      querySelectorAll: () => [], createElement: () => new Element(), addEventListener: (_name, handler) => handler()
    },
    window: { addEventListener() {}, location: { href: 'http://localhost/' } },
    walletNetworkMode: 'local', localRegistry: { address, rpcUrl: 'http://127.0.0.1:8545', chainId: 31337n },
    URL, AbortController, setTimeout: () => 0, clearTimeout() {}, clearInterval() {}, normalizeInput, isShortNameReserved,
    getWalletSession: () => session, onWalletSessionChange: listener => listeners.push(listener),
    createRegistry: async () => ({}),
    readMyNames: async (_registry, { signal }) => {
      reads++;
      const reply = Promise.withResolvers();
      inFlight = { signal, ...reply };
      replies.push(inFlight);
      return reply.promise;
    }
  });
  const changeSession = (account, chainId) => {
    session = { account, chainId };
    listeners.forEach(listener => listener());
  };
  assert.equal(load.disabled, true);
  changeSession(address, '0x7a69');
  assert.equal(load.disabled, false);
  assert.equal(reads, 0);

  const oldRequest = load.handlers.click();
  await new Promise(resolve => setImmediate(resolve));
  changeSession(other, '0x7a69');
  assert.equal(replies[0].signal.aborted, true);
  replies[0].resolve(result);
  await oldRequest;
  assert.equal(list.hidden, true);
  const wrongChainRequest = load.handlers.click();
  await new Promise(resolve => setImmediate(resolve));
  changeSession(other, '0x1d');
  inFlight.resolve(result);
  await wrongChainRequest;
  assert.equal(load.disabled, true);
  assert.equal(list.hidden, true);

  changeSession(address, '0x7a69');
  const current = load.handlers.click();
  await new Promise(resolve => setImmediate(resolve));
  inFlight.resolve(result);
  await current;
  assert.equal(status.textContent, '1 of 2 names verified · Block 4');
  assert.equal(list.hidden, false);
  const row = list.children[0];
  assert.equal(new URL(row.children[0].href).searchParams.get('name'), 'a.gl1');
  assert.match(row.children[1].textContent, /Active · Expires/);
  assert.equal(row.children[2].textContent, 'Resolution ' + address);
  changeSession('', null);
  assert.equal(list.hidden, true);
  assert.equal(list.children.length, 0);
});
