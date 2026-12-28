import { bindPriceOverview, contractExplorerUrl, formatL1 } from './price-overview.js';
import { createRegistry, isShortNameReserved, normalizeName as normalizeInput } from './registry.js';
import { readMyNames } from './my-names.js';
import { genesisTransactionMode, isGenesisTransactionSession, localRegistry, walletNetworkMode } from './registry.local.js';
import { checkGenesisConnection, genesisRegistry } from './registry.production.js';
import { getWalletSession, onWalletSessionChange, recheckWalletAuthorization } from './wallet.js';
import { submitCommitment, checkPendingCommitment, verifyCommitmentTransaction, verifyRevealTransaction, discardPendingRegistration, quoteRegistration, completeRegistration, RegistrationQuoteChangedError } from './registration.js';
import { quoteAddressChange, quoteClearAddress, submitAddressChange, recoverAddressChange, PendingAddressChangeError } from './set-address.js';
import { quoteRenewal, submitRenewal, recoverRenewal } from './renewal.js';
import { validateTransferRecipient, quoteTransfer, submitTransfer, recoverTransfer } from './transfer.js';
import { pendingOperationKey, PendingTransactionError, TransactionLockBusyError } from './transaction-coordination.js';
import { bindPrimaryName } from './primary-name-ui.js';

document.addEventListener('DOMContentLoaded', () => {
  const searchForm = document.getElementById('search-form');
  const searchInput = document.getElementById('search-input');
  const searchStatus = document.getElementById('search-status');
  const searchMode = document.getElementById('search-mode');
  const searchRules = document.getElementById('search-rules');
  const searchModeHint = document.getElementById('search-mode-hint');
  const searchResultArea = document.getElementById('search-result-area');
  const mobileToggle = document.getElementById('mobile-toggle');
  const navLinks = document.querySelector('.nav-links');
  const local = walletNetworkMode === 'local';
  const genesisMode = local ? null : genesisTransactionMode();
  const privateGenesis = genesisMode === 'private';
  const paused = genesisMode === 'paused';
  const readOnly = !local && !genesisMode;
  const canSign = local || privateGenesis || genesisMode === 'public';
  const networkName = local ? 'Local Anvil' : 'Genesis L1';
  const chainId = local ? '0x7a69' : '0x1d';
  const settlementDelay = local ? 3000 : 15000;
  const genesisPending = 'Waiting for block inclusion or confirmation from both RPC providers. This can take several blocks. Do not submit again.';
  const genesisFinality = 'Included in a block. Waiting for confirmation from both RPC providers. Do not submit again.';
  const unknownOutcome = 'Transaction outcome unknown. Check your wallet and status before submitting again.';
  const verifyBeforeWallet = 'Verifying on ' + networkName + '. Confirm in your wallet when prompted.';
  const chainNumber = local ? 31337n : genesisRegistry.chainId;
  const deployment = local ? localRegistry : genesisRegistry.deployment;
  const searchPrompt = local ? 'Submit a name to read the local registry.'
    : privateGenesis ? 'Genesis L1 private test. Transactions spend real L1.'
      : paused ? 'Genesis L1 transactions are paused. You can still check pending operations.'
        : canSign ? 'Search .gl1 names on Genesis L1. Transactions spend real L1.'
          : 'Search .gl1 names on Genesis L1. Registration and name management are disabled.';
  const zeroAddress = '0x' + '0'.repeat(40);
  const managementForms = new Map();
  let updateRegistrationControls = () => {};
  let searchVersion = 0;
  let renderedLabel = '';
  let selectedMode = 'name';
  const reverseSupported = Boolean(deployment &&
    (!local || localRegistry.abiVersion === '5.1'));
  bindMobileNavigation();

  const priceOverviewRoot = !local && deployment && document.getElementById('price-overview');
  const priceOverview = priceOverviewRoot ? bindPriceOverview({
    root: priceOverviewRoot, page: document,
    readSnapshot: async () => (await readSearchRegistry()).snapshot,
    source: 'Genesis L1 registry · ' + new URL(genesisRegistry.rpcUrl).hostname
  }) : null;

  if (readOnly || !deployment) {
    document.getElementById('my-names-network').textContent = networkName;
    document.getElementById('my-names-status').textContent = deployment
      ? 'Wallet name management is disabled on Genesis L1.' : 'Registry not deployed.';
    document.getElementById('my-names-load').disabled = true;
    document.getElementById('my-names-continue').hidden = true;
    if (deployment) {
      searchInput.placeholder = 'Search for a .gl1 name';
      bindSearch();
      return;
    }

    searchInput.disabled = true;
    searchForm.querySelector('[type="submit"]').disabled = true;
    searchForm.addEventListener('submit', event => event.preventDefault());

    const card = element('div', 'search-result-card', '');
    const title = element('h2', 'result-name', 'Genesis L1 · Read-only');
    const status = element('p', 'result-meta-note', '');
    status.setAttribute('role', 'status');
    const check = element('button', 'btn registration-secondary name-action', 'Check connection');
    check.type = 'button';
    async function checkConnection() {
      if (check.disabled) return;
      check.disabled = true;
      status.textContent = 'Checking Genesis L1 RPC…';
      try {
        const { chainId, blockNumber } = await checkGenesisConnection();
        status.textContent = 'Genesis L1 reachable · Chain ID ' + chainId + ' · Block ' + blockNumber;
      } catch (error) {
        status.textContent = error.message;
      } finally {
        check.disabled = false;
      }
    }
    check.addEventListener('click', checkConnection);
    card.append(title, element('p', 'demo-disclaimer-banner', 'Registry not deployed.'), status, check);
    searchResultArea.replaceChildren(card);
    checkConnection();
    return;
  }

  let refreshPrimaryName = () => {};
  let commitBusy = false;
  let hashVerificationBusy = false;
  let commitStatusVersion = 0;
  let statusTimer = null;
  let checkingStatus = false;
  let commitmentStorageChanged = false;
  let countdownTimer = null;
  let countdownAnchor = null;
  let lastProgress = null;
  let addressBusy = false;
  let addressPending = false;
  let addressTimer = null;
  let addressVersion = 0;
  let addressControls = null;
  let transferTimer;
  let transferVersion = 0;
  let transferBusy = false;
  let transferPending = false;

  function bindManagementForm(action, form, focusTarget, cancel, onOpen = () => {}, onClose = () => {}) {
    const entry = { action, form, onClose };
    managementForms.set(form, entry);
    action.setAttribute('aria-expanded', 'false');
    function close() {
      form.hidden = true;
      action.setAttribute('aria-expanded', 'false');
      onClose();
    }
    action.addEventListener('click', () => {
      if (!form.hidden) { close(); return; }
      for (const other of managementForms.values()) {
        other.form.hidden = true;
        other.action.setAttribute('aria-expanded', 'false');
        other.onClose();
      }
      form.hidden = false;
      action.setAttribute('aria-expanded', 'true');
      focusTarget.focus();
      onOpen();
    });
    cancel.addEventListener('click', () => { close(); action.focus(); });
  }

  function submissionInProgress() {
    return addressBusy || transferBusy || renewalBusy || commitBusy || hashVerificationBusy;
  }
  const busyMessage = 'Another wallet operation is in progress. Check its status before trying again.';
  const recoveryRetryDelay = 3000;
  function isCurrentTransactionSession(session) {
    return Boolean(session.account) && session.chainId === chainId && session === getWalletSession()
      && (local || isGenesisTransactionSession(session));
  }
  function createHashVerification(id, verify, onSettled, getVersion) {
    const button = element('button', 'btn registration-secondary name-action', 'Verify transaction hash');
    button.type = 'button';
    button.setAttribute('aria-expanded', 'false');
    const controls = element('div', 'set-address-controls', '');
    const form = element('form', 'set-address-form', '');
    form.id = id + '-hash-verification';
    form.hidden = true;
    button.setAttribute('aria-controls', form.id);
    const label = element('label', 'address-type-tag', 'Transaction hash');
    const input = element('input', 'search-input', '');
    input.type = 'text';
    input.placeholder = '0x…';
    input.autocomplete = 'off';
    input.spellcheck = false;
    const feedback = element('p', 'result-meta-note registry-address', '');
    feedback.id = id + '-hash-feedback';
    feedback.setAttribute('role', 'status');
    input.setAttribute('aria-describedby', feedback.id);
    const submit = element('button', 'btn registration-secondary', 'Check hash');
    submit.type = 'submit';
    label.append(input);
    form.append(label, submit, feedback);
    controls.append(form);

    let operation;
    function close() {
      form.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      input.value = feedback.textContent = '';
      input.removeAttribute('aria-invalid');
    }
    function show(nextOperation) {
      if (operation !== nextOperation) close();
      operation = nextOperation;
      button.hidden = !operation;
      controls.hidden = !operation;
      if (operation) button.setAttribute('aria-label', 'Verify transaction hash for ' + operation);
    }
    show(null);
    button.addEventListener('click', () => {
      if (!form.hidden) { close(); return; }
      form.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      input.focus();
    });
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid');
      feedback.textContent = '';
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!operation || form.hidden || submit.disabled) return;
      const hash = input.value;
      if (hash.length !== 66 || !/^0x[0-9a-f]{64}$/i.test(hash)) {
        input.setAttribute('aria-invalid', 'true');
        feedback.textContent = 'Enter a transaction hash with 0x followed by 64 hexadecimal digits.';
        input.focus();
        return;
      }
      if (submissionInProgress() || checkingStatus) {
        feedback.textContent = 'Another wallet or status check is in progress. Try again when it finishes.';
        return;
      }
      const session = getWalletSession();
      const version = getVersion();
      const current = operation;
      const isCurrent = () => isCurrentTransactionSession(session) && version === getVersion() && current === operation;
      hashVerificationBusy = true;
      submit.disabled = button.disabled = input.disabled = true;
      feedback.textContent = 'Verifying the ' + current + ' transaction on ' + networkName + '…';
      try {
        const progress = await verify(hash, current);
        if (!isCurrent()) return;
        const message = {
          candidatePending: 'This candidate is pending. Check its hash again after it is mined.',
          candidateReverted: 'This candidate was included with a revert. The original wallet submission is still unresolved.',
          candidateConfirmed: 'This candidate was included successfully. The original wallet submission is still unresolved. Check its hash in your wallet.'
        }[progress.state];
        if (message) feedback.textContent = message;
        else onSettled(progress);
      } catch (error) {
        if (isCurrent()) feedback.textContent = error.message;
      } finally {
        hashVerificationBusy = false;
        submit.disabled = button.disabled = input.disabled = false;
        syncStoredCommitment();
      }
    });
    return { button, controls, show };
  }

  let latestConfirmation;
  function setManagementStatus(status, message, confirmed = false) {
    if (confirmed && latestConfirmation && latestConfirmation !== status) {
      latestConfirmation.textContent = '';
      latestConfirmation.hidden = true;
    }
    if (confirmed || latestConfirmation === status) latestConfirmation = confirmed ? status : undefined;
    status.textContent = message;
    status.hidden = !message;
  }

  let transferControls;
  const transferStatus = element('p', 'wallet-status registry-address transaction-status', '');
  transferStatus.hidden = true;
  transferStatus.setAttribute('role', 'status');
  const checkTransfer = element('button', 'btn registration-secondary', 'Check pending transfer');
  checkTransfer.type = 'button';
  checkTransfer.hidden = true;
  const transferVerification = createHashVerification('transfer', hash => recoverTransfer(hash), showTransfer, () => transferVersion);
  searchResultArea.after(transferStatus, checkTransfer, transferVerification.button, transferVerification.controls);

  function showTransfer(progress) {
    if (progress.state === 'success') refreshPrimaryName();
    clearTimeout(transferTimer);
    transferPending = ['pending', 'unknown', 'finalityPending'].includes(progress.state);
    const messages = {
      none: '', pending: !local ? genesisPending : 'Transfer pending confirmation.', unknown: !local ? unknownOutcome : 'Transfer outcome unknown. Check your wallet before retrying.',
      finalityPending: !local ? genesisFinality : 'Transfer receipt found. Waiting for Local Anvil finality.',
      reverted: 'Transfer reverted.', transactionCancelled: 'Transfer cancelled in the wallet.', success: 'Transfer confirmed.'
    };
    setManagementStatus(transferStatus, progress.state === 'none' ? '' : messages[progress.state]
      + (progress.detail ? ' ' + progress.detail : '') + (progress.hash ? ' Transaction: ' + progress.hash : ''),
      progress.state === 'success');
    checkTransfer.hidden = !transferPending;
    transferVerification.show(transferPending ? 'Transfer' : null);
    if (transferPending) transferTimer = setTimeout(checkTransferProgress, settlementDelay);
    if (selectedMode === 'name' && progress.state === 'success' && (!searchInput.value || normalizeInput(searchInput.value) === progress.label)) {
      searchInput.value = progress.label + '.gl1';
      search('replace');
    }
  }

  function showTransferError(error) {
    setManagementStatus(transferStatus, error.message);
    checkTransfer.hidden = false;
    transferPending ||= error instanceof PendingTransactionError;
    transferVerification.show(transferPending ? 'Transfer' : null);
  }

  async function checkTransferProgress() {
    clearTimeout(transferTimer);
    if (transferBusy || hashVerificationBusy) {
      transferTimer = setTimeout(checkTransferProgress, 500);
      return;
    }
    const version = ++transferVersion;
    const session = getWalletSession();
    try {
      const progress = await recoverTransfer();
      if (version === transferVersion) showTransfer(progress);
    } catch (error) {
      if (version !== transferVersion || session !== getWalletSession()) return;
      if (error instanceof TransactionLockBusyError && isCurrentTransactionSession(session)) {
        transferTimer = setTimeout(checkTransferProgress, recoveryRetryDelay);
        return;
      }
      showTransferError(error);
    }
  }
  checkTransfer.addEventListener('click', checkTransferProgress);
  let renewalTimer;
  let renewalVersion = 0;
  let renewalBusy = false;
  let renewalPending = false;
  let renewalControls;
  const renewalStatus = element('p', 'wallet-status registry-address transaction-status', '');
  renewalStatus.hidden = true;
  renewalStatus.setAttribute('role', 'status');
  const checkRenewal = element('button', 'btn registration-secondary', 'Check pending renewal');
  checkRenewal.type = 'button';
  checkRenewal.hidden = true;
  const renewalVerification = createHashVerification('renewal', hash => recoverRenewal(hash), showRenewal, () => renewalVersion);
  searchResultArea.after(renewalStatus, checkRenewal, renewalVerification.button, renewalVerification.controls);

  function showRenewal(progress) {
    if (progress.state === 'success') refreshPrimaryName();
    clearTimeout(renewalTimer);
    renewalPending = ['pending', 'unknown', 'finalityPending'].includes(progress.state);
    checkRenewal.hidden = !renewalPending;
    renewalVerification.show(renewalPending ? 'Renewal' : null);
    const messages = {
      none: '', pending: !local ? genesisPending : 'Renewal pending confirmation.', unknown: !local ? unknownOutcome : 'Renewal outcome unknown. Check your wallet before retrying.',
      finalityPending: !local ? genesisFinality : 'Renewal receipt found. Waiting for Local Anvil finality.',
      reverted: 'Renewal reverted. Review a fresh quote before retrying.',
      transactionCancelled: 'Renewal cancelled in the wallet. Review a fresh quote before retrying.', success: 'Renewal confirmed.'
    };
    setManagementStatus(renewalStatus, progress.state === 'none' ? '' : messages[progress.state]
      + (progress.detail ? ' ' + progress.detail : '') + (progress.hash ? ' Transaction: ' + progress.hash : ''),
      progress.state === 'success');
    if (renewalPending) renewalTimer = setTimeout(checkRenewalProgress, settlementDelay);
    if (selectedMode === 'name' && progress.state === 'success' && (!searchInput.value || normalizeInput(searchInput.value) === progress.label)) {
      searchInput.value = progress.label + '.gl1';
      search('replace');
    }
  }

  async function checkRenewalProgress() {
    if (renewalBusy || hashVerificationBusy) {
      clearTimeout(renewalTimer);
      renewalTimer = setTimeout(checkRenewalProgress, 500);
      return;
    }
    clearTimeout(renewalTimer);
    const version = ++renewalVersion;
    const session = getWalletSession();
    try {
      const progress = await recoverRenewal();
      if (version === renewalVersion) showRenewal(progress);
    } catch (error) {
      if (version !== renewalVersion || session !== getWalletSession()) return;
      if (error instanceof TransactionLockBusyError && isCurrentTransactionSession(session)) {
        renewalTimer = setTimeout(checkRenewalProgress, recoveryRetryDelay);
        return;
      }
      setManagementStatus(renewalStatus, error.message);
      checkRenewal.hidden = false;
    }
  }
  checkRenewal.addEventListener('click', checkRenewalProgress);
  const addressStatus = element('p', 'wallet-status registry-address transaction-status', '');
  addressStatus.hidden = true;
  addressStatus.setAttribute('role', 'status');
  addressStatus.setAttribute('aria-live', 'polite');
  const checkAddress = element('button', 'btn registration-secondary', 'Check pending address update');
  checkAddress.type = 'button';
  checkAddress.hidden = true;
  const addressVerification = createHashVerification('address', hash => recoverAddressChange(hash), showAddressProgress, () => addressVersion);
  searchResultArea.after(addressStatus, checkAddress, addressVerification.button, addressVerification.controls);
  function showAddressProgress(progress) {
    if (progress.state === 'success') refreshPrimaryName();
    addressPending = ['pending', 'unknown', 'finalityPending'].includes(progress.state);
    const messages = { none: '', pending: !local ? genesisPending : 'Address update pending.', unknown: !local ? unknownOutcome : 'Submission outcome unknown. Check your wallet before retrying.',
      finalityPending: !local ? genesisFinality : 'Address update receipt found. Waiting for Local Anvil finality.',
      success: progress.clearing ? 'Address cleared and verified.' : 'Address updated and verified.',
      reverted: 'Address update reverted. Review before retrying.',
      transactionCancelled: 'Address update cancelled in the wallet.' };
    setManagementStatus(addressStatus, progress.state === 'none' ? '' : networkName + ' · ' + messages[progress.state]
      + (progress.detail ? ' ' + progress.detail : '') + (progress.hash ? ' Transaction: ' + progress.hash : ''),
      progress.state === 'success');
    checkAddress.hidden = !addressPending;
    addressVerification.show(addressPending ? 'Set Address' : null);
    clearTimeout(addressTimer);
    if (addressPending) addressTimer = setTimeout(checkAddressProgress, settlementDelay);
    if (selectedMode === 'name' && (progress.state === 'success' || progress.state === 'reverted')) {
      searchInput.value = progress.label + '.gl1';
      search('replace');
    }
  }
  async function checkAddressProgress() {
    if (addressBusy || hashVerificationBusy) {
      if (isCurrentTransactionSession(getWalletSession())) {
        clearTimeout(addressTimer);
        addressTimer = setTimeout(checkAddressProgress, 500);
      }
      return;
    }
    const version = ++addressVersion;
    const session = getWalletSession();
    clearTimeout(addressTimer);
    try {
      const progress = await recoverAddressChange();
      if (version === addressVersion) showAddressProgress(progress);
    } catch (error) {
      if (version !== addressVersion || session !== getWalletSession()) return;
      if (error instanceof TransactionLockBusyError && isCurrentTransactionSession(session)) {
        addressTimer = setTimeout(checkAddressProgress, recoveryRetryDelay);
        return;
      }
      setManagementStatus(addressStatus, networkName + ' · ' + error.message);
      checkAddress.hidden = false;
    }
  }
  checkAddress.addEventListener('click', checkAddressProgress);
  function stopCountdown() {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
  function stopStatusPolling() {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  const commitPanel = element('div', 'search-result-card', '');
  const commitMessage = element('p', 'wallet-status', local
    ? 'Local Anvil commitments require a connected disposable wallet on chain 31337.'
    : privateGenesis ? 'Private mainnet testing requires an allowlisted wallet on Genesis L1 chain 29.'
      : 'Connect your Genesis L1 wallet on chain 29 to check pending registration.');
  commitMessage.setAttribute('role', 'status');
  const countdown = element('div', 'registration-countdown', '');
  countdown.hidden = true;
  countdown.setAttribute('aria-label', 'Estimated wait until blockchain maturity');
  const countdownExplanation = element('p', 'result-meta-note',
    'Why 60 seconds? This security step helps protect your chosen name from being copied by others before registration.');
  countdownExplanation.hidden = true;
  const countdownNote = element('p', 'result-meta-note', '');
  const commitDetails = element('p', 'result-meta-note registry-address', '');
  const checkCommit = element('button', 'btn registration-secondary name-action', 'Check pending commitment');
  const registrationVerification = createHashVerification('commit', (hash, operation) => operation === 'Reveal'
    ? verifyRevealTransaction(hash) : verifyCommitmentTransaction(hash), showCommitment, () => commitStatusVersion);
  const discardCommit = element('button', 'btn registration-destructive', 'Discard unsubmitted attempt');
  const complete = element('button', 'btn registration-primary', 'Complete registration');
  complete.type = 'button';
  complete.hidden = true;
  checkCommit.type = discardCommit.type = 'button';
  discardCommit.hidden = true;
  const actions = element('div', 'registration-actions', '');
  actions.append(checkCommit, registrationVerification.button, discardCommit, complete);
  commitPanel.append(commitMessage, countdown, countdownExplanation, countdownNote, commitDetails, actions, registrationVerification.controls);
  if (!local) {
    commitPanel.append(element('p', 'result-meta-note', 'To recover a pending operation, use the original browser profile, site origin, and wallet account. Keep your site data.'));
  }
  searchResultArea.after(commitPanel);

  function setCommitMessage(message) {
    commitPanel.className = 'search-result-card';
    if (commitMessage.textContent !== message) commitMessage.textContent = message;
  }

  function showCommitment(progress, feedback = '') {
    stopStatusPolling();
    lastProgress = progress;
    updateRegistrationControls();
    const description = {
      none: 'No pending commitment for this account.',
      prepared: 'Preparation saved; no wallet submission was started.',
      rejected: 'Wallet request declined. Discard this attempt to start again.',
      unknown: !local ? unknownOutcome : 'Submission outcome unknown. Check your wallet and pending status before proceeding.',
      pending: !local ? genesisPending : 'Waiting for blockchain confirmation of the commitment.',
      finalityPending: !local ? genesisFinality : 'Waiting for Local Anvil to finalize the commitment status.',
      reverted: 'Commit transaction reverted. Discard this attempt to start again.',
      transactionCancelled: 'Commit transaction cancelled in the wallet. Discard this attempt to start again.',
      waiting: 'Commit transaction confirmed. The minimum wait is 60 seconds from its block timestamp.',
      commitScanning: 'Searching on-chain history for a matching Commit. No receipt has been verified.',
      commitCandidatePending: 'Found a possible Commit. Checking its receipt and settlement.',
      historyPending: 'Checking the commitment history and reveal eligibility.',
      committed: paused ? 'Commitment verified. Completing registration is paused.' : 'Ready to register',
      expired: 'Commitment expired after its 24-hour window. Discard it to start again.',
      expiredCommitUnbound: 'Commitment expired at the checked block. The original wallet submission is still unresolved. Use Check pending commitment to check again.',
      cancelled: 'Commitment was cancelled on-chain. Discard this attempt to start again.',
      inactive: 'Commitment is no longer active. Check your wallet for a completed registration.',
      revealPending: !local ? genesisPending : 'Registration transaction pending. Check again after mining.',
      revealFinalityPending: !local ? genesisFinality : 'Registration receipt found. Waiting for Local Anvil finality.',
      revealUnknown: !local ? unknownOutcome : 'Registration outcome unknown. Check the wallet; another submission is blocked.',
      revealRejected: 'Wallet request declined. Rechecking the commitment…',
      revealReverted: 'Registration reverted. Rechecking the commitment…',
      revealCancelled: 'Registration cancelled in the wallet. Rechecking the commitment…',
      registered: 'Registration confirmed. Ownership, resolution and expiry refreshed.'
    };
    const discovery = progress.discovery;
    const discoveryStatus = discovery ? (discovery.complete
      ? ' No matching Commit found through block ' + BigInt(discovery.block) + '. The attempt remains unresolved.'
      : ' Commit search reached block ' + BigInt(discovery.block) + '. Searching remaining blocks…') : '';
    setCommitMessage(networkName + ' · ' + (progress.label ? progress.label + '.gl1 · ' + formatYears(progress.numYears) + ' · ' : '')
      + (progress.revealRejected ? 'Wallet request declined. ' : '') + description[progress.state]
      + (progress.detail ? ' ' + progress.detail : '')
      + discoveryStatus
      + (feedback ? ' ' + feedback : ''));
    if (progress.state === 'none' && !feedback) commitPanel.className = 'search-result-card commitment-empty';
    commitDetails.textContent = (progress.hash ? 'Transaction: ' + progress.hash : '')
      + (progress.expires ? ' · Deadline: ' + formatDate(BigInt(progress.expires)) : '')
      + (progress.blockTimestamp ? ' · Checked block time: ' + formatDate(BigInt(progress.blockTimestamp)) : '');
    countdown.hidden = progress.state !== 'waiting';
    countdownExplanation.hidden = progress.state !== 'waiting';
    if (progress.state === 'waiting' && progress.blockTimestamp && progress.revealAfter) {
      const key = progress.blockTimestamp + ':' + progress.revealAfter;
      if (countdownAnchor?.key !== key) {
        stopCountdown();
        countdownAnchor = { key, started: performance.now(),
          seconds: Number(BigInt(progress.revealAfter) - BigInt(progress.blockTimestamp)) };
        const tick = () => {
          const seconds = Math.max(0, Math.ceil(countdownAnchor.seconds - (performance.now() - countdownAnchor.started) / 1000));
          const display = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
          if (countdown.textContent !== display) countdown.textContent = display;
          countdownNote.textContent = seconds ? 'Estimated wait. Eligibility is verified on-chain.'
            : (local ? 'Waiting for a new blockchain timestamp. Anvil must mine a block to verify readiness.'
              : 'Waiting for a Genesis L1 block to verify readiness.');
          if (!seconds) stopCountdown();
        };
        tick();
        if (countdown.textContent !== '00:00') countdownTimer = setInterval(tick, 1000);
      }
    } else {
      stopCountdown();
      countdownAnchor = null;
      countdownNote.textContent = '';
    }
    commitMessage.style.overflowWrap = 'anywhere';
    const unsubmitted = ['prepared', 'rejected'].includes(progress.state);
    const pendingCommit = ['unknown', 'pending', 'commitScanning', 'commitCandidatePending'].includes(progress.state);
    const pendingReveal = ['revealUnknown', 'revealPending', 'revealFinalityPending'].includes(progress.state);
    registrationVerification.show(pendingCommit ? 'Commit' : pendingReveal ? 'Reveal' : null);
    discardCommit.hidden = !unsubmitted && !['expired', 'cancelled', 'reverted', 'transactionCancelled'].includes(progress.state);
    discardCommit.textContent = unsubmitted ? 'Discard unsubmitted attempt' : 'Discard invalid attempt';
    complete.hidden = !canSign || progress.state !== 'committed';
    if (pendingCommit || pendingReveal || ['finalityPending', 'waiting', 'historyPending', 'committed'].includes(progress.state)) {
      statusTimer = setTimeout(refreshCommitment, progress.state === 'committed' ? 15000 : settlementDelay);
    } else if (['revealRejected', 'revealReverted', 'revealCancelled'].includes(progress.state)) {
      const feedback = { revealRejected: '', revealReverted: 'Registration reverted.', revealCancelled: 'Registration cancelled in the wallet.' };
      statusTimer = setTimeout(() => refreshCommitment(feedback[progress.state]), 0);
    }
    if (progress.state === 'registered') {
      refreshPrimaryName();
      if (selectedMode === 'name') {
        searchInput.value = progress.label + '.gl1';
        search('replace');
      }
    }
  }

  async function refreshCommitment(feedback = '') {
    if (checkingStatus || commitBusy || hashVerificationBusy) {
      const session = getWalletSession();
      if (isCurrentTransactionSession(session)) {
        stopStatusPolling();
        statusTimer = setTimeout(() => refreshCommitment(feedback), 500);
      }
      return;
    }
    stopStatusPolling();
    checkingStatus = true;
    const version = ++commitStatusVersion;
    if (!lastProgress) setCommitMessage(networkName + ' · Checking the latest blockchain state…');
    try {
      const progress = await checkPendingCommitment();
      if (version === commitStatusVersion && !commitmentStorageChanged) showCommitment(progress, feedback);
    } catch (error) {
      if (version === commitStatusVersion) {
        complete.hidden = true;
        discardCommit.hidden = true;
        setCommitMessage(networkName + ' · ' + (feedback ? feedback + ' ' : '') + error.message);
        const session = getWalletSession();
        if (isCurrentTransactionSession(session)) {
          statusTimer = setTimeout(() => refreshCommitment(feedback), settlementDelay);
        }
      }
    } finally {
      checkingStatus = false;
      syncStoredCommitment();
    }
  }
  function syncStoredCommitment() {
    if (!commitmentStorageChanged || checkingStatus || commitBusy || hashVerificationBusy) return;
    commitmentStorageChanged = false;
    refreshCommitment();
  }
  window.addEventListener('storage', event => {
    const session = getWalletSession();
    if (!isCurrentTransactionSession(session) || !deployment.address) return;
    const key = pendingOperationKey('registration', {
      contract: deployment.address.toLowerCase(), account: session.account.toLowerCase(),
      ...(!local && { chainId, deploymentTxHash: deployment.deploymentTxHash })
    });
    if (event.key !== key || event.storageArea !== window.localStorage) return;
    // Storage only signals a change. Recovery verifies the current record under the shared lock.
    commitmentStorageChanged = true;
    syncStoredCommitment();
  });
  checkCommit.addEventListener('click', () => refreshCommitment());
  function registrationDetails(quote) {
    return quote.label + '.gl1 · ' + formatYears(quote.numYears) + ' · ' + formatRegistrationPrice(BigInt(quote.price)) + '. Network gas fees apply on ' + networkName + '.';
  }

  complete.addEventListener('click', async () => {
    if (!canSign) return;
    if (submissionInProgress()) {
      setCommitMessage(busyMessage);
      return;
    }
    commitBusy = true;
    stopStatusPolling();
    stopCountdown();
    const version = ++commitStatusVersion;
    let retry = false;
    complete.disabled = checkCommit.disabled = discardCommit.disabled = true;
    try {
      setCommitMessage('Preparing your registration…');
      const quote = await quoteRegistration();
      if (version !== commitStatusVersion) return;
      const details = registrationDetails(quote);
      setCommitMessage(details);
      if (!window.confirm('Complete registration?\n' + details)) {
        retry = true;
        return;
      }
      setCommitMessage(verifyBeforeWallet);
      const progress = await completeRegistration(quote);
      if (version === commitStatusVersion) showCommitment(progress);
    } catch (error) {
      if (version === commitStatusVersion) {
        if (error instanceof RegistrationQuoteChangedError) {
          setCommitMessage('Registration quote changed. Review and confirm again. ' + registrationDetails(error.quote));
          retry = true;
        } else {
          setCommitMessage(networkName + ' · ' + error.message);
          statusTimer = setTimeout(() => refreshCommitment(error instanceof TransactionLockBusyError ? '' : error.message), 0);
        }
      }
    } finally {
      commitBusy = false;
      if (version === commitStatusVersion && retry) {
        complete.hidden = false;
        statusTimer = setTimeout(refreshCommitment, 15000);
      } else if (version === commitStatusVersion && lastProgress?.state === 'committed') {
        complete.hidden = true;
      }
      complete.disabled = checkCommit.disabled = discardCommit.disabled = false;
      updateRegistrationControls();
      syncStoredCommitment();
    }
  });
  discardCommit.addEventListener('click', async () => {
    if (commitBusy || hashVerificationBusy) return;
    if (!window.confirm('Discard this saved local attempt and its secret?')) return;
    commitBusy = true;
    stopStatusPolling();
    const version = ++commitStatusVersion;
    discardCommit.disabled = checkCommit.disabled = complete.disabled = true;
    try {
      await discardPendingRegistration();
      if (version === commitStatusVersion) showCommitment({ state: 'none' });
    } catch (error) {
      if (version === commitStatusVersion) {
        discardCommit.hidden = complete.hidden = true;
        setCommitMessage(networkName + ' · ' + error.message);
        if (error instanceof TransactionLockBusyError) {
          statusTimer = setTimeout(refreshCommitment, recoveryRetryDelay);
        }
      }
    } finally {
      commitBusy = false;
      discardCommit.disabled = checkCommit.disabled = complete.disabled = false;
      updateRegistrationControls();
      syncStoredCommitment();
    }
  });
  onWalletSessionChange(() => {
    commitmentStorageChanged = false;
    registrationVerification.show(null);
    transferVerification.show(null);
    renewalVerification.show(null);
    addressVerification.show(null);
    transferPending = false;
    managementForms.clear();
    addressPending = false;
    ++transferVersion;
    clearTimeout(transferTimer);
    setManagementStatus(transferStatus, '');
    checkTransfer.hidden = true;
    if (transferControls) transferControls.hidden = true;
    ++renewalVersion;
    clearTimeout(renewalTimer);
    renewalPending = false;
    setManagementStatus(renewalStatus, '');
    checkRenewal.hidden = true;
    if (renewalControls) renewalControls.hidden = true;
    ++addressVersion;
    clearTimeout(addressTimer);
    if (addressControls) addressControls.hidden = true;
    setManagementStatus(addressStatus, '');
    checkAddress.hidden = true;
    stopStatusPolling();
    stopCountdown();
    countdown.hidden = true;
    countdownExplanation.hidden = true;
    countdownNote.textContent = commitDetails.textContent = '';
    countdownAnchor = lastProgress = null;
    updateRegistrationControls();
    ++commitStatusVersion;
    discardCommit.hidden = true;
    complete.hidden = true;
    const session = getWalletSession();
    setCommitMessage(!session.account
      ? networkName + ' · Connect or reconnect your wallet to check pending registration.'
      : isCurrentTransactionSession(session) ? networkName + ' · Checking registration for the active account…'
        : local ? 'Local Anvil · Select chain 31337 to check pending registration.'
          : privateGenesis ? 'Use an allowlisted test wallet on Genesis L1 chain 29.'
            : 'Select Genesis L1 chain 29 and authorize your wallet to check pending registration.');
    if (isCurrentTransactionSession(session)) {
      // Defer until any previous account's in-flight check finishes.
      statusTimer = setTimeout(refreshCommitment, 100);
      addressTimer = setTimeout(checkAddressProgress, 100);
      renewalTimer = setTimeout(checkRenewalProgress, 100);
      transferTimer = setTimeout(checkTransferProgress, 100);
      if (selectedMode === 'name' && renderedLabel && normalizeInput(searchInput.value) === renderedLabel) search('replace');
    }
  });
  if (local ? getWalletSession().account : isCurrentTransactionSession(getWalletSession())) refreshCommitment();
  if (isCurrentTransactionSession(getWalletSession())) checkAddressProgress();
  if (isCurrentTransactionSession(getWalletSession())) checkRenewalProgress();
  if (isCurrentTransactionSession(getWalletSession())) checkTransferProgress();
  window.addEventListener('pagehide', () => {
    commitmentStorageChanged = false;
    registrationVerification.show(null);
    transferVerification.show(null);
    renewalVerification.show(null);
    addressVerification.show(null);
    ++commitStatusVersion;
    stopStatusPolling();
    stopCountdown();
    countdownAnchor = null;
    clearTimeout(addressTimer);
    ++addressVersion;
    ++renewalVersion;
    clearTimeout(renewalTimer);
    ++transferVersion;
    clearTimeout(transferTimer);
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted && isCurrentTransactionSession(getWalletSession())) refreshCommitment();
    if (event.persisted && isCurrentTransactionSession(getWalletSession())) {
      checkAddressProgress();
      checkRenewalProgress();
      checkTransferProgress();
    }
  });

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function resultCard(label, message, heading = 'Name search') {
    managementForms.clear();
    updateRegistrationControls = () => {};
    const card = element('div', 'search-result-card', '');
    const header = element('div', 'result-card-header', '');
    header.append(element('span', 'result-name', label ? label + '.gl1' : heading));
    header.append(element('span', 'status-badge', readOnly ? networkName + ' · Read-only'
      : paused ? networkName + ' · Transactions paused' : privateGenesis ? networkName + ' · Private test' : networkName));
    card.append(header);
    card.append(element('p', 'demo-disclaimer-banner', message));
    const footer = element('div', 'result-card-footer', '');
    footer.append(element('span', 'result-meta-note',
      networkName + ' · Chain ID ' + chainNumber));
    const contract = element('span', 'result-meta-note registry-address', 'Contract: ');
    const explorer = contractExplorerUrl(chainNumber, deployment?.address);
    if (explorer) {
      const link = element('a', 'contract-link', deployment.address);
      link.href = explorer;
      link.target = '_blank';
      link.rel = 'noopener';
      link.setAttribute('aria-label', deployment.address + ' · View contract on GL1X (opens in new tab)');
      contract.append(link);
    } else {
      contract.textContent += deployment?.address || 'not configured';
    }
    footer.append(contract);
    card.append(footer);
    searchResultArea.replaceChildren(card);
    searchResultArea.style.display = 'block';
    return card;
  }

  function formatYears(years) {
    return years + (years === 1 ? ' year' : ' years');
  }

  function formatRegistrationPrice(wei) {
    return formatL1(wei);
  }

  function formatDate(timestamp) {
    const milliseconds = timestamp * 1000n;
    if (milliseconds > 8640000000000000n) return 'Outside supported date range';
    return new Date(Number(milliseconds)).toISOString().replace('T', ' ').replace('.000Z', ' UTC');
  }

  function formatRemaining(seconds) {
    if (seconds === 0n) return 'Ends at this block timestamp';
    const years = seconds / (365n * 86400n);
    const days = seconds % (365n * 86400n) / 86400n;
    const hours = seconds % 86400n / 3600n;
    const parts = [[years, 'year'], [days, 'day'], [hours, 'hour']]
      .filter(([value]) => value > 0n)
      .map(([value, unit]) => value + ' ' + unit + (value === 1n ? '' : 's'));
    return parts.length ? parts.join(', ') + ' remaining' : 'Less than 1 hour remaining';
  }

  function renderResult(label, state, registry, snapshot, version) {
    renderedLabel = label;
    const expired = state.owner !== null && state.timestamp > state.expiry;
    const inGrace = expired && !state.available;
    const availability = state.available
      ? expired ? 'Available for re-registration' : 'Available'
      : inGrace ? 'Expired · Grace Period' : 'Active';
    searchStatus.textContent = label + '.gl1. ' + availability + '.';
    // Match GL1Names.GRACE_PERIOD. The exact final grace timestamp is still renewable.
    const graceEnd = state.expiry + 30n * 86400n;
    const card = resultCard(label, availability + (local ? ' · Read from the local registry' : ' · Read from Genesis L1'));
    const rows = element('div', 'address-mappings', '');
    const fields = [
      ...(state.available && local ? [] : [['Annual price', formatL1(state.price)]]),
      [state.available && state.owner ? 'Previous owner' : 'Owner', state.owner || 'No token exists'],
      ['EVM resolution', state.resolved === zeroAddress ? 'No active EVM resolution (zero address)' : state.resolved],
      ['Expiry', state.owner === null ? 'No registration' : formatDate(state.expiry)],
      ...(state.owner === null ? [] : inGrace
        ? [['Grace period ends', formatDate(graceEnd)],
          ['Renewal window', formatRemaining(graceEnd - state.timestamp)]]
        : expired ? [['Registration', 'Expired · Available for re-registration']]
          : [['Time remaining', formatRemaining(state.expiry - state.timestamp)]]),
      ['Block', state.blockNumber.toString()]
    ];
    for (const [title, value] of fields) {
      const row = element('div', 'address-row', '');
      row.append(element('span', 'address-type-tag', title));
      const wrap = element('div', 'address-value-wrap', '');
      wrap.append(element('span', 'address-val', value));
      if ((['Owner', 'Previous owner'].includes(title) && state.owner) || (title === 'EVM resolution' && state.resolved !== zeroAddress)) {
        const copy = element('button', 'btn-copy', 'Copy');
        copy.type = 'button';
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(value);
            copy.textContent = 'Copied';
          } catch {
            copy.textContent = 'Copy unavailable';
          }
        });
        wrap.append(copy);
      }
      row.append(wrap);
      rows.append(row);
    }
    if (reverseSupported && !state.available && !expired &&
      state.owner && state.resolved !== zeroAddress &&
      typeof snapshot.reverseResolve === 'function') {
      const row = element('div', 'address-row', '');
      const wrap = element('div', 'address-value-wrap', '');
      const primaryStatus = element('span', 'address-val', 'Checking…');

      wrap.append(primaryStatus);
      row.append(element('span', 'address-type-tag', 'Primary Name'), wrap);
      rows.append(row);

      Promise.resolve()
        .then(() => snapshot.reverseResolve(state.resolved))
        .then(primary => {
          if (version !== searchVersion) return;
          primaryStatus.textContent = primary === label + '.gl1'
            ? 'Yes' : primary ? 'No' : 'Not set';
        }, () => {
          if (version !== searchVersion) return;
          primaryStatus.textContent = 'Unable to verify';
        });
    }

    card.insertBefore(rows, card.lastElementChild);
    if (!canSign) return;
    const wallet = getWalletSession();
    if (!local && !isCurrentTransactionSession(wallet)) return;
    if (!expired && state.owner && isCurrentTransactionSession(wallet)
      && wallet.account?.toLowerCase() === state.owner.toLowerCase()) {
      addressControls = element('div', 'set-address-controls', '');
      const open = element('button', 'btn registration-secondary name-action', 'Set address');
      open.type = 'button';
      const clear = element('button', 'btn registration-secondary name-action', 'Clear Address');
      clear.type = 'button';
      clear.hidden = state.resolved === zeroAddress;
      const form = element('form', 'set-address-form', '');
      form.hidden = true;
      form.append(element('p', 'result-meta-note registry-address', 'Current EVM resolution: ' + state.resolved));
      const field = element('label', 'address-type-tag', 'New EVM address');
      const destination = element('input', 'search-input', '');
      destination.type = 'text';
      destination.placeholder = '0x…';
      destination.required = true;
      destination.autocomplete = 'off';
      destination.spellcheck = false;
      field.append(destination);
      const validation = element('p', 'result-meta-note set-address-error', '');
      validation.id = 'set-address-error';
      validation.setAttribute('aria-live', 'polite');
      destination.setAttribute('aria-describedby', validation.id);
      let validationStarted = false;
      function validateDestination() {
        const value = destination.value;
        let message = '';
        if (!value) message = 'Please enter an EVM address.';
        else if (!/^0x[0-9a-f]{40}$/i.test(value)) message = 'Please enter a valid EVM address.';
        else if (value.toLowerCase() === zeroAddress) message = 'The zero address is not supported.';
        else if (value.toLowerCase() === state.resolved.toLowerCase()) message = 'This address is already set.';
        validation.textContent = message;
        destination.setCustomValidity(message);
        if (message) destination.setAttribute('aria-invalid', 'true');
        else destination.removeAttribute('aria-invalid');
        return !message;
      }
      destination.addEventListener('invalid', event => {
        event.preventDefault();
        validationStarted = true;
        validateDestination();
        destination.focus();
      });
      const proposed = element('p', 'result-meta-note registry-address', '');
      destination.addEventListener('input', () => {
        if (validationStarted) validateDestination();
        proposed.textContent = 'Change ' + label + '.gl1 from ' + state.resolved + ' to ' + destination.value + '.';
      });
      const save = element('button', 'btn registration-primary', 'Save');
      save.type = 'submit';
      const cancel = element('button', 'btn registration-secondary', 'Cancel');
      cancel.type = 'button';
      const buttons = element('div', 'registration-actions', '');
      buttons.append(save, cancel);
      form.append(field, validation, proposed, buttons);
      bindManagementForm(open, form, destination, cancel);
      form.addEventListener('submit', event => {
        event.preventDefault();
        validationStarted = true;
        if (!validateDestination()) { destination.focus(); return; }
        return saveAddress(false);
      });
      clear.addEventListener('click', () => { if (!clear.hidden) return saveAddress(true); });
      async function saveAddress(clearing) {
        if (clearing && addressPending) {
          setManagementStatus(addressStatus, 'An address update is already pending. Check its status before retrying.');
          return;
        }
        if (submissionInProgress()) {
          if (clearing) setManagementStatus(addressStatus, busyMessage);
          else validation.textContent = busyMessage;
          return;
        }
        addressBusy = true;
        clearTimeout(addressTimer);
        const version = ++addressVersion;
        clear.disabled = save.disabled = cancel.disabled = true;
        try {
          const quote = clearing ? await quoteClearAddress(label) : await quoteAddressChange(label, destination.value);
          if (version !== addressVersion) return;
          const confirmation = clearing ? 'Clear the address for ' + quote.label + '.gl1? The name will no longer resolve to an EVM address.'
            : 'Change ' + quote.label + '.gl1 from ' + quote.current + ' to ' + quote.address + '.';
          if (!clearing) proposed.textContent = confirmation;
          if (!window.confirm(confirmation + ' Network gas fees apply on ' + networkName + '.')) return;
          setManagementStatus(addressStatus, verifyBeforeWallet);
          const progress = await submitAddressChange(quote);
          if (version === addressVersion) {
            showAddressProgress(progress);
            if (addressPending) validation.textContent = addressStatus.textContent;
          }
        } catch (error) {
          if (version === addressVersion) {
            addressPending ||= error instanceof PendingAddressChangeError;
            validation.textContent = error.message;
            setManagementStatus(addressStatus, networkName + ' · ' + error.message);
            checkAddress.hidden = !addressPending;
            addressVerification.show(addressPending ? 'Set Address' : null);
          }
        } finally {
          addressBusy = false;
          clear.disabled = save.disabled = cancel.disabled = false;
        }
      }
      const actions = element('div', 'registration-actions', '');
      actions.append(open, clear);
      addressControls.append(actions, form);
      card.insertBefore(addressControls, card.lastElementChild);
      transferControls = renderTransferForm(label, state.owner);
      card.insertBefore(transferControls, card.lastElementChild);
    } else {
      addressControls = null;
      transferControls = null;
    }
    renewalControls = null;
    if (state.owner && !state.available) {
      renewalControls = renderRenewalForm(label);
      card.insertBefore(renewalControls, card.lastElementChild);
    }
    if (state.available) {
      card.insertBefore(renderRegistrationForm(label, state.price, registry), card.lastElementChild);
    }
  }

  function renderRegistrationForm(label, annualPrice, registry) {
    const form = element('form', 'set-address-form registration-form', '');
    const field = element('label', 'address-type-tag', 'Registration duration');
    const duration = element('select', '', '');
    for (let years = 1; years <= 10; years++) {
      const option = element('option', '', formatYears(years));
      option.value = String(years);
      duration.append(option);
    }
    duration.value = '1';
    field.append(duration);
    const price = element('p', 'registration-price', '');
    price.id = 'registration-price';
    price.setAttribute('role', 'status');
    const gasNote = element('p', 'result-meta-note', 'Network gas fees apply.');
    duration.setAttribute('aria-describedby', price.id);
    const button = element('button', 'btn registration-primary', '');
    button.type = 'submit';
    const actions = element('div', 'registration-actions', '');
    actions.append(button);
    form.append(field, price, gasNote, actions);
    let quotedPrice = annualPrice;
    let request = 0;
    let hasAttempt = false;

    function renderControls() {
      button.textContent = 'Commit name · ' + formatYears(Number(duration.value)) + ' · ' + networkName;
      duration.disabled = commitBusy || hasAttempt;
      button.disabled = duration.disabled || quotedPrice === null || !isCurrentTransactionSession(getWalletSession());
    }

    function showPrice(total, annual = null) {
      const heading = label.length < 3 && duration.value === '1' ? 'Annual price ' : 'Registration price ';
      price.textContent = heading + formatRegistrationPrice(total)
        + (annual === null ? '' : ' · Annual price ' + formatRegistrationPrice(annual));
    }

    async function refreshPrice() {
      const id = ++request;
      quotedPrice = null;
      renderControls();
      price.textContent = 'Checking registration price…';
      try {
        const snapshot = await registry.snapshot();
        if (await isShortNameReserved(snapshot, label)) {
          if (id === request) price.textContent = 'Reserved until the on-chain release.';
          return;
        }
        const years = Number(duration.value);
        const [amount, annual] = await Promise.all([
          snapshot.rentPrice(label, years), label.length < 3 && years !== 1 ? snapshot.rentPrice(label, 1) : null
        ]);
        if (id !== request) return;
        quotedPrice = amount;
        showPrice(amount, annual);
      } catch (error) {
        if (id !== request) return;
        price.textContent = 'Registration price unavailable. ' + error.message;
      }
      renderControls();
    }

    updateRegistrationControls = () => {
      const previouslyHadAttempt = hasAttempt;
      hasAttempt = Boolean(lastProgress?.label && lastProgress.state !== 'registered');
      const selected = hasAttempt && lastProgress.label === label ? String(lastProgress.numYears)
        : previouslyHadAttempt && !hasAttempt ? '1' : duration.value;
      if (duration.value !== selected) {
        duration.value = selected;
        refreshPrice();
      } else {
        renderControls();
      }
    };
    showPrice(annualPrice);
    updateRegistrationControls();
    duration.addEventListener('change', refreshPrice);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (button.disabled) return;
      if (submissionInProgress()) {
        setCommitMessage(busyMessage);
        return;
      }
      const numYears = Number(duration.value);
      const session = getWalletSession();
      commitBusy = true;
      stopStatusPolling();
      stopCountdown();
      countdownAnchor = null;
      const version = ++commitStatusVersion;
      renderControls();
      checkCommit.disabled = discardCommit.disabled = true;
      setCommitMessage(networkName + ' · Verifying transaction prerequisites…');
      async function checkCommitAccess(message) {
        const outcome = await recheckWalletAuthorization(session);
        const current = getWalletSession();
        if (outcome === 'accessLost' && version + 1 === commitStatusVersion && current.provider === session.provider && !current.account) {
          setCommitMessage(networkName + ' · ' + message + ' Wallet account access was lost. Reconnect Wallet to check pending registration.');
        }
      }
      try {
        const progress = await submitCommitment({ label, numYears }, stage => {
          if (version !== commitStatusVersion) return;
          setCommitMessage(stage === 'wallet'
            ? networkName + ' · Waiting for wallet confirmation. Confirm chain ' + chainNumber + ' and gas only.'
            : networkName + ' · ' + (!local ? genesisPending : 'Waiting for blockchain confirmation of the commitment.'));
        });
        if (version === commitStatusVersion && session === getWalletSession()) {
          showCommitment(progress);
          if (progress.signingUnauthorized) await checkCommitAccess(progress.detail);
        }
      } catch (error) {
        if (version === commitStatusVersion) {
          setCommitMessage(networkName + ' · ' + error.message);
          if (error.code === 4100 && session === getWalletSession()) await checkCommitAccess(error.message);
          if (version === commitStatusVersion) {
            statusTimer = setTimeout(() => refreshCommitment(error instanceof TransactionLockBusyError ? '' : error.message), 0);
          }
        }
      } finally {
        commitBusy = false;
        checkCommit.disabled = discardCommit.disabled = false;
        updateRegistrationControls();
        syncStoredCommitment();
      }
    });
    return form;
  }

  function renderTransferForm(label, owner) {
    const controls = element('div', 'set-address-controls', '');
    const open = element('button', 'btn registration-secondary name-action', 'Transfer name');
    open.type = 'button';
    const form = element('form', 'set-address-form', '');
    form.hidden = true;
    const field = element('label', 'address-type-tag', 'Recipient EVM address');
    const recipient = element('input', 'search-input', '');
    recipient.type = 'text';
    recipient.placeholder = '0x…';
    recipient.autocomplete = 'off';
    recipient.spellcheck = false;
    recipient.setAttribute('aria-describedby', 'transfer-recipient-error');
    field.append(recipient);
    const notice = element('p', 'result-meta-note set-address-error', '');
    notice.id = 'transfer-recipient-error';
    notice.setAttribute('aria-live', 'polite');
    const confirm = element('button', 'btn registration-destructive', 'Confirm transfer');
    confirm.type = 'submit';
    const cancel = element('button', 'btn registration-secondary', 'Cancel');
    cancel.type = 'button';
    const actions = element('div', 'registration-actions', '');
    actions.append(confirm, cancel);
    form.append(
      element('p', 'result-meta-note registry-address', 'Current owner: ' + owner),
      field, notice,
      element('p', 'result-meta-note', 'The recipient will own this name and you will lose control. Resolution resets to the recipient.'),
      actions
    );
    controls.append(open, form);
    bindManagementForm(open, form, recipient, cancel);
    recipient.addEventListener('input', () => {
      notice.textContent = '';
      recipient.removeAttribute('aria-invalid');
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (submissionInProgress()) {
        notice.textContent = busyMessage;
        return;
      }
      let destination;
      try {
        destination = validateTransferRecipient(recipient.value, owner);
      } catch (error) {
        notice.textContent = error.message;
        recipient.setAttribute('aria-invalid', 'true');
        recipient.focus();
        return;
      }
      transferBusy = true;
      clearTimeout(transferTimer);
      const version = ++transferVersion;
      confirm.disabled = cancel.disabled = recipient.disabled = true;
      try {
        const quote = await quoteTransfer(label, destination);
        if (version !== transferVersion) return;
        if (!window.confirm('Transfer ' + label + '.gl1 to ' + quote.recipient
          + '? This moves ownership and resets resolution. ' + networkName + ', gas only.')) return;
        setManagementStatus(transferStatus, verifyBeforeWallet);
        const progress = await submitTransfer(quote);
        if (version === transferVersion) showTransfer(progress);
      } catch (error) {
        if (version === transferVersion) showTransferError(error);
      } finally {
        transferBusy = false;
        confirm.disabled = cancel.disabled = recipient.disabled = false;
      }
    });
    return controls;
  }

  function renderRenewalForm(label) {
    const controls = element('div', 'set-address-controls', '');
    const open = element('button', 'btn registration-secondary name-action', 'Renew name');
    open.type = 'button';
    const form = element('form', 'set-address-form', '');
    form.hidden = true;
    const field = element('label', 'address-type-tag', 'Duration in years');
    const duration = element('select', 'search-input', '');
    for (let years = 1; years <= 10; years++) {
      const option = element('option', '', String(years));
      option.value = String(years);
      duration.append(option);
    }
    field.append(duration);
    const details = element('p', 'result-meta-note registry-address', '');
    details.setAttribute('role', 'status');
    const save = element('button', 'btn registration-primary', 'Confirm renewal');
    save.type = 'submit';
    save.disabled = true;
    const cancel = element('button', 'btn registration-secondary', 'Cancel');
    cancel.type = 'button';
    const actions = element('div', 'registration-actions', '');
    actions.append(save, cancel);
    form.append(field, details, actions);
    controls.append(open, form);
    let quote;
    let request = 0;
    async function refreshQuote() {
      const id = ++request;
      const session = getWalletSession();
      quote = null;
      save.disabled = true;
      details.textContent = 'Checking renewal details…';
      try {
        const next = await quoteRenewal({ label, numYears: Number(duration.value) });
        if (id !== request || session !== getWalletSession()) return;
        quote = next;
        for (const option of duration.options) option.disabled = Number(option.value) > quote.maxYears;
        details.textContent = 'Owner ' + quote.owner + ' · Current expiry ' + formatDate(BigInt(quote.expiry))
          + ' · Price ' + formatL1(BigInt(quote.price)) + ' plus gas · New expiry ' + formatDate(BigInt(quote.projected))
          + (quote.inGrace ? ' · Renewal extends the original expiration date, including time spent in the grace period.' : '');
        save.disabled = false;
      } catch (error) {
        if (id === request && session === getWalletSession()) details.textContent = error.message;
      }
    }
    duration.addEventListener('change', refreshQuote);
    bindManagementForm(open, form, duration, cancel, refreshQuote, () => { ++request; });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (!quote) return;
      if (submissionInProgress()) {
        details.textContent = busyMessage;
        return;
      }
      renewalBusy = true;
      const version = ++renewalVersion;
      clearTimeout(renewalTimer);
      duration.disabled = save.disabled = cancel.disabled = true;
      setManagementStatus(renewalStatus, verifyBeforeWallet);
      try {
        const progress = await submitRenewal(quote);
        if (version === renewalVersion) showRenewal(progress);
      } catch (error) {
        if (version === renewalVersion) {
          renewalPending ||= error instanceof PendingTransactionError;
          setManagementStatus(renewalStatus, error.message);
          checkRenewal.hidden = !renewalPending;
          renewalVerification.show(renewalPending ? 'Renewal' : null);
          if (renewalPending) renewalTimer = setTimeout(checkRenewalProgress, settlementDelay);
        }
      } finally {
        renewalBusy = false;
        duration.disabled = cancel.disabled = false;
        if (version === renewalVersion) refreshQuote();
      }
    });
    return controls;
  }

  function validateLocalConfig() {
    if (!localRegistry.address) throw new Error('Set the current local contract address in src/js/registry.local.js.');
    const rpc = new URL(localRegistry.rpcUrl);
    if (rpc.protocol !== 'http:' || rpc.hostname !== '127.0.0.1' || rpc.port !== '8545'
      || rpc.username || rpc.password || localRegistry.chainId !== 31337n) {
      throw new Error('Local search requires http://127.0.0.1:8545 and chain ID 31337.');
    }
  }

  async function readSearchRegistry() {
    if (local) validateLocalConfig();
    const registry = await createRegistry(!local ? {
      address: deployment.address,
      rpcUrl: genesisRegistry.rpcUrl,
      expectedChainId: genesisRegistry.chainId,
      abiVersion: '5.1'
    } : {
      address: localRegistry.address,
      rpcUrl: localRegistry.rpcUrl,
      expectedChainId: 31337n,
      abiVersion: localRegistry.abiVersion
    });
    const snapshot = await registry.snapshot();
    if (!local && snapshot.blockNumber < deployment.blockNumber) {
      throw new Error('The current RPC block precedes the registry deployment.');
    }
    return { registry, snapshot };
  }

  function setSearchMode(mode) {
    selectedMode = mode === 'evm' && reverseSupported ? 'evm' : 'name';

    if (searchMode) searchMode.value = selectedMode;
    if (searchModeHint) {
      searchModeHint.hidden = !reverseSupported || selectedMode !== 'name';
    }

    searchInput.placeholder = selectedMode === 'evm'
      ? 'Enter an EVM address'
      : readOnly ? 'Search for a .gl1 name'
        : 'Search or register your .gl1 name';

    if (searchRules) {
      searchRules.textContent = selectedMode === 'evm'
        ? 'Enter an EVM address to discover its primary .gl1 name.'
        : '1–63 characters before .gl1 · a–z, 0–9, hyphens · No leading or trailing hyphen.';
    }
  }

  function updateSearchUrl(key, value, historyMode) {
    if (historyMode === 'none') return;
    const url = new URL(window.location.href);
    url.searchParams.delete('name');
    url.searchParams.delete('address');
    if (key) url.searchParams.set(key, value);
    if (url.href !== window.location.href) {
      window.history[historyMode === 'replace' ? 'replaceState' : 'pushState'](
        null, '', url.href
      );
    }
  }

  function renderAddressResult(address, primary, snapshot) {
    const card = resultCard('', primary
      ? 'Primary name found.'
      : 'No primary name found for this address.', 'Address search');

    const rows = element('div', 'address-mappings', '');
    const addressRow = element('div', 'address-row', '');
    addressRow.append(
      element('span', 'address-type-tag', 'EVM Address'),
      element('span', 'address-val', address)
    );
    rows.append(addressRow);

    if (primary) {
      const nameRow = element('div', 'address-row', '');
      const link = element('a', 'result-name', primary);
      const url = new URL(window.location.href);
      url.searchParams.delete('address');
      url.searchParams.set('name', primary);
      link.href = url.href;

      link.addEventListener('click', event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey ||
          event.shiftKey || event.altKey) return;
        event.preventDefault();
        searchInput.value = primary;
        search();
      });

      nameRow.append(
        element('span', 'address-type-tag', 'Primary Name'),
        link
      );
      rows.append(nameRow);
    }

    const block = element('div', 'address-row', '');
    block.append(
      element('span', 'address-type-tag', 'Block'),
      element('span', 'address-val', snapshot.blockNumber.toString())
    );
    rows.append(block);

    card.insertBefore(rows, card.lastElementChild);

    searchStatus.textContent = primary
      ? 'Primary name: ' + primary + '.'
      : 'No primary name found for this address.';
  }

  async function searchAddress(historyMode = 'push') {
    if (!reverseSupported) return;
    setSearchMode('evm');
    const version = ++searchVersion;
    renderedLabel = '';
    searchStatus.textContent = '';
    searchResultArea.removeAttribute('aria-busy');

    const address = searchInput.value;

    if (address.length !== 42 || !/^0x[0-9a-f]{40}$/i.test(address)) {
      searchInput.setAttribute('aria-invalid', 'true');
      resultCard('', 'Invalid EVM address. Enter 0x followed by 40 hexadecimal digits.', 'Address search');
      searchStatus.textContent = 'Invalid EVM address.';
      searchInput.focus();
      return;
    }

    searchInput.removeAttribute('aria-invalid');
    updateSearchUrl('address', address, historyMode);
    resultCard('', 'Checking primary name…', 'Address search');
    searchResultArea.setAttribute('aria-busy', 'true');
    searchStatus.textContent = 'Checking primary name.';

    try {
      const { snapshot } = await readSearchRegistry();
      if (version !== searchVersion) return;

      const primary = await snapshot.reverseResolve(address);
      if (version !== searchVersion) return;

      renderAddressResult(address, primary, snapshot);
      priceOverview?.refresh(snapshot);
    } catch {
      if (version !== searchVersion) return;
      resultCard('', networkName + ' registry unavailable. Try again later.', 'Address search');
      searchStatus.textContent = 'Primary name lookup failed.';
      priceOverview?.invalidate();
    } finally {
      if (version === searchVersion) searchResultArea.removeAttribute('aria-busy');
    }
  }

  async function search(historyMode = 'push') {
    setSearchMode('name');
    const version = ++searchVersion;
    searchResultArea.removeAttribute('aria-busy');
    searchStatus.textContent = '';
    const label = normalizeInput(searchInput.value);
    if (!label) {
      searchInput.setAttribute('aria-invalid', 'true');
      resultCard('', 'Use 1–63 lowercase ASCII letters, digits or hyphens, with no leading or trailing hyphen. An optional .gl1 suffix is accepted.');
      searchInput.focus();
      searchStatus.textContent = 'Invalid .gl1 name. Follow the rules below the search field.';
      return;
    }
    searchInput.removeAttribute('aria-invalid');
    updateSearchUrl('name', label + '.gl1', historyMode);
    resultCard(label, local ? 'Reading the local registry…' : 'Reading the Genesis L1 registry…');
    searchStatus.textContent = 'Searching for ' + label + '.gl1.';
    searchResultArea.setAttribute('aria-busy', 'true');
    try {
      const { registry, snapshot } = await readSearchRegistry();
      if (await isShortNameReserved(snapshot, label)) {
        if (version !== searchVersion) return;
        renderedLabel = label;
        resultCard(label, 'Reserved · Registration opens after the on-chain release.');
        searchStatus.textContent = label + '.gl1. Reserved.';
        priceOverview?.refresh(snapshot, { reserved: true });
        return;
      }
      const id = await snapshot.idOf(label);
      const [available, price, owner, resolved, expiry] = await Promise.all([
        snapshot.available(label), snapshot.rentPrice(label, 1),
        snapshot.ownerOf(id), snapshot.resolve(label), snapshot.expiries(id)
      ]);
      if (version !== searchVersion) return;
      renderResult(label, { available, price, owner, resolved, expiry,
        timestamp: snapshot.timestamp, blockNumber: snapshot.blockNumber }, registry, snapshot, version);
      priceOverview?.refresh(snapshot, { quote: { label, price }, ...(label.length < 3 ? { reserved: false } : {}) });
    } catch (error) {
      if (version !== searchVersion) return;
      priceOverview?.invalidate();
      // Adapter errors contain controlled messages, never raw RPC/provider messages.
      resultCard(label, (local ? 'Local registry unavailable. ' : 'Genesis L1 registry unavailable. ') + error.message
        + (local ? ' Check Anvil and the configured deployment address, then retry.' : ' Try again later.'));
      searchStatus.textContent = local ? 'Search failed. The local registry is unavailable.'
        : 'Search failed. The Genesis L1 registry is unavailable.';
    } finally {
      if (version === searchVersion) searchResultArea.removeAttribute('aria-busy');
    }
  }

  function bindSearch() {
    if (searchMode) {
      searchMode.disabled = !reverseSupported;
      searchMode.addEventListener('change', () => {
        ++searchVersion;
        renderedLabel = '';
        setSearchMode(searchMode.value);
        searchInput.value = '';
        searchInput.removeAttribute('aria-invalid');
        searchResultArea.removeAttribute('aria-busy');
        searchStatus.textContent = '';
        updateSearchUrl(null, '', 'replace');
        resultCard('', selectedMode === 'evm'
          ? 'Enter an EVM address to check its primary name.'
          : searchPrompt, selectedMode === 'evm' ? 'Address search' : 'Name search');
        searchInput.focus();
      });
    }

    searchForm.addEventListener('submit', event => {
      event.preventDefault();
      return selectedMode === 'evm' ? searchAddress() : search();
    });
    searchInput.addEventListener('input', () => {
      ++searchVersion;
      searchStatus.textContent = '';
      searchResultArea.removeAttribute('aria-busy');
      searchInput.removeAttribute('aria-invalid');
      renderedLabel = '';
      resultCard('', selectedMode === 'evm'
        ? 'Enter an EVM address to check its primary name.'
        : searchPrompt, selectedMode === 'evm' ? 'Address search' : 'Name search');
    });
    window.addEventListener('popstate', restoreSearch);
    const initialSearch = restoreSearch();
    if (!initialSearch) priceOverview?.refresh();
  }

  function restoreSearch() {
    ++searchVersion;
    searchStatus.textContent = '';
    searchResultArea.removeAttribute('aria-busy');
    searchInput.removeAttribute('aria-invalid');
    renderedLabel = '';
    const params = new URL(window.location.href).searchParams;
    const names = params.getAll('name');
    const addresses = params.getAll('address');
    searchInput.value = '';

    if (addresses.length) {
      if (!reverseSupported || addresses.length !== 1 || names.length ||
        addresses[0].length !== 42 || !/^0x[0-9a-f]{40}$/i.test(addresses[0])) {
        setSearchMode('name');
        resultCard('', 'This link contains an unsupported or invalid address search.');
        searchStatus.textContent = 'Invalid address search link.';
        return;
      }
      setSearchMode('evm');
      searchInput.value = addresses[0];
      return searchAddress('replace');
    }

    setSearchMode('name');
    if (!names.length) {
      resultCard('', searchPrompt);
      return;
    }
    if (names.length !== 1 || names[0].length > 67 || !normalizeInput(names[0])) {
      searchInput.setAttribute('aria-invalid', 'true');
      resultCard('', 'This link contains an invalid .gl1 name. Enter a valid name to search.');
      searchStatus.textContent = 'This link contains an invalid .gl1 name.';
      return;
    }
    searchInput.value = normalizeInput(names[0]) + '.gl1';
    return search('replace');
  }
  bindSearch();

  const myNames = document.querySelector('#my-names');
  if (myNames) {
    const status = document.getElementById('my-names-status');
    const list = document.getElementById('my-names-list');
    const load = document.getElementById('my-names-load');
    const more = document.getElementById('my-names-continue');
    let state;
    let inFlight;
    if (!local) document.getElementById('my-names-network').textContent = networkName;

    function clearList() {
      list.replaceChildren();
      list.hidden = true;
      more.hidden = true;
    }

    function reset() {
      inFlight?.abort();
      inFlight = null;
      state = null;
      clearList();
      load.disabled = !isCurrentTransactionSession(getWalletSession());
      load.textContent = 'Load my names';
      status.textContent = load.disabled ? 'Connect ' + (local ? 'a Local Anvil wallet' : privateGenesis ? 'an allowlisted Genesis L1 wallet' : 'your Genesis L1 wallet') + ' to see your names.' : '';
    }

    function nameRow(id, details) {
      const row = element('li', 'address-row', '');
      if (!details) {
        row.append(element('span', 'result-meta-note registry-address', 'Name details unavailable for token 0x' + id.toString(16) + '.'));
        return row;
      }
      const name = details.label + '.gl1';
      const link = element('a', 'result-name', name);
      const url = new URL(window.location.href);
      url.searchParams.delete('address');
      url.searchParams.set('name', name);
      link.href = url.href;
      link.addEventListener('click', event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        searchInput.value = name;
        search();
        searchInput.focus();
      });
      row.append(link, element('span', 'result-meta-note', details.status + ' · Expires ' + formatDate(details.expiry)),
        element('span', 'address-val', details.resolved === zeroAddress ? 'No active EVM resolution' : 'Resolution ' + details.resolved));
      return row;
    }

    async function showNames(resume = false) {
      const session = getWalletSession();
      if (inFlight || !isCurrentTransactionSession(session)) return;
      const request = new AbortController();
      inFlight = request;
      const current = () => inFlight === request && isCurrentTransactionSession(session);
      load.disabled = more.disabled = true;
      status.textContent = 'Checking wallet ownership on ' + networkName + '…';
      try {
        if (local) validateLocalConfig();
        const registry = await createRegistry({ address: deployment.address, rpcUrl: local ? localRegistry.rpcUrl : genesisRegistry.rpcUrl,
          expectedChainId: chainNumber, abiVersion: local ? localRegistry.abiVersion : '5.1', signal: request.signal });
        const result = await readMyNames(registry, { account: session.account, deploymentTxHash: deployment.deploymentTxHash,
          previous: state, resume, signal: request.signal });
        if (!current()) return;
        state = result;
        const block = ' · Block ' + state.target.blockNumber;
        const loaded = [...state.details.values()].filter(Boolean).length;
        const detailGap = loaded < state.owned.size;
        status.textContent = state.balance === 0n ? 'No .gl1 names owned by this wallet' + block
          : state.owned.size + ' of ' + state.balance + ' names verified' + block
            + (detailGap ? ' · ' + loaded + ' shown' : '') + (state.issue ? '. ' + state.issue : '');
        list.replaceChildren(...[...state.details].map(([id, details]) => nameRow(id, details)));
        list.hidden = !state.details.size;
        load.textContent = 'Refresh my names';
        more.hidden = !(state.canContinue || detailGap);
        more.textContent = state.canContinue ? 'Continue scan' : state.details.size < state.owned.size ? 'Load more names' : 'Retry name details';
      } catch (error) {
        if (!current()) return;
        clearList();
        status.textContent = error.message;
      } finally {
        if (current()) {
          inFlight = null;
          load.disabled = more.disabled = false;
        }
      }
    }

    if (!local || localRegistry.abiVersion === '5.1') refreshPrimaryName = bindPrimaryName();
    load.addEventListener('click', () => {
      refreshPrimaryName();
      return showNames();
    });
    more.addEventListener('click', () => showNames(true));
    onWalletSessionChange(reset);
    window.addEventListener('pagehide', reset);
    reset();
  }

  function bindMobileNavigation() {
    if (!mobileToggle || !navLinks) return;
    const mobileNavigation = window.matchMedia('(max-width: 900px)');
    const firstLink = navLinks.querySelector('a');
    const isExpanded = () => mobileToggle.getAttribute('aria-expanded') === 'true';
    const setExpanded = expanded => mobileToggle.setAttribute('aria-expanded', String(expanded));
    mobileToggle.addEventListener('click', () => {
      const expanded = !isExpanded();
      setExpanded(expanded);
      if (expanded) firstLink?.focus();
    });
    function closeOnEscape(event) {
      if (event.key !== 'Escape' || !isExpanded()) return;
      setExpanded(false);
      mobileToggle.focus();
    }
    mobileToggle.addEventListener('keydown', closeOnEscape);
    navLinks.addEventListener('keydown', closeOnEscape);
    navLinks.addEventListener('click', event => {
      if (isExpanded() && event.target.closest('a')) setExpanded(false);
    });
    mobileNavigation.addEventListener('change', ({ matches }) => {
      if (matches && navLinks.contains(document.activeElement)) mobileToggle.focus();
      if (!matches && document.activeElement === mobileToggle) firstLink?.focus();
      setExpanded(false);
    });
  }
});
