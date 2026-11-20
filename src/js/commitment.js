import { keccak_256 } from './vendor/keccak256.js';

function hexBytes(value, length) {
  if (typeof value !== 'string' || value.length !== 2 + 2 * length || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error('Invalid commitment address or secret.');
  }
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index++) {
    bytes[index] = Number.parseInt(value.slice(2 + 2 * index, 4 + 2 * index), 16);
  }
  return bytes;
}

function writeUint256(bytes, offset, value) {
  if (!(typeof value === 'bigint' || Number.isSafeInteger(value)
    || (typeof value === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value)))) {
    throw new Error('Invalid commitment integer.');
  }
  let number = BigInt(value);
  if (number < 0n || number >= (1n << 256n)) throw new Error('Invalid commitment integer.');
  for (let index = offset + 31; index >= offset; index--) {
    bytes[index] = Number(number & 255n);
    number >>= 8n;
  }
}

export function calculateCommitment({ contract, chainId, account, label, numYears, secret }) {
  if (typeof label !== 'string') throw new Error('Invalid commitment label.');
  const labelBytes = new TextEncoder().encode(label);
  const headLength = 6 * 32;
  const encoded = new Uint8Array(headLength + 32 + Math.ceil(labelBytes.length / 32) * 32);

  // abi.encode(address, uint256, address, string, uint256, bytes32)
  encoded.set(hexBytes(contract, 20), 12);
  writeUint256(encoded, 32, chainId);
  encoded.set(hexBytes(account, 20), 2 * 32 + 12);
  writeUint256(encoded, 3 * 32, headLength);
  writeUint256(encoded, 4 * 32, numYears);
  encoded.set(hexBytes(secret, 32), 5 * 32);
  writeUint256(encoded, headLength, labelBytes.length);
  encoded.set(labelBytes, headLength + 32);

  const digest = keccak_256(encoded);
  return '0x' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
