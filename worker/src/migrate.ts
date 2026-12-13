// Encrypting shares written before encryption at rest. A share's files are
// rewritten under SSE-C first and its record flipped last, so a reader in
// between finds every file one way or the other (storage.ts getFile). Every
// step is idempotent: a run cut short is finished by the next one.
//
// Two ways in. The admin walks every share whose record still holds its key in
// clear. A share from before keys were stored (keyHash only) can't be done
// there, since nobody has its key: it is encrypted the first time a reader
// opens it with that key (serve.ts).

import type { Env } from "./env";
import { dekFor, isEncrypted, keyCheck, keyMatches, sealLegacy, sseHeaders, withoutKeys, type Sealed } from "./crypto";
import { fileSsec, getMeta, listAll, mapBounded, sitePrefix, updateMeta, type SiteMeta } from "./storage";
import { copyObject, s3Configured } from "./r2-signed";

// R2 operations a run may still spend; shared by every share it touches.
export interface Budget { left: number }

export type Outcome = "encrypted" | "partial" | "skipped";

// Encrypts one share under `key`, its current access key. "partial": the budget
// ran out with files left, and the next run carries on.
export async function encryptShare(env: Env, username: string, siteId: string, key: string, budget: Budget = { left: Infinity }): Promise<Outcome> {
  budget.left--;
  const meta = await getMeta(env.SITES, username, siteId);
  // A pending upload lands in clear after this run listed the files.
  if (!meta || isEncrypted(meta) || meta.pending || !(await keyMatches(env, siteId, meta, key))) return "skipped";
  const sealed: Sealed = { dek: await dekFor(env, siteId, key), tag: "" };
  if (!(await encryptFiles(env, username, siteId, sealed, budget))) return "partial";

  budget.left -= 2;
  const [check, legacyKey] = await Promise.all([keyCheck(env, siteId, key), sealLegacy(env, siteId, key)]);
  const flipped = await updateMeta(env.SITES, username, siteId, async (current): Promise<SiteMeta | null> => {
    if (!current || isEncrypted(current) || current.pending || !(await keyMatches(env, siteId, current, key))) return null;
    return { ...withoutKeys(current), keyCheck: check, legacyKey, ...(current.public ? { openKey: key } : {}) };
  });
  if (!flipped) return "skipped";
  // A publish that started before the flip wrote its files in clear; one pass
  // more catches those that landed by now.
  await encryptFiles(env, username, siteId, sealed, budget);
  return "encrypted";
}

// Rewrites under SSE-C every file of the share still stored in clear. False
// when the budget ran out first.
async function encryptFiles(env: Env, username: string, siteId: string, sealed: Sealed, budget: Budget): Promise<boolean> {
  budget.left--;
  const clear = (await listAll(env.SITES, sitePrefix(username, siteId))).filter(o => !o.ssecKeyMd5);
  const now = clear.slice(0, Math.max(0, budget.left));
  budget.left -= now.length;
  await mapBounded(now, async o => {
    const ssecKey = (await fileSsec(sealed, o.key))!;
    // In place: only the encryption changes.
    if (s3Configured(env)) return copyObject(env, o.key, o.key, sseHeaders(ssecKey));
    // Without S3 credentials the bytes pass through the Worker.
    const body = await env.SITES.get(o.key);
    if (!body) return;
    await env.SITES.put(o.key, body.body, { httpMetadata: body.httpMetadata, customMetadata: body.customMetadata, ssecKey });
  }, 6);
  return now.length === clear.length;
}

export interface MigrationPage {
  encrypted: number;
  // Shares from before keys were stored: they wait for a reader with the key.
  awaitingReader: number;
  // Shares with an upload in flight, or changed under the run: the next call retries them.
  busy: number;
  failed: string[];
  // Resume after this record key; null once every share has been looked at.
  after: string | null;
}

// One bounded pass of the admin migration, in record key order from `after`.
export async function encryptLegacyShares(env: Env, after: string | null, budget: Budget): Promise<MigrationPage> {
  const page: MigrationPage = { encrypted: 0, awaitingReader: 0, busy: 0, failed: [], after };
  for (;;) {
    budget.left--;
    const list = await env.SITES.list({ prefix: "_sites/", limit: 1000, include: ["customMetadata"], ...(page.after ? { startAfter: page.after } : {}) });
    for (const obj of list.objects) {
      if (budget.left <= 0) return page;
      const [, username, siteId] = obj.key.split("/");
      const json = obj.customMetadata?.json;
      const meta = json ? JSON.parse(json) as SiteMeta : null;
      if (username && siteId && meta && !isEncrypted(meta)) {
        if (!meta.accessKey) page.awaitingReader++;
        else if (meta.pending) page.busy++;
        else {
          try {
            const outcome = await encryptShare(env, username, siteId, meta.accessKey, budget);
            if (outcome === "partial") return page;
            if (outcome === "encrypted") page.encrypted++;
            else page.busy++;
          } catch (error) {
            console.error(error);
            page.failed.push(`${username}/${siteId}`);
          }
        }
      }
      page.after = obj.key;
    }
    if (!list.truncated) {
      page.after = null;
      return page;
    }
  }
}
