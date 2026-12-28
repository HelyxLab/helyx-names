// Informational annual quotes only. The registration and renewal flows retain
// their existing independent, transaction-specific price verification.
import { normalizeName } from './registry.js';
const UNIT = 10n ** 18n;
const MAX_PRICE = ((1n << 256n) - 1n) / 10n;
export const MAX_PRICE_AGE_MS = 300_000;
export const CATEGORIES = Object.freeze([
  Object.freeze({ key: '3', sample: 'abc' }),
  Object.freeze({ key: '4', sample: 'abcd' }),
  Object.freeze({ key: '5+', sample: 'abcde' })
]);
export function categoryFor(label) {
  return typeof label === 'string' && normalizeName(label) === label && label.length >= 3 && label.length <= 63
    ? label.length >= 5 ? '5+' : String(label.length) : null;
}
export function formatL1(wei) {
  const fraction = (wei % UNIT).toString().padStart(18, '0').replace(/0+$/, '');
  return (wei / UNIT).toString() + (fraction ? '.' + fraction : '') + ' L1';
}
export function priceExpiry(snapshot, now = Date.now()) {
  if (typeof snapshot?.timestamp !== 'bigint' || snapshot.timestamp < 0n ||
      typeof snapshot.blockNumber !== 'bigint' || snapshot.blockNumber < 0n ||
      !Number.isSafeInteger(now)) throw new Error('Invalid registry block.');
  const timestamp = Number(snapshot.timestamp * 1000n);
  if (!Number.isSafeInteger(timestamp) || timestamp > now || now - timestamp >= MAX_PRICE_AGE_MS)
    throw new Error('Registry price block is not current.');
  return timestamp + MAX_PRICE_AGE_MS;
}

export async function readAnnualOverview(snapshot, { quote = null, reserved, now = Date.now } = {}) {
  priceExpiry(snapshot, now());
  const [shortReserved, ...prices] = await Promise.all([
    reserved === undefined ? snapshot.shortNamesReleaseAt().then(opening => {
      if (typeof opening !== 'bigint' || opening < 0n) throw new Error('Invalid short-name status.');
      return opening === 0n || snapshot.timestamp < opening;
    }) : reserved,
    ...CATEGORIES.map(({key, sample}) => quote && categoryFor(quote.label) === key
      ? quote.price : snapshot.rentPrice(sample, 1))
  ]);
  if (typeof shortReserved !== 'boolean' || prices.some(price =>
      typeof price !== 'bigint' || price <= 0n || price > MAX_PRICE)) throw new Error('Invalid annual prices.');
  const checkedAt = now();
  const expiry = priceExpiry(snapshot, checkedAt);
  return { prices, shortReserved, block: snapshot.blockNumber, blockTime: snapshot.timestamp,
    checkedAt, expiry };
}

// The only explorer route used here is the verified Genesis L1 deployment.
export function contractExplorerUrl(chain, address) {
  return chain === 29n && typeof address === 'string' &&
    address.toLowerCase() === '0x37fc8a647ef9b366ee9c9181ca739439c9d292df'
    ? 'https://gl1x.com/address/' + address : null;
}

export function bindPriceOverview({ root, readSnapshot, source, now = Date.now,
  schedule = setTimeout, cancel = clearTimeout, page = document }) {
  if (!root) return null;
  const status = root.querySelector('[data-price-status]');
  const short = root.querySelector('[data-short-status]');
  const button = root.querySelector('[data-price-refresh]');
  const fields = CATEGORIES.map(({key}) => root.querySelector('[data-price="' + key + '"]'));
  let generation = 0;
  let timer = null;
  let expiry = null;
  function reset(message) {
    if (timer !== null) cancel(timer);
    timer = expiry = null;
    for (const field of fields) field.textContent = 'Unavailable';
    short.textContent = 'Status unavailable';
    status.textContent = message;
  }
  function expire() {
    if (expiry !== null && now() >= expiry) {
      reset('Prices expired. Refresh to check again.');
    }
  }
  async function refresh(snapshot, options = {}) {
    const id = ++generation;
    reset('Checking annual registration prices…');
    button.disabled = true;
    root.setAttribute('aria-busy', 'true');
    try {
      const current = snapshot || await readSnapshot();
      const result = await readAnnualOverview(current, { ...options, now });
      if (id !== generation) return;
      if (now() >= result.expiry) throw new Error('Prices expired.');
      for (let i = 0; i < fields.length; i++) fields[i].textContent = formatL1(result.prices[i]);
      short.textContent = result.shortReserved ? 'Not launched' : 'Check the individual name';
      status.textContent = source + ' · Block ' + result.block + ' (' +
        new Date(Number(result.blockTime * 1000n)).toISOString() + ') · Checked ' +
        new Date(result.checkedAt).toISOString();
      expiry = result.expiry;
      timer = schedule(expire, Math.max(0, expiry - now()));
    } catch {
      if (id === generation) reset('Prices unavailable. Refresh to check again.');
    } finally {
      if (id === generation) {
        button.disabled = false;
        root.removeAttribute('aria-busy');
      }
    }
  }
  button.addEventListener('click', () => refresh());
  page.addEventListener('visibilitychange', expire);
  reset('Prices not checked yet.');
  root.hidden = false;
  return { refresh, invalidate() {
    generation++;
    reset('Prices unavailable. Refresh to check again.');
    button.disabled = false;
    root.removeAttribute('aria-busy');
  } };
}
