# Keccak-256 provenance

`keccak256.js` is a tree-shaken browser ES module from `@noble/hashes` **2.0.1**, upstream commit `d30e0707258f4cf0d4fb5dd6062436f8c1e997eb`. It exports `keccak_256` from the release's `sha3.js`. The MIT license is preserved in `noble-hashes.LICENSE`.

- [Signed upstream release](https://github.com/paulmillr/noble-hashes/releases/tag/2.0.1)
- [Published tarball](https://registry.npmjs.org/@noble/hashes/-/hashes-2.0.1.tgz)
- Tarball integrity: `sha512-XlOlEbQcE9fmuXxrVTXCTlG2nlRXa9Rj3rr5Ue/+tX+nmkgbX720YHh0VR3hBF9xDvwnb8D2shVGOwNx+ulArw==`
- Bundle SHA-256: `ac8136ef9a62303343a92dea211d7cff98ec4e4e99b3b3b34c40838aead11835`
- License SHA-256: `4f221aee6e072336700c408c68ab3b96a3fc09f6aebe6f48f1bd99e5ef13faec`

To reproduce, verify the tarball integrity above, extract its `package/` contents into `noble/` in a temporary directory, and run the following there with esbuild **0.25.12**. The build tool is only needed to regenerate the checked-in artifact.

```sh
printf '%s\n' 'export { keccak_256 } from "./noble/sha3.js";' > entry.js
esbuild entry.js --bundle --format=esm --platform=browser --target=es2020 --legal-comments=none --outfile=keccak256.js
sha256sum keccak256.js noble/LICENSE
```
