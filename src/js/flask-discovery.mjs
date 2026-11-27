const PRIVATE_ORIGIN = 'http://127.0.0.1:8000';
const FLASK_RDNS = 'io.metamask.flask';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function readFlaskCandidate(event) {
  try {
    const { info, provider } = event.detail;
    if (info?.rdns !== FLASK_RDNS) return null;

    // Metadata is self-reported. Validate the announcement without using its icon or name.
    if (
      typeof info.uuid !== 'string' || !UUID_V4.test(info.uuid) ||
      typeof info.name !== 'string' || !info.name.trim() ||
      typeof info.icon !== 'string' || !info.icon.trim() ||
      !provider || typeof provider !== 'object' ||
      typeof provider.request !== 'function' ||
      typeof provider.on !== 'function' ||
      typeof provider.removeListener !== 'function'
    ) return null;

    return provider;
  } catch {
    // A malformed announcement can include property accessors that throw.
    return null;
  }
}

export function isPrivateSnapOrigin(browser) {
  return browser.location.origin === PRIVATE_ORIGIN;
}

export function discoverFlask(browser, report) {
  if (!isPrivateSnapOrigin(browser)) {
    report('outside-origin');
    return;
  }

  let candidate = null;
  let ambiguous = false;
  report('waiting');

  // Keep listening for announcements throughout the lifetime of the page.
  browser.addEventListener('eip6963:announceProvider', (event) => {
    if (ambiguous) return;
    const provider = readFlaskCandidate(event);
    if (ambiguous || !provider || provider === candidate) return;

    if (candidate) {
      ambiguous = true;
      candidate = null;
      report('ambiguous');
      return;
    }

    candidate = provider;
    report('detected', provider);
  });

  browser.dispatchEvent(new browser.Event('eip6963:requestProvider'));
}
