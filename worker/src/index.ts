// Worker entry — routes by Host:
//   admin.agenthost.page            → admin (behind Cloudflare Access; JWT-verified)
//   agenthost.page / www            → apex: landing (Static Assets) + /publish + owner API
//   {username}-{siteId}.agenthost.page → hosted site (split on the first hyphen)
// Plus a nightly scheduled() retention sweep.

import type { Env } from "./env";
import { apexApp } from "./apex";
import { handleAdmin } from "./admin";
import { handleSite } from "./serve";
import { isLocalDev } from "./auth";
import { runRetentionSweep } from "./sweep";

function resolveHost(req: Request, env: Env, url: URL, dev: boolean): string {
  const override = dev ? url.searchParams.get("__host") : null;
  const raw = override ?? req.headers.get("host") ?? url.host;
  const host = raw.toLowerCase().split(":")[0]!;
  // In local dev, treat a bare localhost as the apex so the control plane is
  // reachable without an override; a ?__host= override still wins (handled above).
  if (dev && !override && (host === "localhost" || host === "127.0.0.1")) {
    return env.APEX_HOST.toLowerCase();
  }
  return host;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const dev = isLocalDev(req, env);
    const host = resolveHost(req, env, url, dev);
    const apex = env.APEX_HOST.toLowerCase();

    if (host === `admin.${apex}`) return handleAdmin(req, env);

    // Control-plane endpoints; unmatched paths fall through to the landing page
    // via the app's notFound handler. (resolveHost maps bare localhost → apex in
    // dev, so no separate dev-host case is needed here.)
    if (host === apex || host === `www.${apex}`) {
      // Consolidate public page URLs without redirecting API writes or local dev.
      if (!dev && (req.method === "GET" || req.method === "HEAD") &&
          (host !== apex || url.protocol !== "https:")) {
        url.protocol = "https:";
        url.host = apex;
        return Response.redirect(url.toString(), 308);
      }
      return apexApp.fetch(req, env, ctx);
    }

    if (host.endsWith(`.${apex}`)) {
      // {username}-{siteId}.{apex} → split on the first hyphen (usernames are
      // hyphen-free, so everything after it is the siteId).
      const sub = host.slice(0, host.length - apex.length - 1);
      const dash = sub.indexOf("-");
      if (dash <= 0 || dash === sub.length - 1) return new Response("not found", { status: 404 });
      const username = sub.slice(0, dash);
      const siteId = sub.slice(dash + 1);
      return handleSite(req, env, ctx, username, siteId, host);
    }

    return new Response("not found", { status: 404 });
  },

  // Awaited, and a failure rethrown: the invocation is then recorded as failed,
  // where the dashboard and a notification can see it, instead of a rejection
  // lost inside waitUntil.
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    try {
      const result = await runRetentionSweep(env, Date.now());
      console.log("retention sweep:", JSON.stringify(result));
    } catch (error) {
      console.error("retention sweep failed:", error);
      throw error;
    }
  },
} satisfies ExportedHandler<Env>;
