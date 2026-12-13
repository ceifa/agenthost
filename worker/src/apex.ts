// Apex / control-plane app on agenthost.page: the /shares API, /account,
// /llms.txt and /skill/. Anything else falls through to Static Assets (the
// landing page).

import { Hono } from "hono";
import type { Env } from "./env";
import { handlePublish, routeFilePath, safePath } from "./publish";
import { ownedShare, readJson, requireOwner, type AppContext } from "./auth";
import { countShare, deleteSite, listSitesPage, siteFileKey, updateMeta, updateUser, RecordBusyError, type SiteMeta } from "./storage";
import { generateAccessKey, isValidUsername, shareUrl, siteHost } from "./ids";
import { claimLegacy, isEncrypted, keyFields, ownerAccessKey, rootOf, withoutKeys } from "./crypto";
import { renameAccount } from "./rename";
import { llmsTxt } from "./llms";
import { skillFile } from "./skill";
import { completeUpload, createUpload } from "./uploads";

// The owner's token opens the share's key, which is what puts it in the link.
async function describe(c: AppContext, username: string, secret: string, id: string, meta: SiteMeta) {
  const key = meta.public ? null : await ownerAccessKey(c.env, id, meta, secret).catch(() => null);
  return {
    id,
    url: shareUrl(siteHost(username, id, c.env.APEX_HOST), key),
    public: meta.public,
    bytes: meta.bytes,
    fileCount: meta.fileCount,
    createdAt: meta.createdAt,
    lastDeployAt: meta.lastDeployAt,
  };
}

const app = new Hono<{ Bindings: Env }>();

// A file is always named by the URL path, never by a query or body field.
// Body through the Worker: a tar or document replacing the tree (or merged into
// it), or one file at its path.
// The app also runs without one (the tests drive it directly): then a publish
// warms nothing.
function backgroundCtx(c: AppContext): ExecutionContext | undefined {
  try {
    return c.executionCtx as ExecutionContext;
  } catch {
    return undefined;
  }
}

app.put("/shares/:id", (c) => handlePublish(c.req.raw, c.env, c.req.param("id"), undefined, backgroundCtx(c)));
app.put("/shares/:id/files/*", (c) => handlePublish(c.req.raw, c.env, c.req.param("id"), routeFilePath(c.req.url, 3) ?? "", backgroundCtx(c)));

// Straight to R2: one file per upload, always merged into the tree.
app.post("/shares/:id/uploads/prepare/*", createUpload);
app.post("/shares/:id/uploads/complete/*", completeUpload);

app.get("/shares", async (c) => {
  const owner = await requireOwner(c);
  if (owner instanceof Response) return owner;
  const page = await listSitesPage(c.env.SITES, owner.username, c.req.query("cursor"));
  return c.json({
    shares: await Promise.all(page.items.map(({ siteId, meta }) => describe(c, owner.username, owner.secret, siteId, meta))),
    cursor: page.cursor ?? null,
  });
});

app.get("/shares/:id", async (c) => {
  const share = await ownedShare(c);
  if (share instanceof Response) return share;
  return c.json(await describe(c, share.owner.username, share.owner.secret, share.id, share.meta));
});

app.patch("/shares/:id", async (c) => {
  const share = await ownedShare(c);
  if (share instanceof Response) return share;
  const value = (await readJson(c))?.public;
  if (typeof value !== "boolean") return c.json({ error: "JSON body {\"public\": true|false} required" }, 400);
  const { owner, id } = share;
  const meta = await updateMeta(c.env.SITES, owner.username, id, async current => {
    if (!current) return null;
    // Everyone reads a public share, so its key sits in the record while it is.
    const { openKey: _, ...rest } = await claimLegacy(c.env, id, current, owner.secret);
    if (!isEncrypted(rest) || !value) return { ...rest, public: value };
    return { ...rest, public: true, openKey: (await ownerAccessKey(c.env, id, rest, owner.secret))! };
  });
  if (!meta) return c.json({ error: "share not found" }, 404);
  return c.json(await describe(c, owner.username, owner.secret, id, meta));
});

// Rotating the key invalidates existing share links and makes the share private.
app.post("/shares/:id/key", async (c) => {
  const share = await ownedShare(c);
  if (share instanceof Response) return share;
  const { owner, id } = share;
  const accessKey = generateAccessKey();
  const meta = await updateMeta(c.env.SITES, owner.username, id, async current => {
    if (!current) return null;
    // A share from before encryption still keeps its key as is, until migrated.
    if (!isEncrypted(current)) return { ...withoutKeys(current), accessKey, public: false };
    // The files stay encrypted under the root key, now sealed under the new
    // key: old links stop opening it, and nothing is rewritten.
    const root = await rootOf(c.env, id, current, (await ownerAccessKey(c.env, id, current, owner.secret))!);
    return { ...withoutKeys(current), ...await keyFields(c.env, id, owner.secret, accessKey, root, false), public: false };
  });
  if (!meta) return c.json({ error: "share not found" }, 404);
  return c.json(await describe(c, owner.username, owner.secret, id, meta));
});

app.delete("/shares/:id", async (c) => {
  const share = await ownedShare(c);
  if (share instanceof Response) return share;
  // Deleting the record would delete the takedown with it, and the next PUT to
  // the same id would bring the address back.
  if (share.meta.tombstone) return c.json({ error: "this share was taken down and cannot be deleted" }, 403);
  await deleteSite(c.env.SITES, share.owner.username, share.id);
  return c.json({ ok: true });
});

app.delete("/shares/:id/files/*", async (c) => {
  const share = await ownedShare(c);
  if (share instanceof Response) return share;
  const { owner, id, meta } = share;
  const raw = routeFilePath(c.req.url, 3);
  const path = raw === null ? null : safePath(raw);
  const object = path && !meta.pending?.[path] ? await c.env.SITES.head(siteFileKey(owner.username, id, path)) : null;
  if (!object) return c.json({ error: "file not found" }, 404);
  await c.env.SITES.delete(object.key);
  // Recounted from a listing taken for each attempt: two deletes of one file
  // must not both subtract it, and a write committed meanwhile must count.
  const next = await updateMeta(c.env.SITES, owner.username, id, async current => current && {
    ...current,
    generation: current.generation + 1,
    lastDeployAt: Date.now(),
    ...(await countShare(c.env.SITES, owner.username, id, current)),
  });
  if (!next) return c.json({ error: "share not found" }, 404);
  return c.json(await describe(c, owner.username, owner.secret, id, next));
});

// Attach an unverified recovery/abuse email to the account, or rename it (paid plans).
app.patch("/account", async (c) => {
  // The body before the account: a body sent slowly must not hold on to a
  // record the admin changes meanwhile.
  const body = await readJson(c);
  const owner = await requireOwner(c);
  if (owner instanceof Response) return owner;
  const { email, username } = body ?? {};
  if (username !== undefined) {
    if (email !== undefined) return c.json({ error: "rename and email are separate calls" }, 400);
    if (typeof username !== "string" || !isValidUsername(username)) return c.json({ error: "username must be 2–30 lowercase letters and digits" }, 400);
    if (owner.user.plan !== "paid") return c.json({ error: "renaming an account needs a paid plan" }, 403);
    if (username === owner.username) return c.json({ username, ownerToken: `${username}.${owner.secret}` });
    if (await renameAccount(c.env, owner.username, username, owner.secret) === "taken") return c.json({ error: "username taken" }, 409);
    return c.json({ username, ownerToken: `${username}.${owner.secret}` });
  }
  if (typeof email !== "string" || email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return c.json({ error: "valid email required" }, 400);
  }
  let refusal = null as string | null;
  await updateUser(c.env.SITES, owner.username, current => {
    refusal = !current || current.tokenHash !== owner.user.tokenHash ? "invalid owner token" : current.suspended ? "account suspended" : null;
    return refusal || current!.email === email ? null : { ...current!, email };
  });
  if (refusal) return c.json({ error: refusal }, 403);
  return c.json({ username: owner.username, email });
});

app.get("/llms.txt", (c) =>
  c.body(llmsTxt(c.env.APEX_HOST, c.env.ABUSE_EMAIL), 200, { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" }),
);

app.get("/skill/*", (c) => {
  const body = skillFile(c.req.path.slice("/skill/".length), c.env.APEX_HOST);
  if (body === null) return c.notFound();
  return c.body(body, 200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "public, max-age=3600" });
});

// A share record that kept changing under a write: nothing was lost, the caller retries.
app.onError((error, c) => {
  if (error instanceof RecordBusyError) return c.json({ error: error.message }, 503);
  console.error(error);
  return c.json({ error: "internal error" }, 500);
});

// Unmatched paths → Static Assets (the landing page). Registered as the Hono
// notFound handler so route handlers can return real 404s without being
// swallowed by the fallthrough.
app.notFound((c) => c.env.ASSETS.fetch(c.req.raw));

export const apexApp = app;
