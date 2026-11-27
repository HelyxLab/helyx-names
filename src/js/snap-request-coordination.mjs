export const REQUEST_RECORD_KEY = 'helyx-names:snap-request-unresolved';
export const COORDINATION_UNAVAILABLE = Symbol('coordination unavailable');

function storageFor(browser) {
  const storage = browser.localStorage;
  if (
    typeof browser.navigator.locks?.request !== 'function' ||
    typeof storage?.getItem !== 'function' ||
    typeof storage.setItem !== 'function' ||
    typeof storage.removeItem !== 'function'
  ) throw COORDINATION_UNAVAILABLE;
  return storage;
}

export function readRequestRecord(storage) {
  try {
    return storage.getItem(REQUEST_RECORD_KEY);
  } catch {
    throw COORDINATION_UNAVAILABLE;
  }
}

export function requestRecordState(browser) {
  try {
    return readRequestRecord(storageFor(browser)) === null ? 'clear' : 'unresolved';
  } catch {
    return 'unavailable';
  }
}

export async function withRequestLock(browser, handle) {
  let outcome;
  try {
    const storage = storageFor(browser);
    outcome = await browser.navigator.locks.request(
      REQUEST_RECORD_KEY,
      { mode: 'exclusive', ifAvailable: true },
      async (lock) => {
        if (!lock) return { result: 'lock-busy' };
        try {
          return { result: await handle(storage) };
        } catch (error) {
          return { error };
        }
      },
    );
  } catch {
    throw COORDINATION_UNAVAILABLE;
  }
  if (!outcome) throw COORDINATION_UNAVAILABLE;
  if (Object.hasOwn(outcome, 'error')) throw outcome.error;
  return outcome.result;
}

export function writeRequestRecord(storage, value) {
  try {
    if (value === null) storage.removeItem(REQUEST_RECORD_KEY);
    else storage.setItem(REQUEST_RECORD_KEY, value);
    if (readRequestRecord(storage) !== value) throw COORDINATION_UNAVAILABLE;
  } catch {
    throw COORDINATION_UNAVAILABLE;
  }
}
