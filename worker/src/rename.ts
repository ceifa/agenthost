// Renaming an account (paid plans), from the admin. Every object moves to the
// new name's prefix; a share's files keep their keys, which come from the path
// inside the share, not the account.

import type { Env } from "./env";
import { ownerAccessKey, sealedFor, sseHeaders, type Sealed } from "./crypto";
import { deleteKeys, fileSsec, getUser, listAll, mapBounded, updateUser, userKey, userSitesPrefix, type SiteMeta } from "./storage";
import { copyObject, s3Configured } from "./r2-signed";

// Moves `from` to `to`, whose record must not exist. A failure takes back what
// was copied and lifts the suspension, so the owner can try again.
export async function renameAccount(env: Env, from: string, to: string): Promise<"unknown" | "taken" | "renamed"> {
  const user = await getUser(env.SITES, from);
  if (!user) return "unknown";
  if (!await updateUser(env.SITES, to, current => current ? null : user)) return "taken";
  // The old name stops publishing before the copy lists it, so nothing lands
  // under it after its files have moved.
  await updateUser(env.SITES, from, current => current && { ...current, suspended: true });

  const records = await listAll(env.SITES, `_sites/${from}/`);
  const files = await listAll(env.SITES, userSitesPrefix(from));
  const visits = await listAll(env.SITES, `_visits/${from}/`);
  const moved = (key: string) => {
    const [root] = key.split("/", 1);
    return `${root}/${to}/${key.slice(`${root}/${from}/`.length)}`;
  };
  try {
    await copyAll(env, from, user.tokenHash, records, files, visits, moved);
  } catch (error) {
    // Back to where it started, so the owner's token works and the rename can be retried.
    await deleteKeys(env.SITES, [...files, ...records, ...visits].map(o => moved(o.key))).catch(() => {});
    await env.SITES.delete(userKey(to)).catch(() => {});
    await updateUser(env.SITES, from, current => current && { ...current, suspended: user.suspended }).catch(() => {});
    throw error;
  }
  await deleteKeys(env.SITES, [...files, ...records, ...visits].map(o => o.key));
  await env.SITES.delete(userKey(from));
  return "renamed";
}

async function copyAll(env: Env, from: string, tokenHash: string, records: R2Object[], files: R2Object[], visits: R2Object[], moved: (key: string) => string): Promise<void> {
  // Each share's files are read with its key, opened for the owner.
  const sealedBy = new Map<string, Sealed>();
  await mapBounded(records, async o => {
    const record = await env.SITES.head(o.key);
    const json = record?.customMetadata?.json;
    if (!json) return;
    const meta = JSON.parse(json) as SiteMeta;
    const siteId = o.key.slice(`_sites/${from}/`.length);
    sealedBy.set(siteId, await sealedFor(env, siteId, meta, await ownerAccessKey(env, siteId, meta, tokenHash)));
  });

  await mapBounded(files, async o => {
    const siteId = o.key.slice(userSitesPrefix(from).length).split("/", 1)[0]!;
    const sealed = sealedBy.get(siteId);
    if (!sealed) return; // no share claims it: nothing could read it, so it is left behind and deleted
    const ssecKey = await fileSsec(sealed, o.key);
    if (s3Configured(env)) {
      return copyObject(env, o.key, moved(o.key), { ...sseHeaders(ssecKey, "x-amz-copy-source-server-side-encryption-customer"), ...sseHeaders(ssecKey) });
    }
    const body = await env.SITES.get(o.key, { ssecKey });
    if (!body) return;
    await env.SITES.put(moved(o.key), body.body, { httpMetadata: body.httpMetadata, customMetadata: body.customMetadata, ssecKey });
  });
  // Records and visits keep their JSON in metadata; the body is only a stamp.
  await mapBounded([...records, ...visits], async o => {
    const body = await env.SITES.get(o.key);
    if (body) await env.SITES.put(moved(o.key), body.body, { httpMetadata: body.httpMetadata, customMetadata: body.customMetadata });
  });
}
