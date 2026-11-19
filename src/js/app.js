import { createRegistry } from './registry.js';
import { localRegistry } from './registry.local.js';

document.addEventListener('DOMContentLoaded', () => {
  const searchForm = document.getElementById('search-form');
  const searchInput = document.getElementById('search-input');
  const searchResultArea = document.getElementById('search-result-area');
  const suggestionPills = document.querySelectorAll('.pill-suggestion');
  const mobileToggle = document.getElementById('mobile-toggle');
  const navLinks = document.querySelector('.nav-links');
  const zeroAddress = '0x' + '0'.repeat(40);
  let searchVersion = 0;

  function normalizeInput(raw) {
    const label = raw.endsWith('.gl1') ? raw.slice(0, -4) : raw;
    return /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(label) ? label : '';
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function resultCard(label, message) {
    const card = element('div', 'search-result-card', '');
    const header = element('div', 'result-card-header', '');
    header.append(element('span', 'result-name', label ? label + '.gl1' : 'Name search'));
    header.append(element('span', 'status-badge', 'Local Anvil'));
    card.append(header);
    card.append(element('p', 'demo-disclaimer-banner', message));
    const footer = element('div', 'result-card-footer', '');
    footer.append(element('span', 'result-meta-note', 'Local Anvil · Chain ID 31337'));
    footer.append(element('span', 'result-meta-note registry-address',
      'Contract: ' + (localRegistry.address || 'not configured')));
    card.append(footer);
    searchResultArea.replaceChildren(card);
    searchResultArea.style.display = 'block';
    return card;
  }

  function formatL1(wei) {
    const unit = 10n ** 18n;
    const fraction = (wei % unit).toString().padStart(18, '0').replace(/0+$/, '');
    return (wei / unit).toString() + (fraction ? '.' + fraction : '') + ' L1';
  }

  function renderResult(label, state) {
    const expired = state.owner !== null && state.timestamp > state.expiry;
    let availability = state.available ? 'Available' : 'Registered';
    if (expired) availability = state.available ? 'Expired · Available' : 'Expired · In grace period';
    const card = resultCard(label, availability + ' · Read from the local registry');
    const rows = element('div', 'address-mappings', '');
    const fields = [
      ['Annual price', formatL1(state.price)],
      ['Owner', state.owner || 'No token exists'],
      ['EVM resolution', state.resolved === zeroAddress ? 'No active EVM resolution (zero address)' : state.resolved],
      ['Expiry', state.owner === null ? 'No registration' : state.expiry.toString() + ' (Unix seconds)' + (expired ? ' · Expired' : ' · Active')],
      ['Block', state.blockNumber.toString()]
    ];
    for (const [title, value] of fields) {
      const row = element('div', 'address-row', '');
      row.append(element('span', 'address-type-tag', title));
      const wrap = element('div', 'address-value-wrap', '');
      wrap.append(element('span', 'address-val', value));
      if ((title === 'Owner' && state.owner) || (title === 'EVM resolution' && state.resolved !== zeroAddress)) {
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
    card.insertBefore(rows, card.lastElementChild);
  }

  function validateLocalConfig() {
    if (!localRegistry.address) throw new Error('Set the current local contract address in src/js/registry.local.js.');
    const rpc = new URL(localRegistry.rpcUrl);
    if (rpc.protocol !== 'http:' || rpc.hostname !== '127.0.0.1' || rpc.port !== '8545'
      || rpc.username || rpc.password || localRegistry.chainId !== 31337n) {
      throw new Error('Local search requires http://127.0.0.1:8545 and chain ID 31337.');
    }
  }

  async function search() {
    const version = ++searchVersion;
    searchResultArea.removeAttribute('aria-busy');
    const label = normalizeInput(searchInput.value);
    if (!label) {
      searchInput.setAttribute('aria-invalid', 'true');
      resultCard('', 'Use 3–63 lowercase ASCII letters, digits or hyphens, with no leading or trailing hyphen. An optional .gl1 suffix is accepted.');
      searchInput.focus();
      return;
    }
    searchInput.removeAttribute('aria-invalid');
    resultCard(label, 'Reading the local registry…');
    searchResultArea.setAttribute('aria-busy', 'true');
    try {
      validateLocalConfig();
      const registry = await createRegistry({
        address: localRegistry.address,
        rpcUrl: localRegistry.rpcUrl,
        expectedChainId: 31337n
      });
      const snapshot = await registry.snapshot();
      const id = await snapshot.idOf(label);
      const [available, price, owner, resolved, expiry] = await Promise.all([
        snapshot.available(label), snapshot.rentPrice(label, 1),
        snapshot.ownerOf(id), snapshot.resolve(label), snapshot.expiries(id)
      ]);
      if (version !== searchVersion) return;
      renderResult(label, { available, price, owner, resolved, expiry,
        timestamp: snapshot.timestamp, blockNumber: snapshot.blockNumber });
    } catch (error) {
      if (version !== searchVersion) return;
      // Adapter errors contain controlled messages, never raw RPC/provider messages.
      resultCard(label, 'Local registry unavailable. ' + error.message
        + ' Check Anvil and the configured deployment address, then retry.');
    } finally {
      if (version === searchVersion) searchResultArea.removeAttribute('aria-busy');
    }
  }

  searchForm.addEventListener('submit', event => {
    event.preventDefault();
    search();
  });
  searchInput.addEventListener('input', () => {
    ++searchVersion;
    searchResultArea.removeAttribute('aria-busy');
    searchInput.removeAttribute('aria-invalid');
    resultCard('', 'Submit a name to read the local registry.');
  });
  suggestionPills.forEach(pill => {
    pill.addEventListener('click', () => {
      searchInput.value = pill.getAttribute('data-name');
      search();
    });
  });
  resultCard('', localRegistry.address
    ? 'Search .gl1 names on your local Anvil registry.'
    : 'Configure the local contract address in src/js/registry.local.js to enable registry reads.');

  // --- Mobile Navigation Toggle ---
  if (mobileToggle && navLinks) {
    mobileToggle.addEventListener('click', () => {
      const isVisible = navLinks.style.display === 'flex';
      navLinks.style.display = isVisible ? 'none' : 'flex';
      if (!isVisible) {
        navLinks.style.flexDirection = 'column';
        navLinks.style.position = 'absolute';
        navLinks.style.top = '76px';
        navLinks.style.left = '0';
        navLinks.style.right = '0';
        navLinks.style.background = 'rgba(7, 8, 12, 0.98)';
        navLinks.style.padding = '24px';
        navLinks.style.borderBottom = '1px solid var(--border-subtle)';
      }
    });
  }
});
