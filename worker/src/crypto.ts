// Encryption at rest. A share's files are stored with R2 SSE-C: R2 encrypts
// them with a key it is handed on every read and write, and keeps nothing that
// decrypts them. That key (the DEK) is never stored by us either. It is derived
// from two halves, and either one alone opens nothing:
//
// - the share's access key, which travels in the link and the reader's cookie;
// - ENCRYPTION_PEPPER, a Worker secret that never touches the bucket.
//
// Every derivation is HMAC-SHA256 keyed by the pepper over a labelled message,
// so a bucket dump (records, files, keys' MD5s) without the pepper gives an
// attacker nothing to test guessed access keys against.
//
// The DEK comes from the share's first key, its root. A rotation mints a new
// access key and seals the root under it (rootKey), so rotating stays one
// record write while old links stop working. The owner gets the current key
// back by opening ownerKey with its token.

import { createHash } from "node:crypto";
import type { Env } from "./env";
import { sha256Hex, timingSafeEqual } from "./ids";
import type { SiteMeta } from "./storage";

export class EncryptionUnavailableError extends Error {
  constructor() {
    super("encryption is not configured on this instance (ENCRYPTION_PEPPER)");
    this.name = "EncryptionUnavailableError";
  }
}

const encoder = new TextEncoder();
const peppers = new Map<string, Promise<CryptoKey>>();

function pepperKey(env: Env): Promise<CryptoKey> {
  const pepper = env.ENCRYPTION_PEPPER?.trim() ?? "";
  if (!/^[0-9a-f]{64}$/i.test(pepper)) throw new EncryptionUnavailableError();
  let key = peppers.get(pepper);
  if (!key) {
    key = crypto.subtle.importKey("raw", hexBytes(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    peppers.set(pepper, key);
  }
  return key;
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

type Label = "check" | "dek" | "cache" | "root" | "owner" | "legacy";

// Neither part contains a NUL: site ids are [a-z0-9_-] and secrets are printable.
async function prf(env: Env, label: Label, siteId: string, secret: string): Promise<Uint8Array> {
  const mac = await crypto.subtle.sign("HMAC", await pepperKey(env), encoder.encode(`agenthost/v1/${label}\0${siteId}\0${secret}`));
  return new Uint8Array(mac);
}

// What a share record keeps to recognise its current key: useless without the pepper.
export const keyCheck = async (env: Env, siteId: string, key: string) => b64url(await prf(env, "check", siteId, key));

// The SSE-C key for a share whose root key is `root`, as hex.
export const dekFor = async (env: Env, siteId: string, root: string) => hex(await prf(env, "dek", siteId, root));

// A segment of every edge cache key holding the share's content, so a request
// that lacks the key cannot even address those entries.
export const cacheTag = async (env: Env, siteId: string, key: string) => b64url(await prf(env, "cache", siteId, key)).slice(0, 22);

async function aead(env: Env, label: Label, siteId: string, secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", await prf(env, label, siteId, secret), "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(key: CryptoKey, aad: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad) }, key, encoder.encode(plaintext)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64url(out);
}

async function open(key: CryptoKey, aad: string, sealed: string): Promise<string> {
  const bytes = fromB64url(sealed);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: encoder.encode(aad) }, key, bytes.slice(12));
  return new TextDecoder().decode(pt);
}

// The root key, sealed under the current access key: only a holder of that key can open it.
export const sealRoot = async (env: Env, siteId: string, key: string, root: string) => seal(await aead(env, "root", siteId, key), siteId, root);
const openRoot = async (env: Env, siteId: string, key: string, sealed: string) => open(await aead(env, "root", siteId, key), siteId, sealed);

// The current access key, sealed for the owner token's secret.
export const sealForOwner = async (env: Env, siteId: string, ownerSecret: string, key: string) => seal(await aead(env, "owner", siteId, ownerSecret), siteId, key);

// A migrated share's key, sealed under the pepper alone until its owner next
// writes to it; only the migration produces these (the owner's secret was not there).
export const sealLegacy = async (env: Env, siteId: string, key: string) => seal(await aead(env, "legacy", siteId, ""), siteId, key);

export const isEncrypted = (meta: SiteMeta) => meta.keyCheck !== undefined;

// How a share's files are read and written once a request holds its key.
// plain: a share from before encryption, stored in clear, whose cache keys
// stay as they were (tag ""); its dek, when the key is known, is what the
// migration encrypts it under, for a file it has already copied.
export interface Sealed { dek: string | null; tag: string; plain?: boolean }
export const PLAIN: Sealed = { dek: null, tag: "", plain: true };

// For a holder of `key`, the share's current access key (already checked by the caller).
export async function sealedFor(env: Env, siteId: string, meta: SiteMeta, key: string | null): Promise<Sealed> {
  if (!isEncrypted(meta)) return key === null || !encryptionConfigured(env) ? PLAIN : { ...PLAIN, dek: await dekFor(env, siteId, key) };
  if (key === null) throw new Error("an encrypted share needs its key");
  const root = meta.rootKey ? await openRoot(env, siteId, key, meta.rootKey) : key;
  const [dek, tag] = await Promise.all([dekFor(env, siteId, root), cacheTag(env, siteId, key)]);
  return { dek, tag };
}

// Before the record is read: what `key` would open if it were the share's
// current key and the share had never been rotated. A wrong guess costs the
// head start only, since R2 refuses a read under the wrong key.
export async function guessSealed(env: Env, siteId: string, key: string): Promise<Sealed> {
  const [dek, tag] = await Promise.all([dekFor(env, siteId, key), cacheTag(env, siteId, key)]);
  return { dek, tag };
}

// Whether `key` is the share's current access key, whichever scheme the record uses.
export async function keyMatches(env: Env, siteId: string, meta: SiteMeta, key: string): Promise<boolean> {
  if (meta.keyCheck !== undefined) return timingSafeEqual(await keyCheck(env, siteId, key), meta.keyCheck);
  if (meta.accessKey !== undefined) return timingSafeEqual(key, meta.accessKey);
  return meta.keyHash !== undefined && timingSafeEqual(await sha256Hex(key), meta.keyHash);
}

// Whether readers need a key: a private share with one.
export const isGated = (meta: SiteMeta) => !meta.public && !!(meta.accessKey || meta.keyHash || meta.keyCheck);

// The key the share is read with by everyone, while it is public.
export const publicKey = (meta: SiteMeta) => meta.openKey ?? meta.accessKey ?? null;

export const sameSealed = (a: Sealed, b: Sealed) => a.dek === b.dek && a.tag === b.tag && !!a.plain === !!b.plain;

// The share's current access key as its owner gets it back, or null when the
// record no longer has it (a share from before keys were stored).
export async function ownerAccessKey(env: Env, siteId: string, meta: SiteMeta, ownerSecret: string): Promise<string | null> {
  if (meta.openKey) return meta.openKey;
  if (meta.ownerKey) return open(await aead(env, "owner", siteId, ownerSecret), siteId, meta.ownerKey);
  if (meta.legacyKey) return open(await aead(env, "legacy", siteId, ""), siteId, meta.legacyKey);
  return meta.accessKey ?? null;
}

// The record fields of an encrypted share whose current key is `key` and root `root`.
export async function keyFields(env: Env, siteId: string, ownerSecret: string, key: string, root: string, isPublic: boolean): Promise<Pick<SiteMeta, "keyCheck" | "ownerKey" | "rootKey" | "openKey">> {
  const [check, ownerKey, rootKey] = await Promise.all([
    keyCheck(env, siteId, key),
    sealForOwner(env, siteId, ownerSecret, key),
    root === key ? undefined : sealRoot(env, siteId, key, root),
  ]);
  return { keyCheck: check, ownerKey, ...(rootKey ? { rootKey } : {}), ...(isPublic ? { openKey: key } : {}) };
}

// The root key of an encrypted share, from its current key.
export async function rootOf(env: Env, siteId: string, meta: SiteMeta, key: string): Promise<string> {
  return meta.rootKey ? openRoot(env, siteId, key, meta.rootKey) : key;
}

// Without the key fields of any previous scheme.
export function withoutKeys(meta: SiteMeta): SiteMeta {
  const { accessKey: _a, keyHash: _h, keyCheck: _c, ownerKey: _o, legacyKey: _l, rootKey: _r, openKey: _p, ...rest } = meta;
  return rest;
}

// A migrated share's key moves from the pepper-only seal to the owner's, the
// first time its owner writes. Anything else is returned as is.
export async function claimLegacy(env: Env, siteId: string, meta: SiteMeta, ownerSecret: string): Promise<SiteMeta> {
  if (!meta.legacyKey) return meta;
  const key = await ownerAccessKey(env, siteId, meta, ownerSecret);
  const { legacyKey: _, ...rest } = meta;
  return { ...rest, ownerKey: await sealForOwner(env, siteId, ownerSecret, key!) };
}

// Each file gets its own SSE-C key, from the share's DEK and its path in the
// share. A key that leaves the Worker (the headers of a presigned upload, which
// end up in an agent's logs) then opens only the file it was handed for.
const dekKeys = new Map<string, Promise<CryptoKey>>();
export async function fileKey(dek: string, path: string): Promise<string> {
  let key = dekKeys.get(dek);
  if (!key) {
    if (dekKeys.size >= 1000) dekKeys.clear();
    key = crypto.subtle.importKey("raw", hexBytes(dek), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    dekKeys.set(dek, key);
  }
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", await key, encoder.encode(`agenthost/v1/file\0${path}`))));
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

const hex = (bytes: Uint8Array) => [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
