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
  const mobileToggle = document.getElementById('mobile-toggle');
  const navLinks = document.querySelector('.nav-links');

  // --- Predefined Demonstrative Records (Offline Mock Data) ---
  const DEMO_DATABASE = {
    'lucas': {
      name: 'lucas.gl1',
      status: 'registered',
      statusLabel: 'Registered (demo)',
      evmAddress: '0x4381dC2aB14285160C808659E19cC037B561c479',
      type: 'Personal Account',
      note: 'Illustrative EVM profile for Lucas.'
    },
    'validadorx': {
      name: 'validadorx.gl1',
      status: 'registered',
      statusLabel: 'Registered (demo)',
      evmAddress: '0x97c55A2228498f8287B9590B0295F87216c5264b',
      type: 'Validator Operator',
      note: 'Illustrative EVM profile for a validator.'
    },
    'wallet': {
      name: 'wallet.gl1',
      status: 'registered',
      statusLabel: 'Registered (demo)',
      evmAddress: '0x71C83648602b896F89e81b67f10b78A869a2B428',
      type: 'Multi-sig Account',
      note: 'Illustrative EVM treasury profile.'
    },
    'genesis': {
      name: 'genesis.gl1',
      status: 'reserved',
      statusLabel: 'Reserved (demo)',
      evmAddress: '0x0000000000000000000000000000000000000000',
      type: 'Protocol Core',
      note: 'Illustrative reserved label in the demo catalog.'
    }
  };

  // Accept the contract's ASCII label syntax and an optional official suffix.
  function normalizeInput(raw) {
    const label = raw.endsWith('.gl1') ? raw.slice(0, -4) : raw;
    return /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(label) ? label : '';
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
      const hexSuffix = Array.from(cleanName).map(c => c.charCodeAt(0).toString(16)).join('').padEnd(40, 'a').slice(0, 40);
      return {
        name: `${cleanName}.gl1`,
        status: 'registered',
        statusLabel: 'Registered (demo)',
        evmAddress: `0x${hexSuffix}`,
        type: 'Demonstrative Account',
        note: 'Mock record generated for visual and layout preview.'
      };
    } else {
      // Mock Available
      return {
        name: `${cleanName}.gl1`,
        status: 'available',
        statusLabel: 'Available (demo)',
        evmAddress: null,
        type: 'Unclaimed Domain',
        note: 'This name has not been registered in the demonstrative catalog.'
      };
    }
  }

  // --- Render Search Result ---
  function renderSearchResult(data, cleanName) {
    if (!searchResultArea) return;

    if (!cleanName) {
      searchResultArea.innerHTML = `
        <div class="search-result-card">
          <div class="demo-disclaimer-banner" style="background: rgba(239, 68, 68, 0.08); border-color: rgba(239, 68, 68, 0.25); color: #f87171;">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="12" cy="12" r="10"></circle>
              <line x1="12" y1="8" x2="12" y2="12"></line>
              <line x1="12" y1="16" x2="12.01" y2="16"></line>
            </svg>
            <span>Use <strong>3–63 lowercase ASCII letters, digits or hyphens</strong>, with no leading or trailing hyphen. An optional .gl1 suffix is accepted. Spaces and other characters are invalid.</span>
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

        </div>
      `;
    } else {
      addressesHtml = `
        <div class="address-row" style="text-align: center; padding: 28px 16px;">
          <p style="color: var(--text-secondary); margin-bottom: 16px;">
            The name <strong style="color: #ffffff;">${data.name}</strong> is available in this demo. Live availability has not been checked.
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
            <span class="result-tld">.gl1</span>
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
          <span class="result-meta-note" style="font-family: var(--font-mono);">Chain ID: 29 (EVM)</span>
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


  }

  // --- Search Form Submit Handler ---
  if (searchForm && searchInput) {
    searchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const clean = normalizeInput(searchInput.value);
      if (!clean) {
        renderSearchResult(null, clean);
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
