// Encryption at rest with R2 SSE-C; the key scheme is in ARCHITECTURE.md §6.8.

import { createHash } from "node:crypto";
import type { Env } from "./env";
import { base64url, timingSafeEqual, toHex } from "./ids";
import type { SiteMeta } from "./storage";

export class EncryptionUnavailableError extends Error {
  constructor() {
    super("encryption is not configured on this instance (ENCRYPTION_PEPPER)");
    this.name = "EncryptionUnavailableError";
  }
}

const encoder = new TextEncoder();

// HMAC keys by their hex, imported once per isolate.
const hmacKeys = new Map<string, Promise<CryptoKey>>();
function hmacKey(hexKey: string): Promise<CryptoKey> {
  let key = hmacKeys.get(hexKey);
  if (!key) {
    if (hmacKeys.size >= 1000) hmacKeys.clear();
    key = crypto.subtle.importKey("raw", hexBytes(hexKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    hmacKeys.set(hexKey, key);
  }
  return key;
}

function pepperKey(env: Env): Promise<CryptoKey> {
  const pepper = env.ENCRYPTION_PEPPER?.trim() ?? "";
  if (!/^[0-9a-f]{64}$/i.test(pepper)) throw new EncryptionUnavailableError();
  return hmacKey(pepper);
}

// Whether this instance can encrypt; without the pepper nothing new is written.
export function encryptionConfigured(env: Env): boolean {
  try {
    void pepperKey(env);
    return true;
  } catch {
    return false;
  }
}

type Label = "check" | "dek" | "cache" | "root" | "owner";

// Neither part contains a NUL: site ids are [a-z0-9_-] and secrets are printable.
async function prf(env: Env, label: Label, siteId: string, secret: string): Promise<Uint8Array> {
  const mac = await crypto.subtle.sign("HMAC", await pepperKey(env), encoder.encode(`agenthost/v1/${label}\0${siteId}\0${secret}`));
  return new Uint8Array(mac);
}

// What a share record keeps to recognise its current key: useless without the pepper.
export const keyCheck = async (env: Env, siteId: string, key: string) => base64url(await prf(env, "check", siteId, key));

// The SSE-C key for a share whose root key is `root`, as hex.
export const dekFor = async (env: Env, siteId: string, root: string) => toHex(await prf(env, "dek", siteId, root));

// A segment of every edge cache key holding the share's content, so a request
// that lacks the key cannot even address those entries.
export const cacheTag = async (env: Env, siteId: string, key: string) => base64url(await prf(env, "cache", siteId, key)).slice(0, 22);

async function aead(env: Env, label: Label, siteId: string, secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", await prf(env, label, siteId, secret), "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(key: CryptoKey, aad: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad) }, key, encoder.encode(plaintext)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return base64url(out);
}

async function open(key: CryptoKey, aad: string, sealed: string): Promise<string> {
  const bytes = fromB64url(sealed);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: encoder.encode(aad) }, key, bytes.slice(12));
  return new TextDecoder().decode(pt);
}

// How a share's files are read and written once a request holds its key.
export interface Sealed { dek: string; tag: string }

// For a holder of `key`, the share's current access key (already checked by the caller).
export async function sealedFor(env: Env, siteId: string, meta: SiteMeta, key: string): Promise<Sealed> {
  const root = await rootOf(env, siteId, meta, key);
  const [dek, tag] = await Promise.all([dekFor(env, siteId, root), cacheTag(env, siteId, key)]);
  return { dek, tag };
}

// For a share never rotated, whose current key is `key`: a new one, or a guess
// made before the record is read (a wrong one costs the head start only, since
// R2 refuses a read under the wrong key).
export async function sealedForRoot(env: Env, siteId: string, key: string): Promise<Sealed> {
  const [dek, tag] = await Promise.all([dekFor(env, siteId, key), cacheTag(env, siteId, key)]);
  return { dek, tag };
}

// The owner's way in: the share's current key, and what reads its files.
export async function ownerSealed(env: Env, siteId: string, meta: SiteMeta, tokenHash: string): Promise<{ key: string; sealed: Sealed }> {
  const key = await ownerAccessKey(env, siteId, meta, tokenHash);
  return { key, sealed: await sealedFor(env, siteId, meta, key) };
}

export async function keyMatches(env: Env, siteId: string, meta: SiteMeta, key: string): Promise<boolean> {
  return timingSafeEqual(await keyCheck(env, siteId, key), meta.keyCheck);
}

export const sameSealed = (a: Sealed, b: Sealed) => a.dek === b.dek && a.tag === b.tag;

export async function ownerAccessKey(env: Env, siteId: string, meta: SiteMeta, tokenHash: string): Promise<string> {
  return meta.openKey ?? open(await aead(env, "owner", siteId, tokenHash), siteId, meta.ownerKey);
}

// The key fields of a private share whose current key is `key` and root `root`.
// The owner's copy is sealed under the token's hash, not its secret: whatever
// holds the pepper and the bucket opens it (ARCHITECTURE.md §6.8).
export async function keyFields(env: Env, siteId: string, tokenHash: string, key: string, root: string): Promise<Pick<SiteMeta, "keyCheck" | "ownerKey" | "rootKey">> {
  const [check, ownerKey, rootKey] = await Promise.all([
    keyCheck(env, siteId, key),
    seal(await aead(env, "owner", siteId, tokenHash), siteId, key),
    root === key ? undefined : seal(await aead(env, "root", siteId, key), siteId, root),
  ]);
  return { keyCheck: check, ownerKey, ...(rootKey ? { rootKey } : {}) };
}

// Only a holder of the current key opens the root it seals.
export async function rootOf(env: Env, siteId: string, meta: SiteMeta, key: string): Promise<string> {
  return meta.rootKey ? open(await aead(env, "root", siteId, key), siteId, meta.rootKey) : key;
}

export function withoutKeys(meta: SiteMeta) {
  const { keyCheck: _c, ownerKey: _o, rootKey: _r, openKey: _p, ...rest } = meta;
  return rest;
}

// Each file gets its own SSE-C key, from the share's DEK and its path in the
// share. A key that leaves the Worker (the headers of a presigned upload, which
// end up in an agent's logs) then opens only the file it was handed for.
export async function fileKey(dek: string, path: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(dek), encoder.encode(`agenthost/v1/file\0${path}`))));
}

// The three headers an SSE-C write or read needs over the S3 API.
export function sseHeaders(dek: string, prefix = "x-amz-server-side-encryption-customer"): Record<string, string> {
  const key = hexBytes(dek);
  return {
    [`${prefix}-algorithm`]: "AES256",
    [`${prefix}-key`]: btoa(String.fromCharCode(...key)),
    [`${prefix}-key-md5`]: createHash("md5").update(key).digest("base64"),
  };
}

// What R2 reports as an object's ssecKeyMd5 for this key.
export const keyMd5 = (dek: string) => createHash("md5").update(hexBytes(dek)).digest("hex");

function hexBytes(hexString: string): Uint8Array {
  const out = new Uint8Array(hexString.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hexString.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
