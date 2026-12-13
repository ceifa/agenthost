// The slice of node:crypto that crypto.ts uses: MD5, which SSE-C headers carry
// and WebCrypto doesn't offer (and HMAC, which the tests use to derive key
// checks synchronously). Declared here for the same reason as node:zlib.
declare module "node:crypto" {
  interface Hash {
    update(data: Uint8Array | string): Hash;
    digest(encoding: "hex" | "base64" | "base64url"): string;
  }
  export function createHash(algorithm: "md5"): Hash;
  export function createHmac(algorithm: "sha256", key: Uint8Array): Hash;
}
