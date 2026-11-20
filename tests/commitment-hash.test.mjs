import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateCommitment } from '../src/js/commitment.js';

const address = n => '0x' + n.toString(16).padStart(40, '0');
const bytes32 = n => '0x' + n.toString(16).padStart(64, '0');
const inputs = { contract: address(0x10000), chainId: '0x7a69', account: address(2), label: 'lucas', numYears: 1, secret: bytes32(3) };

// These same digests are checked against GL1Names.makeCommitment in GL1Names.t.sol.
test('browser hashing matches the Solidity ABI string and commitment domain vectors', () => {
  const vectors = [
    [{}, '749a94a07eade3b0de94ab6b43f4dde65707942123243e77fe57d1b8845511f7'],
    [{ label: 'a'.repeat(3) }, '4c8031229ad40806c244a6d0f4b2b648111f36b006ed1db2fb70b1b32dd4684b'],
    [{ label: 'a'.repeat(31) }, 'b89ae87b484c8a0a24291487db25e6aee6140036fb21bd58f8a593066729bdde'],
    [{ label: 'a'.repeat(32) }, 'af4ecad44305601a284398dfc39f63458b66eac17c671a4aa3e25b021fb4e014'],
    [{ label: 'a'.repeat(33) }, '96f2af85dc2e80a3f538e8c68cf89e120be04cc04af981fa24a749fd78d6a65e'],
    [{ label: 'a'.repeat(63) }, 'b6c048c499168155c1b32d43b0cfaf262dc2d7a0070f7eaf7718bc8e755b42fb'],
    [{ label: 'aé' }, '00906d1b1fbb375693e1cb4890b2d267a1b94fec5209f3d5406b8f877f6a43c9'],
    [{ contract: address(0x10001) }, 'b9ba16c8242642876505a580f47725f99f389b1171d2bc4a583ffdf1e950f43c'],
    [{ chainId: 29n }, '06197684b3fa9c35c88a8ed2a7e3782d754191117a7c60c10ea0f5bafb920406'],
    [{ account: address(4) }, 'f12ff553e4a0b4f840bf8c086ca24f8f8e7b823766c2b525fc80fe9581c5cda8'],
    [{ numYears: 10 }, 'b2f15d5cc37bc30c028abfc18a897e7c57240fd71a1dc7a3f2d00bec9920ad89'],
    [{ secret: bytes32(5) }, 'fc3118aa980a541f5c5ac3775ba333cfe3a6c850b3084f1210916a52fb4f7535']
  ];
  for (const [overrides, digest] of vectors) {
    assert.equal(calculateCommitment({ ...inputs, ...overrides }), '0x' + digest);
  }
});

test('browser hashing validates digests from saved registration records', () => {
  const saved = { ...inputs, schema: 1, commitState: 'submitted',
    contract: '0x5fbdb2315678afecb367f032d93f642f64180aa3', account: '0x' + 'a'.repeat(40), secret: '0x' + 'a'.repeat(64),
    commitment: '0xf030623e3af52fad92521e640deb7456bc75a5164f60bdc29b342b08ba902e84' };
  assert.equal(calculateCommitment(saved), saved.commitment);
  assert.equal(calculateCommitment({ ...saved, numYears: 5 }), '0xc399ce8213e72c48c5baaa76a0232c8590b6994f526aee16f82a611ff87a0045');
});
