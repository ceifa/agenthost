// Founder-only admin, served on admin.{APEX_HOST} behind Cloudflare Access.
// verifyAdmin() validates the signed Access JWT on every route as
// defense-in-depth, so the routes are safe even if a request somehow reaches the
// Worker without passing through Access.

import { Hono } from "hono";
import type { Env } from "./env";
import { isLocalDev, verifyAdmin, type AppContext } from "./auth";
import {
  listAll,
  listUsersPage,
  listSitesPage,
  deleteKeys,
  getUser,
  updateMeta,
  updateUser,
  paginate,
  siteFileKey,
  userSitesPrefix,
  userKey,
  mapBounded,
  owners,
  type SiteMeta,
} from "./storage";
import { isValidUsername } from "./ids";
import { SUSPEND_MAX_OPS } from "./config";

const api = new Hono<{ Bindings: Env }>();

// The admin shares a registrable domain with every hosted share, so a share's
// page is same-site to it: the browser attaches the Access cookie to whatever
// that page sends here, whatever the cookie's SameSite says, and Access forwards
// a "simple" cross-origin request (a form, or a text/plain fetch) without a
// preflight. The signed JWT therefore proves who the operator is, not that the
// operator meant the request. A write must also come from the admin's own page:
// its Origin, and a JSON content type that no form can send and that makes any
// other origin's fetch preflight, which Access refuses.
export function isOwnWrite(req: Request, env: Env): boolean {
  if (isLocalDev(req, env)) return true; // the dev SPA runs on another port
  const json = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() === "application/json";
  return json && req.headers.get("origin") === `https://admin.${env.APEX_HOST.toLowerCase()}`;
}

api.use("*", async (c, next) => {
  if (!(await verifyAdmin(c.req.raw, c.env))) return c.json({ error: "forbidden" }, 403);
  const read = c.req.method === "GET" || c.req.method === "HEAD";
  if (!read && !isOwnWrite(c.req.raw, c.env)) return c.json({ error: "cross-origin request refused" }, 403);
  await next();
});

api.get("/users", async (c) => {
  const page = await listUsersPage(c.env.SITES, c.req.query("cursor"));
  const usernames = page.items.map((i) => i.username);
  const shareOwners = await owners(c.env.SITES, usernames);
  const users = page.items.map(({ username, user }) => ({
    username,
    plan: user.plan,
    email: user.email,
    createdAt: user.createdAt,
    suspended: user.suspended ?? false,
    hasShares: shareOwners.has(username),
  }));
  return c.json({ users, cursor: page.cursor ?? null });
});

api.get("/sites", async (c) => {
  const username = c.req.query("username");
  if (!username) return c.json({ error: "username required" }, 400);
  const [user, page] = await Promise.all([
    getUser(c.env.SITES, username),
    listSitesPage(c.env.SITES, username, c.req.query("cursor")),
  ]);
  if (!user) return c.json({ error: "user not found" }, 404);
  const sites = page.items.map(({ siteId, meta: m }) => ({
    siteId,
    bytes: m.bytes,
    fileCount: m.fileCount,
    createdAt: m.createdAt,
    lastDeployAt: m.lastDeployAt,
    public: m.public,
    tombstone: m.tombstone ?? false,
  }));
  return c.json({ username, sites, cursor: page.cursor ?? null });
});

// The JSON body, if it's an object whose `fields` are all non-empty strings.
async function readFields<K extends string>(c: AppContext, ...fields: K[]): Promise<(Record<K, string> & Record<string, unknown>) | null> {
  const body = await c.req.json<Record<string, unknown> | null>().catch(() => null);
  if (!body || typeof body !== "object" || fields.some(f => typeof body[f] !== "string" || body[f] === "")) return null;
  return body as Record<K, string> & Record<string, unknown>;
}

api.post("/plan", async (c) => {
  const body = await readFields(c, "username", "plan");
  if (!body) return c.json({ error: "username and plan required" }, 400);
  const { username, plan } = body;
  if (plan !== "free" && plan !== "paid") return c.json({ error: "bad plan" }, 400);
  const user = await updateUser(c.env.SITES, username, current => current && { ...current, plan });
  if (!user) return c.json({ error: "unknown username" }, 404);
  return c.json({ ok: true, username, plan });
});

api.post("/rename", async (c) => {
  const body = await readFields(c, "from", "to");
  if (!body) return c.json({ error: "from and to required" }, 400);
  const { from, to } = body;
  if (!isValidUsername(to)) return c.json({ error: "invalid target username" }, 400);
  const user = await getUser(c.env.SITES, from);
  if (!user) return c.json({ error: "unknown username" }, 404);
  if (!await updateUser(c.env.SITES, to, current => current ? null : user)) return c.json({ error: "username taken" }, 409);
  // The old name stops publishing before the copy lists it, so nothing lands
  // under it after its files have moved.
  await updateUser(c.env.SITES, from, current => current && { ...current, suspended: true });

  const objs = await listAll(c.env.SITES, userSitesPrefix(from));
  const flat = [...await listAll(c.env.SITES, `_sites/${from}/`), ...await listAll(c.env.SITES, `_visits/${from}/`)];
  // Copy in bounded batches — sequential round trips would crawl on big accounts.
  await mapBounded([...objs, ...flat], async (o) => {
    const body = await c.env.SITES.get(o.key);
    if (!body) return;
    const [root] = o.key.split("/", 1);
    const newKey = `${root}/${to}/${o.key.slice(`${root}/${from}/`.length)}`;
    await c.env.SITES.put(newKey, body.body, { httpMetadata: body.httpMetadata, customMetadata: body.customMetadata });
  });
  await deleteKeys(c.env.SITES, [...objs, ...flat].map((o) => o.key));
  await c.env.SITES.delete(userKey(from));
  return c.json({ ok: true, from, to });
});

// A takedown also drops the share's pending uploads and whatever landed at
// their paths, so it always shrinks the record and a full one cannot refuse it.
async function setTombstone(b: R2Bucket, username: string, siteId: string, tombstone: boolean): Promise<SiteMeta | null> {
  let dropped: string[] = [];
  const meta = await updateMeta(b, username, siteId, current => {
    if (!current) return null;
    if (!tombstone) return { ...current, tombstone };
    const { pending, ...rest } = current;
    dropped = Object.keys(pending ?? {});
    return { ...rest, tombstone };
  });
  if (meta && dropped.length) await deleteKeys(b, dropped.map(path => siteFileKey(username, siteId, path)));
  return meta;
}

api.post("/takedown", async (c) => {
  const body = await readFields(c, "username", "siteId");
  if (!body) return c.json({ error: "username and siteId required" }, 400);
  const { username, siteId, tombstone = true } = body;
  if (typeof tombstone !== "boolean") return c.json({ error: "tombstone must be a boolean" }, 400);
  const meta = await setTombstone(c.env.SITES, username, siteId, tombstone);
  if (!meta) return c.json({ error: "site not found" }, 404);
  return c.json({ ok: true, username, siteId, tombstone });
});

// R2 operations one share's takedown may spend: a read, a write, the edge copy
// and the delete of its pending uploads.
const TAKEDOWN_OPS = 4;

// Suspending an account refuses its owner token everywhere and takes down every
// share it has. A takedown alone stops one address; the same token would publish
// the next. Lifting a suspension gives the token back and leaves the shares down:
// each is restored on its own, so one mistaken click doesn't republish them all.
// One call takes down as many shares as SUSPEND_MAX_OPS allows and answers
// `done: false` when some are left; the next call skips those already down.
api.post("/suspend", async (c) => {
  const body = await readFields(c, "username");
  if (!body) return c.json({ error: "username required" }, 400);
  const { username, suspended = true } = body;
  if (typeof suspended !== "boolean") return c.json({ error: "suspended must be a boolean" }, 400);
  // The token first, so nothing new is published while the shares go down.
  const user = await updateUser(c.env.SITES, username, current => {
    if (!current) return null;
    const { suspended: _, ...rest } = current;
    return suspended ? { ...rest, suspended: true } : rest;
  });
  if (!user) return c.json({ error: "unknown username" }, 404);
  let ops = 2;
  let takenDown = 0;
  let done = true;
  const failed: string[] = [];
  if (suspended) {
    const shares = paginate(cursor => {
      ops++;
      return listSitesPage(c.env.SITES, username, cursor);
    });
    for await (const { siteId, meta } of shares) {
      if (meta.tombstone) continue;
      if (ops + TAKEDOWN_OPS > SUSPEND_MAX_OPS) {
        done = false;
        break;
      }
      ops += TAKEDOWN_OPS;
      try {
        if (await setTombstone(c.env.SITES, username, siteId, true)) takenDown++;
      } catch (error) {
        console.error(error);
        failed.push(siteId);
      }
    }
  }
  return c.json({ ok: true, username, suspended, takenDown, failed, done });
});

const app = new Hono<{ Bindings: Env }>();
app.route("/admin/api", api);

// Everything else is the admin SPA, served from Static Assets under /admin/.
app.all("*", async (c) => {
  if (!(await verifyAdmin(c.req.raw, c.env))) return c.text("forbidden", 403);
  if (c.req.path.startsWith("/admin/api")) return c.notFound(); // unmatched API route, not an asset
  const headers = new Headers();
  for (const name of ["if-none-match", "if-modified-since"]) {
    const value = c.req.raw.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const fetchAsset = (pathname: string) => {
    const u = new URL(c.req.url);
    u.pathname = pathname;
    return c.env.ASSETS.fetch(new Request(u.toString(), { method: "GET", headers }));
  };
  const res = await fetchAsset(c.req.path === "/" ? "/admin/index.html" : `/admin${c.req.path}`);
  if (res.status === 404) return fetchAsset("/admin/index.html"); // SPA fallback
  if (res.status === 200 && c.req.path.startsWith("/assets/")) {
    const cached = new Response(res.body, res);
    cached.headers.set("cache-control", "private, max-age=31536000, immutable");
    return cached;
  }
  return res;
});

// A share must not be able to frame the console and have the operator click
// through it, nor pull an API answer in as a subresource.
const ADMIN_HEADERS = {
  "content-security-policy": "frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export const handleAdmin = async (req: Request, env: Env): Promise<Response> => {
  const res = await app.fetch(req, env);
  const out = new Response(res.body, res); // asset responses carry immutable headers
  for (const [name, value] of Object.entries(ADMIN_HEADERS)) out.headers.set(name, value);
  return out;
};
