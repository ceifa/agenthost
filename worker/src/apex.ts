// Apex / control-plane app on agenthost.page: the /shares API, /account,
// /llms.txt and /skill/. Anything else falls through to Static Assets (the
// landing page).

import { Hono } from "hono";
import type { Env } from "./env";
import { UPLOAD_URL_TTL_SECONDS } from "./config";
import { handlePublish, routeFilePath, safePath } from "./publish";
import { ownedShare, readJson, requireOwner, type AppContext } from "./auth";
import { deleteSite, listSitesPage, siteFileKey, updateMeta, updateUser, RecordBusyError, type SiteMeta } from "./storage";
import { generateAccessKey, metaUrl, siteHost } from "./ids";
import { llmsTxt } from "./llms";
import { skillFile } from "./skill";
import { completeUpload, createUpload } from "./uploads";

function describe(c: AppContext, username: string, id: string, meta: SiteMeta) {
  return {
    id,
    url: metaUrl(siteHost(username, id, c.env.APEX_HOST), meta),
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
    shares: page.items.map(({ siteId, meta }) => describe(c, owner.username, siteId, meta)),
    cursor: page.cursor ?? null,
  });
});

app.get("/shares/:id", async (c) => {
  const share = await ownedShare(c);
  if (share instanceof Response) return share;
  return c.json(describe(c, share.owner.username, share.id, share.meta));
});

app.patch("/shares/:id", async (c) => {
  const share = await ownedShare(c);
  if (share instanceof Response) return share;
  const value = (await readJson(c))?.public;
  if (typeof value !== "boolean") return c.json({ error: "JSON body {\"public\": true|false} required" }, 400);
  const meta = await updateMeta(c.env.SITES, share.owner.username, share.id, current => current && { ...current, public: value });
  if (!meta) return c.json({ error: "share not found" }, 404);
  return c.json(describe(c, share.owner.username, share.id, meta));
});

// Rotating the key invalidates existing share links and makes the share private.
app.post("/shares/:id/key", async (c) => {
  const share = await ownedShare(c);
  if (share instanceof Response) return share;
  const accessKey = generateAccessKey();
  const meta = await updateMeta(c.env.SITES, share.owner.username, share.id, current => {
    if (!current) return null;
    const { keyHash: _, ...rest } = current;
    return { ...rest, accessKey, public: false };
  });
  if (!meta) return c.json({ error: "share not found" }, 404);
  return c.json(describe(c, share.owner.username, share.id, meta));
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
  // An upload URL keeps working after its file is deleted, and what it put back
  // would count nowhere; it cannot outlive the file by more than its TTL.
  const live = object.uploaded.getTime() + UPLOAD_URL_TTL_SECONDS * 1000 - Date.now();
  if (live > 0) {
    const wait = Math.ceil(live / 1000);
    return c.json({ error: `this file was written in the last ${UPLOAD_URL_TTL_SECONDS / 60} minutes and an upload URL for it may still work; retry in ${wait} seconds` }, 409, { "retry-after": String(wait) });
  }
  await c.env.SITES.delete(object.key);
  const next = await updateMeta(c.env.SITES, owner.username, id, current => current && {
    ...current,
    generation: current.generation + 1,
    lastDeployAt: Date.now(),
    bytes: Math.max(0, current.bytes - object.size),
    fileCount: Math.max(0, current.fileCount - 1),
  });
  if (!next) return c.json({ error: "share not found" }, 404);
  return c.json(describe(c, owner.username, id, next));
});

// Attach an unverified recovery/abuse email to the account.
app.patch("/account", async (c) => {
  // The body before the account: a body sent slowly must not hold on to a
  // record the admin changes meanwhile.
  const email = (await readJson(c))?.email;
  const owner = await requireOwner(c);
  if (owner instanceof Response) return owner;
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
