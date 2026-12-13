// In-memory R2 fixture: list ordering, delimiter/cursor behavior, metadata
// projection and conditional puts matter to these tests just as much as object
// bodies do. As in R2, an object's etag follows its body alone.
import { vi } from "vitest";
import type { Env } from "../src/env";
import { createHmac } from "node:crypto";
import { keyFields, keyMd5, sealedForRoot } from "../src/crypto";
import { fileSsec } from "../src/storage";
import { sha256Hex } from "../src/ids";

export const TEST_PEPPER = "11".repeat(32);

// crypto.ts keyCheck, synchronously, under TEST_PEPPER.
export const testKeyCheck = (siteId: string, key: string) =>
  createHmac("sha256", Uint8Array.from(TEST_PEPPER.match(/../g)!, h => parseInt(h, 16))).update(`agenthost/v1/check\0${siteId}\0${key}`).digest("base64url");

// crypto.ts cacheTag, synchronously, under TEST_PEPPER.
export const testCacheTag = (siteId: string, key: string) =>
  createHmac("sha256", Uint8Array.from(TEST_PEPPER.match(/../g)!, h => parseInt(h, 16))).update(`agenthost/v1/cache\0${siteId}\0${key}`).digest("base64url").slice(0, 22);

// SSE-C as R2 does it: an object written with a key reports that key's MD5 and
// is read only with it; a key offered for an object stored in clear is refused too.
interface Stored { body: string; customMetadata?: Record<string, string>; httpMetadata?: R2HTTPMetadata; uploaded?: Date; ssecKeyMd5?: string }
function checkSsec(value: Stored, ssecKey: unknown) {
  if (ssecKey === undefined && !value.ssecKeyMd5) return;
  if (typeof ssecKey !== "string" || !value.ssecKeyMd5) throw new Error("get: The encryption parameters are not applicable to this object. (10034)");
  if (keyMd5(ssecKey) !== value.ssecKeyMd5) throw new Error("get: Access Denied (10003)");
}
export function testBucket(pageSize = 1000) {
  const records = new Map<string, Stored>();
  const etagOf = (value: Stored) => `etag:${value.body}`;
  const object = (key: string, value: Stored) => ({
    key, size: new TextEncoder().encode(value.body).length, etag: etagOf(value),
    httpEtag: '"test-etag"', uploaded: value.uploaded ?? new Date(0),
    customMetadata: value.customMetadata, httpMetadata: value.httpMetadata, ssecKeyMd5: value.ssecKeyMd5,
    writeHttpMetadata: (h: Headers) => { if (value.httpMetadata?.contentType) h.set("content-type", value.httpMetadata.contentType); },
  });
  const get = vi.fn(async (key: string, opts?: R2GetOptions) => {
    const value = records.get(key);
    if (!value) return null;
    checkSsec(value, opts?.ssecKey);
    const res = new Response(value.body);
    return { ...object(key, value), body: res.body, text: () => res.text(), json: () => res.json() };
  });
  const head = vi.fn(async (key: string) => {
    const value = records.get(key);
    return value ? object(key, value) : null;
  });
  const put = vi.fn(async (key: string, body: unknown, opts?: R2PutOptions) => {
    const current = records.get(key);
    const onlyIf = opts?.onlyIf as R2Conditional | undefined;
    if (onlyIf?.etagMatches !== undefined && (!current || etagOf(current) !== onlyIf.etagMatches)) return null;
    if (onlyIf?.etagDoesNotMatch !== undefined && current && (onlyIf.etagDoesNotMatch === "*" || etagOf(current) === onlyIf.etagDoesNotMatch)) return null;
    const bytes = body instanceof ReadableStream ? await new Response(body as ReadableStream<Uint8Array>).text()
      : typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array);
    records.set(key, { body: bytes, customMetadata: opts?.customMetadata, httpMetadata: opts?.httpMetadata as R2HTTPMetadata, ssecKeyMd5: typeof opts?.ssecKey === "string" ? keyMd5(opts.ssecKey) : undefined });
    return object(key, records.get(key)!);
  });
  const list = vi.fn(async (opts: R2ListOptions & { include?: string[] } = {}) => {
    const prefix = opts.prefix ?? "";
    const keys = [...records.keys()].filter(k => k.startsWith(prefix)).sort();
    const entries = [...new Set(keys.map(k => {
      const end = opts.delimiter ? k.indexOf(opts.delimiter, prefix.length) : -1;
      return end < 0 ? k : k.slice(0, end + opts.delimiter!.length);
    }))];
    const after = opts.cursor ?? opts.startAfter;
    const remaining = entries.filter(k => !after || k > after);
    const selected = remaining.slice(0, Math.min(pageSize, opts.limit ?? 1000));
    const objects = selected.filter(k => records.has(k)).map(k => {
      const obj = object(k, records.get(k)!);
      if (!opts.include?.includes("customMetadata")) delete obj.customMetadata;
      return obj;
    });
    const truncated = remaining.length > selected.length;
    return { objects, delimitedPrefixes: selected.filter(k => !records.has(k)), truncated, cursor: truncated ? selected.at(-1) : undefined };
  });
  const del = vi.fn(async (key: string | string[]) => { for (const k of typeof key === "string" ? [key] : key) records.delete(k); });
  const bucket = { get, head, put, list, delete: del } as unknown as R2Bucket;
  const json = (key: string, value: unknown) => records.set(key, { body: "", customMetadata: { json: JSON.stringify(value) } });
  const env = { SITES: bucket, DEV_MODE: "1", APEX_HOST: "example.com", ENCRYPTION_PEPPER: TEST_PEPPER, PUBLISH_LIMITER: { limit: async () => ({ success: true }) }, SIGNUP_LIMITER: { limit: async () => ({ success: true }) }, SIGNUP_IP_LIMITER: { limit: async () => ({ success: true }) }, OWNER_LIMITER: { limit: async () => ({ success: true }) } } as unknown as Env;
  // A share record (`_sites/{u}/{s}`) whose key is `key`, sealed for the owner
  // token `{u}.owner` unless told another token hash, and a file of it
  // (`sites/{u}/{s}/{path}`) stored under that key.
  const share = async (record: string, value: Record<string, unknown>, key = "key", tokenHash?: string) => {
    const siteId = record.split("/")[2]!;
    json(record, { ...value, ...await keyFields(env, siteId, tokenHash ?? await sha256Hex("owner"), key, key), ...(value.public === true ? { openKey: key } : {}) });
  };
  const file = async (path: string, body: string, key = "key", httpMetadata?: R2HTTPMetadata) => {
    const ssecKey = await fileSsec(await sealedForRoot(env, path.split("/")[2]!, key), path);
    records.set(path, { body, httpMetadata, ssecKeyMd5: keyMd5(ssecKey) });
  };
  return { bucket, records, get, head, put, list, del, json, share, file, env };
}
