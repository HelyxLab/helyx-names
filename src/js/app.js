/**
 * HELYX NAMES — Interactive Prototype Logic
 * "Your identity on Genesis L1."
 * Pure Vanilla JavaScript · Client-Side Simulation Only
 */

document.addEventListener('DOMContentLoaded', () => {
  // --- DOM Elements ---
  const searchForm = document.getElementById('search-form');
  const searchInput = document.getElementById('search-input');
  const searchResultArea = document.getElementById('search-result-area');
  const suggestionPills = document.querySelectorAll('.pill-suggestion');
  const connectWalletBtns = document.querySelectorAll('.btn-connect-wallet');
  const walletModal = document.getElementById('wallet-modal');
  const closeModalBtn = document.getElementById('modal-close-btn');
  const mobileToggle = document.getElementById('mobile-toggle');
  const navLinks = document.querySelector('.nav-links');

  // --- Predefined Demonstrative Records (Offline Mock Data) ---
  const DEMO_DATABASE = {
    'lucas': {
      name: 'lucas.genesis',
      status: 'registered',
      statusLabel: 'Registered',
      cosmosAddress: 'genesis1gwqac243g2z3vryqsev7r8xqx76kr3re2q3fvr',
      evmAddress: '0x4381dC2aB14285160C808659E19cC037B561c479',
      valoperAddress: null,
      type: 'Personal Account',
      note: 'Verified demo profile for Lucas on Genesis L1.'
    },
    'validadorx': {
      name: 'validadorx.genesis',
      status: 'registered',
      statusLabel: 'Registered',
      cosmosAddress: 'genesis197j4r742r8w98w4l795w035y0q47s5j798v6l3',
      evmAddress: '0x97c55A2228498f8287B9590B0295F87216c5264b',
      valoperAddress: 'genesisvaloper197j4r742r8w98w4l795w035y0q47s5j798v6l3',
      type: 'Validator Operator',
      note: 'Active Genesis validator node identity.'
    },
    'wallet': {
      name: 'wallet.genesis',
      status: 'registered',
      statusLabel: 'Registered',
      cosmosAddress: 'genesis1k8m279z9q6z8k32j07w95q39s0v58q3948s9z2',
      evmAddress: '0x71C83648602b896F89e81b67f10b78A869a2B428',
      valoperAddress: null,
      type: 'Multi-sig Account',
      note: 'Ecosystem treasury reserve.'
    },
    'genesis': {
      name: 'genesis.genesis',
      status: 'reserved',
      statusLabel: 'Protocol Reserved',
      cosmosAddress: 'genesis1000000000000000000000000000000000000000',
      evmAddress: '0x000000000000000000000000000000000000Genesis',
      valoperAddress: null,
      type: 'Protocol Core',
      note: 'Reserved domain for core Genesis L1 governance.'
    }
  };

  // --- Normalization Utility ---
  function normalizeInput(raw) {
    if (!raw) return '';
    let val = raw.trim().toLowerCase();
    // Strip trailing or included .genesis if user typed it
    if (val.endsWith('.genesis')) {
      val = val.slice(0, -'.genesis'.length);
    }
    // Remove invalid characters for clean presentation
    return val.replace(/[^a-z0-9-]/g, '');
  }

  // --- Dynamic Mock Generator for Arbitrary Names ---
  function getMockResult(cleanName) {
    if (DEMO_DATABASE[cleanName]) {
      return DEMO_DATABASE[cleanName];
    }

    // Deterministic simulation based on string hash
    const isOdd = cleanName.length % 2 !== 0;

    if (isOdd) {
      // Mock Registered
      const hexSuffix = Array.from(cleanName).map(c => c.charCodeAt(0).toString(16)).join('').padEnd(20, 'a').slice(0, 20);
      return {
        name: `${cleanName}.genesis`,
        status: 'registered',
        statusLabel: 'Registered',
        cosmosAddress: `genesis1${cleanName.slice(0, 4)}qsev7r8xqx76kr3re${cleanName.length}q3fvr`,
        evmAddress: `0x${hexSuffix}4381dC2aB14285160C808659E`,
        valoperAddress: null,
        type: 'Demonstrative Account',
        note: 'Mock record generated for visual and layout preview.'
      };
    } else {
      // Mock Available
      return {
        name: `${cleanName}.genesis`,
        status: 'available',
        statusLabel: 'Available for Registration',
        cosmosAddress: null,
        evmAddress: null,
        valoperAddress: null,
        type: 'Unclaimed Domain',
        note: 'This name has not been registered in the demonstrative catalog.'
      };
    }
  }

  // --- Render Search Result ---
  function renderSearchResult(data, cleanName) {
    if (!searchResultArea) return;

    if (cleanName.length < 3) {
      searchResultArea.innerHTML = `
        <div class="search-result-card">
          <div class="demo-disclaimer-banner" style="background: rgba(239, 68, 68, 0.08); border-color: rgba(239, 68, 68, 0.25); color: #f87171;">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="12" cy="12" r="10"></circle>
              <line x1="12" y1="8" x2="12" y2="12"></line>
              <line x1="12" y1="16" x2="12.01" y2="16"></line>
            </svg>
            <span>Names must contain at least <strong>3 characters</strong> (lowercase letters, numbers and hyphens).</span>
          </div>
        </div>
      `;
      searchResultArea.style.display = 'block';
      return;
    }

    const isAvailable = data.status === 'available';
    const statusClass = isAvailable ? 'status-available' : 'status-registered';

    let addressesHtml = '';
    if (!isAvailable) {
      addressesHtml = `
        <div class="address-mappings">
          <div class="address-row">
            <div class="address-label-wrap">
              <span class="address-type-tag">
                <span class="tag-badge">Cosmos Bech32</span>
                Genesis Account
              </span>
            </div>
            <div class="address-value-wrap">
              <span class="address-val" id="cosmos-addr-val">${data.cosmosAddress}</span>
              <button class="btn-copy" data-target="cosmos-addr-val" title="Copy demonstrative address">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                </svg>
                <span>Copy</span>
              </button>
            </div>
          </div>

          <div class="address-row">
            <div class="address-label-wrap">
              <span class="address-type-tag">
                <span class="tag-badge">EVM Hex</span>
                Genesis EVM Address
              </span>
            </div>
            <div class="address-value-wrap">
              <span class="address-val" id="evm-addr-val">${data.evmAddress}</span>
              <button class="btn-copy" data-target="evm-addr-val" title="Copy demonstrative address">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                </svg>
                <span>Copy</span>
              </button>
            </div>
          </div>

          ${data.valoperAddress ? `
          <div class="address-row">
            <div class="address-label-wrap">
              <span class="address-type-tag">
                <span class="tag-badge">Validator Operator</span>
                Cosmos Valoper
              </span>
            </div>
            <div class="address-value-wrap">
              <span class="address-val" id="valoper-addr-val">${data.valoperAddress}</span>
              <button class="btn-copy" data-target="valoper-addr-val" title="Copy demonstrative address">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                  <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
                </svg>
                <span>Copy</span>
              </button>
            </div>
          </div>
          ` : ''}
        </div>
      `;
    } else {
      addressesHtml = `
        <div class="address-row" style="text-align: center; padding: 28px 16px;">
          <p style="color: var(--text-secondary); margin-bottom: 16px;">
            The name <strong style="color: #ffffff;">${data.name}</strong> is available to register.
          </p>
          <div style="display: flex; justify-content: center; gap: 12px;">
            <button class="btn btn-primary btn-connect-wallet" style="pointer-events: auto;">
              Register Name (Preview)
            </button>
          </div>
        </div>
      `;
    }

    searchResultArea.innerHTML = `
      <div class="search-result-card">
        <div class="result-card-header">
          <div class="result-name-wrap">
            <span class="result-name">${cleanName}</span>
            <span class="result-tld">.genesis</span>
          </div>
          <span class="status-badge ${statusClass}">
            <span style="width: 6px; height: 6px; border-radius: 50%; background: currentColor;"></span>
            ${data.statusLabel}
          </span>
        </div>

        <div class="demo-disclaimer-banner">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink: 0;">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="16" x2="12" y2="12"></line>
            <line x1="12" y1="8" x2="12.01" y2="8"></line>
          </svg>
          <span><strong>Demonstration Mode:</strong> Simulated data for visual preview. No real on-chain query or transaction executed.</span>
        </div>

        ${addressesHtml}

        <div class="result-card-footer">
          <span class="result-meta-note">${data.note}</span>
          <span class="result-meta-note" style="font-family: var(--font-mono);">Chain ID: 29 (EVM) · genesis_29-2</span>
        </div>
      </div>
    `;

    searchResultArea.style.display = 'block';

    // Bind copy buttons inside newly rendered card
    bindCopyButtons();
  }

  // --- Copy to Clipboard Handler ---
  function bindCopyButtons() {
    const copyBtns = searchResultArea.querySelectorAll('.btn-copy');
    copyBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const targetId = btn.getAttribute('data-target');
        const targetEl = document.getElementById(targetId);
        if (!targetEl) return;

        const textToCopy = targetEl.textContent.trim();
        navigator.clipboard.writeText(textToCopy).then(() => {
          const originalHtml = btn.innerHTML;
          btn.classList.add('copied');
          btn.innerHTML = `
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
            <span>Copied!</span>
          `;
          setTimeout(() => {
            btn.classList.remove('copied');
            btn.innerHTML = originalHtml;
          }, 2000);
        }).catch(() => {
          // Fallback if clipboard API is restricted
          alert('Address: ' + textToCopy);
        });
      });
    });

    // Re-bind modal triggers for buttons created inside card
    const innerRegisterBtns = searchResultArea.querySelectorAll('.btn-connect-wallet');
    innerRegisterBtns.forEach(b => {
      b.addEventListener('click', openWalletModal);
    });
  }

  // --- Search Form Submit Handler ---
  if (searchForm && searchInput) {
    searchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const clean = normalizeInput(searchInput.value);
      if (!clean) {
        searchInput.focus();
        return;
      }
      const result = getMockResult(clean);
      renderSearchResult(result, clean);
    });
  }

  // --- Suggestion Pills Handler ---
  suggestionPills.forEach(pill => {
    pill.addEventListener('click', () => {
      const name = pill.getAttribute('data-name');
      if (searchInput && name) {
        searchInput.value = name;
        const clean = normalizeInput(name);
        const result = getMockResult(clean);
        renderSearchResult(result, clean);
      }
    });
  });

  // --- Wallet Connection Modal Simulation ---
  function openWalletModal(e) {
    if (e) e.preventDefault();
    if (walletModal) {
      walletModal.classList.add('active');
    }
  }

  function closeWalletModal() {
    if (walletModal) {
      walletModal.classList.remove('active');
    }
  }

  connectWalletBtns.forEach(btn => {
    btn.addEventListener('click', openWalletModal);
  });

  if (closeModalBtn) {
    closeModalBtn.addEventListener('click', closeWalletModal);
  }

  if (walletModal) {
    walletModal.addEventListener('click', (e) => {
      if (e.target === walletModal) {
        closeWalletModal();
      }
    });
  }

  // Close on Escape key
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeWalletModal();
    }
  });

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
