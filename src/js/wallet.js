/* EIP-6963 discovery and EIP-1193 account/network access. */
import { localRegistry, walletNetworkMode } from './registry.local.js';
import { genesisRegistry } from './registry.production.js';
let walletSession = Object.freeze({ provider: null, account: '', chainId: null, version: 0 });
const sessionEvents = new EventTarget();
class WalletRefreshInterruptedError extends Error {}
let recheckAuthorization;

export function getWalletSession() {
  return walletSession;
}

export function onWalletSessionChange(listener) {
  const handler = () => listener(walletSession);
  sessionEvents.addEventListener('change', handler);
  return () => sessionEvents.removeEventListener('change', handler);
}

export function recheckWalletAuthorization(session) {
  if (walletSession === session && session.account && session.provider) return recheckAuthorization?.(session);
}

document.addEventListener('DOMContentLoaded', () => {
  const modal = document.getElementById('wallet-modal');
  const options = document.getElementById('wallet-options');
  const status = document.getElementById('wallet-status');
  const label = document.getElementById('wallet-label');
  const network = document.getElementById('wallet-network');
  const switchButton = document.getElementById('wallet-switch');
  const closeButton = document.getElementById('modal-close-btn');
  const genesis = {
    chainId: '0x' + genesisRegistry.chainId.toString(16),
    chainName: 'Genesis L1',
    nativeCurrency: { name: 'L1 coin', symbol: 'L1', decimals: 18 },
    rpcUrls: [genesisRegistry.walletRpcUrl],
    blockExplorerUrls: ['https://gl1x.com']
  };
  if (!['local', 'production'].includes(walletNetworkMode)) {
    throw new Error('Select an explicit local or production wallet network mode.');
  }
  const local = walletNetworkMode === 'local';
  const target = local ? {
    chainId: '0x7a69',
    chainName: 'Local Anvil',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: ['http://127.0.0.1:8545']
  } : genesis;
  const networkName = local ? 'Local Anvil (development)' : 'Genesis L1';
  const networkRequirement = local ? 'Local Anvil (chain ID 31337)' : 'Genesis L1 (chain ID ' + genesisRegistry.chainId + ')';
  const wallets = new Map();
  let selected = null;
  let account = '';
  let chain = null;
  let verified = false;
  let locked = false;
  const accountsRequiringReconnect = new Set();
  let rechecking = false;
  let busy = false;
  let needsAdd = false;
  let revision = 0;
  let selectionVersion = 0;
  let listeners = [];
  let opener = null;
  const selectionKey = 'helyx.wallet.selection';
  let remembered = null;
  let identity = null;
  let restoring = false;
  try {
    const stored = JSON.parse(localStorage.getItem(selectionKey));
    if (stored && typeof stored.rdns === 'string' && typeof stored.name === 'string') remembered = stored;
  } catch { /* Connection still works when storage is unavailable. */ }

  function remember(value) {
    remembered = value;
    try {
      if (value) localStorage.setItem(selectionKey, JSON.stringify(value));
      else localStorage.removeItem(selectionKey);
    } catch { /* Persistence is optional for wallet access. */ }
  }

  function parseChain(value) {
    if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) return null;
    return '0x' + BigInt(value).toString(16);
  }

  function setAccounts(accounts) {
    account = Array.isArray(accounts) && typeof accounts[0] === 'string'
      && /^0x[0-9a-f]{40}$/i.test(accounts[0]) ? accounts[0] : '';
  }

  function render() {
    const activeAccount = verified ? account : '';
    if (walletSession.provider !== selected || walletSession.account !== activeAccount || walletSession.chainId !== chain) {
      walletSession = Object.freeze({ provider: selected, account: activeAccount, chainId: chain, version: walletSession.version + 1 });
      sessionEvents.dispatchEvent(new Event('change'));
    }
    label.textContent = activeAccount ? activeAccount.slice(0, 6) + '…' + activeAccount.slice(-4)
      : selected && !busy ? 'Reconnect Wallet' : 'Connect Wallet';
    label.parentElement.title = activeAccount || label.textContent;
    network.textContent = activeAccount
      ? (chain === target.chainId ? networkName : chain ? 'Wrong network' : 'Network unavailable') : '';
    network.classList.toggle('wallet-network-warning', Boolean(activeAccount && chain !== target.chainId));
    network.title = activeAccount && chain !== target.chainId ? 'Required network: ' + networkRequirement + '. Open wallet controls to switch.' : '';
    switchButton.hidden = !activeAccount || chain === target.chainId;
    switchButton.disabled = busy;
    switchButton.textContent = local ? 'Add / Switch to Local Anvil'
      : needsAdd ? 'Add ' + target.chainName : 'Switch to ' + target.chainName;
    options.replaceChildren();
    const choices = [...wallets.values()];
    if (!choices.length && window.ethereum && typeof window.ethereum.request === 'function') {
      choices.push({ name: 'Browser EVM wallet', provider: window.ethereum });
    }
    for (const wallet of choices) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'wallet-option-item';
      button.textContent = wallet.name + (wallet.provider === selected
        ? activeAccount ? ' · Connected' : busy ? '' : ' · Reconnect Wallet' : '');
      button.disabled = busy;
      button.addEventListener('click', () => connect(wallet.provider, wallet.identity || { rdns: 'legacy', name: wallet.name }));
      options.append(button);
    }
    if (selected) {
      const disconnect = document.createElement('button');
      disconnect.type = 'button';
      disconnect.className = 'wallet-option-item';
      disconnect.textContent = 'Disconnect';
      disconnect.addEventListener('click', () => {
        remember(null);
        selectProvider(null);
        showSession();
      });
      options.append(disconnect);
    }
    if (!choices.length) {
      const message = document.createElement('p');
      message.className = 'wallet-status';
      message.textContent = 'No EVM wallet detected. Enable an installed wallet and reopen this panel.';
      options.append(message);
    }
  }

  function showSession() {
    status.textContent = verified && account
      ? (chain === target.chainId ? 'Connected to ' + networkName + '.'
        : 'Select ' + networkRequirement + ' to use this wallet here.')
      : locked ? 'Wallet is locked. Unlock it, then select Reconnect Wallet.'
        : selected ? 'Wallet authorization is unavailable. Select Reconnect Wallet to authorize this site.'
          : 'Wallet disconnected. Select a wallet to connect.';
    render();
  }

  function selectProvider(provider) {
    for (const [event, handler] of listeners) {
      selected.removeListener(event, handler);
    }
    listeners = [];
    selected = provider;
    account = '';
    chain = null;
    verified = locked = false;
    accountsRequiringReconnect.clear();
    needsAdd = false;
    revision++;
    const selection = ++selectionVersion;
    const isSelected = () => selected === provider && selectionVersion === selection;
    function recheckAfterEvent() {
      revision++;
      verified = false;
      status.textContent = 'Checking wallet authorization…';
      render();
      recheckSelectedWallet();
    }
    const handlers = {
      accountsChanged(accounts) {
        if (!isSelected()) return;
        if (accounts?.[0] !== account) account = '';
        recheckAfterEvent();
      },
      chainChanged(value) {
        if (!isSelected()) return;
        chain = parseChain(value);
        needsAdd = false;
        recheckAfterEvent();
      },
      disconnect() {
        if (!isSelected()) return;
        revision++;
        account = '';
        chain = null;
        verified = locked = false;
        needsAdd = false;
        showSession();
      }
    };
    if (provider && typeof provider.on === 'function' && typeof provider.removeListener === 'function') {
      for (const [event, handler] of Object.entries(handlers)) {
        provider.on(event, handler);
        listeners.push([event, handler]);
      }
    }
  }

  function errorCodes(error) {
    return [error?.code, error?.data?.originalError?.code]
      .filter(code => typeof code === 'number' || (typeof code === 'string' && /^-?\d+$/.test(code)))
      .map(Number)
      .filter(Number.isSafeInteger);
  }

  function showError(error, operation = 'Wallet request') {
    if (error instanceof WalletRefreshInterruptedError) {
      status.textContent = 'Wallet verification interrupted by account or network changes. Check your wallet and try again.';
      return;
    }
    const codes = errorCodes(error);
    if (codes.includes(4100) || codes.includes(4900)) {
      revision++;
      if (codes.includes(4100) && account) accountsRequiringReconnect.add(account.toLowerCase());
      account = '';
      chain = null;
      verified = locked = false;
    }
    let message = 'Check your wallet connection and retry.';
    if (codes.includes(4001)) message = 'Request declined. You can try again.';
    else if (codes.includes(-32002)) message = 'A request is already pending. Open your wallet to continue.';
    else if (codes.includes(4100)) message = 'Wallet authorization is unavailable. Select Reconnect Wallet.';
    else if (codes.includes(4900) || codes.includes(4901)) message = 'Wallet network connection unavailable. Check your wallet and retry.';
    else if (codes.includes(-32602)) message = 'The wallet rejected the network parameters. Check wallet support for custom networks.';
    else if (codes.includes(4200) || codes.includes(-32601)) message = 'This wallet does not support the requested method.';
    else if (codes.includes(4902)) message = 'The wallet still does not recognize ' + target.chainName + '. Check its custom network settings.';
    // Display only numeric codes and our own messages, excluding arbitrary provider data.
    const detail = codes.length ? ' (code ' + [...new Set(codes)].join(', ') + ')' : '';
    status.textContent = operation + ' failed' + detail + '. ' + message;
  }

  async function isWalletLocked(provider) {
    let timer;
    try {
      if (typeof provider._metamask?.isUnlocked !== 'function') return false;
      const unlocked = await Promise.race([
        provider._metamask.isUnlocked(),
        new Promise(resolve => { timer = setTimeout(resolve, 1000); })
      ]);
      return unlocked === false;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function refresh(provider) {
    const selection = selectionVersion;
    const isSelected = () => selected === provider && selectionVersion === selection;
    // Retry once if a wallet event arrives while the snapshot is being read.
    for (let attempt = 0; attempt < 2; attempt++) {
      const snapshot = revision;
      let accounts, chainId, walletLocked;
      try {
        [accounts, chainId, walletLocked] = await Promise.all([
          provider.request({ method: 'eth_accounts' }),
          provider.request({ method: 'eth_chainId' }),
          isWalletLocked(provider)
        ]);
      } catch (error) {
        if (!isSelected()) return;
        if (snapshot !== revision) continue;
        throw error;
      }
      if (!isSelected()) return;
      if (snapshot !== revision) continue;
      const parsed = parseChain(chainId);
      if (!parsed || !Array.isArray(accounts)) throw new Error('Invalid wallet response');
      setAccounts(accounts);
      // The optional lock probe can lag behind the provider's account authorization.
      locked = !account && walletLocked;
      if (accountsRequiringReconnect.has(account.toLowerCase())) account = '';
      verified = Boolean(account);
      chain = parsed;
      showSession();
      return;
    }
    throw new WalletRefreshInterruptedError();
  }

  async function recheckSelectedWallet() {
    if (!selected || busy || rechecking) return;
    const provider = selected;
    const selection = selectionVersion;
    rechecking = true;
    try {
      await refresh(provider);
    } catch (error) {
      if (selected !== provider || selectionVersion !== selection) return;
      showError(error);
      account = '';
      verified = locked = false;
      render();
    } finally {
      rechecking = false;
    }
  }

  recheckAuthorization = async session => {
    const snapshot = revision;
    const provider = session.provider;
    let timer;
    let result;
    try {
      result = await Promise.race([
        Promise.allSettled(['eth_accounts', 'eth_chainId'].map(method =>
          Promise.resolve().then(() => provider.request({ method })))),
        new Promise(resolve => { timer = setTimeout(resolve, 10000); })
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (!result || walletSession !== session || revision !== snapshot) return;
    const [accounts, network] = result;
    // Signing and account reads have separate permissions; require evidence from eth_accounts.
    const accessLost = (accounts.status === 'fulfilled' && Array.isArray(accounts.value) && !accounts.value.length)
      || (accounts.status === 'rejected' && errorCodes(accounts.reason).includes(4100));
    if (accessLost) {
      revision++;
      accountsRequiringReconnect.add(session.account.toLowerCase());
      account = '';
      verified = locked = false;
      showSession();
      return 'accessLost';
    }
    const nextChain = parseChain(network.value);
    const nextAccount = accounts.value?.[0];
    if (!nextChain || !Array.isArray(accounts.value) || typeof nextAccount !== 'string' || !/^0x[0-9a-f]{40}$/i.test(nextAccount)) return;
    if (nextAccount.toLowerCase() === session.account.toLowerCase() && nextChain === session.chainId) return;
    revision++;
    account = accountsRequiringReconnect.has(nextAccount.toLowerCase()) ? '' : nextAccount;
    verified = Boolean(account);
    locked = false;
    chain = nextChain;
    showSession();
  };

  async function connect(provider, walletIdentity) {
    if (busy) return;
    busy = true;
    identity = walletIdentity;
    selectProvider(provider);
    status.textContent = 'Confirm account access in your wallet.';
    render();
    try {
      await provider.request({ method: 'eth_requestAccounts' });
      await refresh(provider);
      if (account) remember(identity);
    } catch (error) {
      account = '';
      chain = null;
      verified = locked = false;
      showError(error);
    } finally {
      busy = false;
      render();
    }
  }

  async function restore(wallet) {
    if (restoring || busy || selected || !remembered
      || wallet.identity?.rdns !== remembered.rdns || wallet.identity?.name !== remembered.name) return;
    restoring = true;
    busy = true;
    identity = wallet.identity;
    selectProvider(wallet.provider);
    render();
    try {
      // Silent permission check only. Never request account access during startup.
      await refresh(wallet.provider);
    } catch (error) {
      account = '';
      chain = null;
      verified = locked = false;
      showError(error);
    } finally {
      restoring = false;
      busy = false;
      render();
    }
  }

  async function checkLocalRpc() {
    let endpoint;
    try { endpoint = new URL(localRegistry.rpcUrl); } catch { /* Invalid configuration. */ }
    if (endpoint?.href !== new URL(target.rpcUrls[0]).href || localRegistry.chainId !== 31337n) {
      return 'Local Anvil must use http://127.0.0.1:8545 and chain ID 31337.';
    }
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      const rpcChain = parseChain(result?.result);
      if (result?.jsonrpc !== '2.0' || result.id !== 1 || result.error || !rpcChain) throw new Error();
      if (rpcChain !== target.chainId) return 'The local RPC reports the wrong chain ID. Start Anvil on chain 31337.';
      return '';
    } catch {
      return 'Local Anvil RPC is unavailable. Start Anvil at http://127.0.0.1:8545 and try again.';
    }
  }

  async function configureLocalNetwork(provider, connectedAccount) {
    const current = () => selected === provider && account === connectedAccount;
    const manual = 'Add a custom network in your wallet: Local Anvil · chain ID 31337 · RPC http://127.0.0.1:8545 · ETH (18 decimals). Then select it.';
    let operation;
    async function requestNetwork(adding) {
      operation = adding ? 'Adding Local Anvil' : 'Switching to Local Anvil';
      status.textContent = 'Checking the Local Anvil RPC…';
      const failure = await checkLocalRpc();
      if (!current()) return false;
      if (failure) {
        status.textContent = failure;
        return false;
      }
      status.textContent = adding ? 'Confirm adding Local Anvil in your wallet.' : 'Confirm switching to Local Anvil in your wallet.';
      await provider.request(adding
        ? { method: 'wallet_addEthereumChain', params: [target] }
        : { method: 'wallet_switchEthereumChain', params: [{ chainId: target.chainId }] });
      return current();
    }

    try {
      let added = false;
      try {
        if (!await requestNetwork(false)) return;
      } catch (error) {
        const codes = errorCodes(error);
        if (!current() || codes.includes(4001) || !codes.includes(4902)) throw error;
        if (!await requestNetwork(true)) return;
        added = true;
      }
      await refresh(provider);
      if (added && current() && chain !== target.chainId) {
        if (!await requestNetwork(false)) return;
        await refresh(provider);
      }
      if (current() && chain !== target.chainId) status.textContent = 'The wallet is still on another network. ' + manual;
    } catch (error) {
      if (!current()) return;
      showError(error, operation);
      if (!(error instanceof WalletRefreshInterruptedError)
        && !errorCodes(error).some(code => [4001, 4100, 4900, 4901, -32002].includes(code))) {
        status.textContent += ' ' + manual;
      }
    }
  }

  switchButton.addEventListener('click', async () => {
    if (busy || !selected || !verified || !account) return;
    const provider = selected;
    const adding = needsAdd;
    busy = true;
    if (local) {
      render();
      try {
        await configureLocalNetwork(provider, account);
      } finally {
        busy = false;
        render();
      }
      return;
    }
    status.textContent = adding ? 'Confirm adding ' + networkRequirement + ' in your wallet.' : 'Confirm switching to ' + networkRequirement + ' in your wallet.';
    render();
    try {
      await provider.request(adding
        ? { method: 'wallet_addEthereumChain', params: [target] }
        : { method: 'wallet_switchEthereumChain', params: [{ chainId: target.chainId }] });
      needsAdd = false;
      await refresh(provider);
    } catch (error) {
      if (!adding && errorCodes(error).includes(4902)) {
        needsAdd = true;
        status.textContent = target.chainName + ' is missing. Select Add ' + target.chainName + ' to request it.';
      } else {
        chain = null;
        showError(error, adding ? 'Adding ' + target.chainName : 'Switching to ' + target.chainName);
      }
    } finally {
      busy = false;
      render();
    }
  });

  function close() {
    modal.classList.remove('active');
    modal.inert = true;
    opener?.focus();
  }

  document.addEventListener('click', event => {
    const trigger = event.target.closest('.btn-connect-wallet');
    if (!trigger) return;
    event.preventDefault();
    opener = trigger;
    modal.inert = false;
    modal.classList.add('active');
    render();
    closeButton.focus();
    recheckSelectedWallet();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') recheckSelectedWallet();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) recheckSelectedWallet(); });
  closeButton.addEventListener('click', close);
  modal.addEventListener('click', event => { if (event.target === modal) close(); });
  document.addEventListener('keydown', event => {
    if (!modal.classList.contains('active')) return;
    if (event.key === 'Escape') close();
    if (event.key !== 'Tab') return;
    const focusable = [...modal.querySelectorAll('button:not([disabled])')].filter(button => !button.hidden);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  window.addEventListener('eip6963:announceProvider', event => {
    const detail = event.detail;
    if (!detail?.info || typeof detail.info.uuid !== 'string'
      || typeof detail.info.name !== 'string' || typeof detail.provider?.request !== 'function') return;
    if (wallets.has(detail.info.uuid)) return;
    // Treat names as untrusted text. Wallet-supplied icons are deliberately unused.
    const wallet = { name: detail.info.name.slice(0, 80), provider: detail.provider,
      identity: typeof detail.info.rdns === 'string' && detail.info.rdns.length <= 255
        ? { rdns: detail.info.rdns, name: detail.info.name.slice(0, 80) } : null };
    wallets.set(detail.info.uuid, wallet);
    render();
    restore(wallet);
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  render();
  setTimeout(() => {
    if (!wallets.size && window.ethereum && typeof window.ethereum.request === 'function') {
      restore({ provider: window.ethereum, identity: { rdns: 'legacy', name: 'Browser EVM wallet' } });
    }
  }, 300);
});
