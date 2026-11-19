/* EIP-6963 discovery and EIP-1193 account/network access. */
let walletSession = Object.freeze({ provider: null, account: '', chainId: null, version: 0 });
const sessionEvents = new EventTarget();

export function getWalletSession() {
  return walletSession;
}

export function onWalletSessionChange(listener) {
  const handler = () => listener(walletSession);
  sessionEvents.addEventListener('change', handler);
  return () => sessionEvents.removeEventListener('change', handler);
}

document.addEventListener('DOMContentLoaded', () => {
  const modal = document.getElementById('wallet-modal');
  const options = document.getElementById('wallet-options');
  const status = document.getElementById('wallet-status');
  const label = document.getElementById('wallet-label');
  const network = document.getElementById('wallet-network');
  const switchButton = document.getElementById('wallet-switch');
  const closeButton = document.getElementById('modal-close-btn');
  // https://github.com/ethereum-lists/chains/blob/master/_data/chains/eip155-29.json
  const genesis = {
    chainId: '0x1d',
    chainName: 'Genesis L1',
    nativeCurrency: { name: 'L1 coin', symbol: 'L1', decimals: 18 },
    rpcUrls: ['https://rpc.genesisl1.org'],
    blockExplorerUrls: ['https://explorer.genesisl1.org']
  };
  const wallets = new Map();
  let selected = null;
  let account = '';
  let chain = null;
  let busy = false;
  let needsAdd = false;
  let revision = 0;
  let listeners = [];
  let opener = null;

  function parseChain(value) {
    if (typeof value !== 'string' || !/^0x[0-9a-f]+$/i.test(value)) return null;
    return BigInt(value) === 29n ? '0x1d' : value.toLowerCase();
  }

  function setAccounts(accounts) {
    account = Array.isArray(accounts) && typeof accounts[0] === 'string'
      && /^0x[0-9a-f]{40}$/i.test(accounts[0]) ? accounts[0] : '';
  }

  function render() {
    if (walletSession.provider !== selected || walletSession.account !== account || walletSession.chainId !== chain) {
      walletSession = Object.freeze({ provider: selected, account, chainId: chain, version: walletSession.version + 1 });
      sessionEvents.dispatchEvent(new Event('change'));
    }
    label.textContent = account ? account.slice(0, 6) + '…' + account.slice(-4) : 'Connect Wallet';
    label.parentElement.title = account || 'Connect Wallet';
    network.textContent = account
      ? (chain === '0x1d' ? 'Genesis L1' : chain ? 'Wrong network' : 'Network unavailable') : '';
    network.classList.toggle('wallet-network-warning', Boolean(account && chain !== '0x1d'));
    network.title = account && chain !== '0x1d' ? 'Open wallet controls to switch to Genesis L1 (29).' : '';
    switchButton.hidden = !account || chain === '0x1d';
    switchButton.disabled = busy;
    switchButton.textContent = needsAdd ? 'Add Genesis L1' : 'Switch to Genesis L1';
    options.replaceChildren();
    const choices = [...wallets.values()];
    if (!choices.length && window.ethereum && typeof window.ethereum.request === 'function') {
      choices.push({ name: 'Browser EVM wallet', provider: window.ethereum });
    }
    for (const wallet of choices) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'wallet-option-item';
      button.textContent = wallet.name + (wallet.provider === selected && account ? ' · Connected' : '');
      button.disabled = busy;
      button.addEventListener('click', () => connect(wallet.provider));
      options.append(button);
    }
    if (!choices.length) {
      const message = document.createElement('p');
      message.className = 'wallet-status';
      message.textContent = 'No EVM wallet detected. Enable an installed wallet and reopen this panel.';
      options.append(message);
    }
  }

  function showSession() {
    status.textContent = account
      ? (chain === '0x1d' ? 'Connected to Genesis L1.'
        : 'Select Genesis L1 (chain ID 29) to use this wallet here.')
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
    needsAdd = false;
    revision++;
    const handlers = {
      accountsChanged(accounts) {
        revision++;
        setAccounts(accounts);
        showSession();
      },
      chainChanged(value) {
        revision++;
        chain = parseChain(value);
        needsAdd = false;
        showSession();
      },
      disconnect() {
        revision++;
        account = '';
        chain = null;
        needsAdd = false;
        showSession();
      }
    };
    if (typeof provider.on === 'function' && typeof provider.removeListener === 'function') {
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
    const codes = errorCodes(error);
    if (codes.includes(4100) || codes.includes(4900)) {
      account = '';
      chain = null;
    }
    let message = 'Check your wallet connection and retry.';
    if (codes.includes(4001)) message = 'Request declined. You can try again.';
    else if (codes.includes(-32002)) message = 'A request is already pending. Open your wallet to continue.';
    else if (codes.includes(4100)) message = 'Wallet access was revoked. Select your wallet to reconnect.';
    else if (codes.includes(4900) || codes.includes(4901)) message = 'Wallet network connection unavailable. Check your wallet and retry.';
    else if (codes.includes(-32602)) message = 'The wallet rejected the network parameters. Check wallet support for custom networks.';
    else if (codes.includes(4200) || codes.includes(-32601)) message = 'This wallet does not support the requested method.';
    else if (codes.includes(4902)) message = 'The wallet still does not recognize Genesis L1. Check its custom network settings.';
    // Display only numeric codes and our own messages, excluding arbitrary provider data.
    const detail = codes.length ? ' (code ' + [...new Set(codes)].join(', ') + ')' : '';
    status.textContent = operation + ' failed' + detail + '. ' + message;
  }

  async function refresh(provider) {
    // Retry once if a wallet event arrives while the snapshot is being read.
    for (let attempt = 0; attempt < 2; attempt++) {
      const snapshot = revision;
      const [accounts, chainId] = await Promise.all([
        provider.request({ method: 'eth_accounts' }),
        provider.request({ method: 'eth_chainId' })
      ]);
      if (selected !== provider) return;
      if (snapshot !== revision) continue;
      const parsed = parseChain(chainId);
      if (!parsed || !Array.isArray(accounts)) throw new Error('Invalid wallet response');
      setAccounts(accounts);
      chain = parsed;
      showSession();
      return;
    }
  }

  async function connect(provider) {
    if (busy) return;
    busy = true;
    selectProvider(provider);
    status.textContent = 'Confirm account access in your wallet.';
    render();
    try {
      await provider.request({ method: 'eth_requestAccounts' });
      await refresh(provider);
    } catch (error) {
      account = '';
      chain = null;
      showError(error);
    } finally {
      busy = false;
      render();
    }
  }

  switchButton.addEventListener('click', async () => {
    if (busy || !selected || !account) return;
    const provider = selected;
    const adding = needsAdd;
    busy = true;
    status.textContent = adding ? 'Confirm adding Genesis L1 in your wallet.' : 'Confirm the network switch in your wallet.';
    render();
    try {
      await provider.request(adding
        ? { method: 'wallet_addEthereumChain', params: [genesis] }
        : { method: 'wallet_switchEthereumChain', params: [{ chainId: genesis.chainId }] });
      needsAdd = false;
      await refresh(provider);
    } catch (error) {
      if (!adding && errorCodes(error).includes(4902)) {
        needsAdd = true;
        status.textContent = 'Genesis L1 is missing. Select Add Genesis L1 to request it.';
      } else {
        chain = null;
        showError(error, adding ? 'Adding Genesis L1' : 'Switching to Genesis L1');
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
  });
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
    wallets.set(detail.info.uuid, { name: detail.info.name.slice(0, 80), provider: detail.provider });
    render();
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  render();
});
