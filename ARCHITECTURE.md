# agenthost — Architecture

> Hosting **built for AI agents**. An agent publishes a page, docs or any files as a
> **share** and gets back a private share URL. Zero signup, zero key
> to start. Inspired by [postplan](https://www.npmjs.com/package/postplan) (friction-zero
> publish) and [lakebed.dev](https://lakebed.dev) (optional claim-to-upgrade), built
> entirely on **Cloudflare**.

This document is the design the implementation follows — the **why** behind the code in
`worker/`. For running your own instance, see [DEPLOYING.md](./DEPLOYING.md).

---

## 1. Design principles (in priority order)

1. **Simplest thing that works.** One Worker + one R2 bucket. No Durable Objects, no KV,
   no D1, no Postgres in the MVP.
2. **Great agent DX.** One-shot publish, no install required (raw `curl` works), public
   URL back immediately.
3. **Cloudflare-native.** Lean on R2's strong read-after-write consistency instead of
   adding coordination primitives.
4. **Cheap at low scale.** R2 has no egress fees — that is the entire serving economics.
5. **Sane upgrade path.** Anonymous publish → optional paid features (custom username)
   enabled by the founder via an admin.

The headline decision: **one Worker + one R2 bucket, and nothing else.** Everything that
would normally need a coordination primitive is either solved by R2's strong
read-after-write consistency or avoided by design (auto-generated usernames remove the
uniqueness-race that would otherwise need a Durable Object).

---

## 2. Cloudflare primitives

**We use:**

- **Workers** — the only compute. One script: routes by `Host`. Apex → landing / shares API.
  `*.agenthost.page` → serve a share. `admin.agenthost.page` → admin (behind Access). One deploy.
- **R2** — the only byte store. One bucket holds every file of every version of every
  site, plus tiny metadata objects. **Read-after-write is strongly consistent per object**
  — this is what lets us drop Durable Objects/KV.
- **Workers Static Assets** — serves the landing page and the admin UI from the same
  Worker on the apex host (`run_worker_first` so the Worker routes by Host first).
- **Cache API + CDN** — edge-caches served bytes keyed by the generation-pinned cache key
  (`cache://…/g{gen}/{path}`), so committing a new generation on publish instantly orphans old entries —
  no purge API, no mixed assets.
- **Cloudflare Access** — founder-only auth in front of the admin (`admin.agenthost.page`).
  The Worker verifies the Access JWT and the request's origin (§6.6).
- **Rate limiting** — Workers rate-limit bindings: per IP on publishes, uploads and
  signups, per account on the owner API. No DO.
- **Wildcard DNS + Worker route** — proxied `*` A-record (`192.0.2.1` dummy) + route
  `*.agenthost.page/*`. Free Universal SSL covers the **single-level** wildcard
  `*.agenthost.page` on all plans (verified — no Enterprise/ACM needed).

**We deliberately do NOT use (yet):**

- **Durable Objects** — dropped. R2 read-after-write covers the publish→verify loop;
  auto-generated usernames remove the uniqueness race. Re-add only if a future feature
  needs serialized cross-request coordination.
- **KV** — eventually consistent; would reintroduce the read-your-write gap on the
  publish→verify loop agents run constantly.
- **D1** — no listing/search/billing dashboard needed in the MVP. Admin uses `R2.list`.
  D1 can be added later, additively, purely for the admin if listing outgrows `R2.list`.
- **Workers for Platforms, Queues, Sandbox** — static hosting only.

> ⚠️ **TLS constraint that shaped the URL scheme:** free Universal SSL covers only a
> *single* wildcard level (`*.agenthost.page`). A scheme like
> `{site}.{user}.agenthost.page` is multi-level and would require a paid/advanced
> certificate. This is why site and user are packed into **one** label
> (`{username}-{siteId}.agenthost.page`) — it stays a single wildcard level while still
> giving every site its own origin.

---

## 3. URL scheme

```
https://{username}-{siteId}.agenthost.page/...
```

- **`{username}`** — the account. **Auto-generated**, simple and memorable
  (e.g. `cleverotter4f2`) and **hyphen-free** — the hyphen is the `{username}-{siteId}`
  separator, so the host splits back on its *first* hyphen. The hex suffix gives enough
  entropy that collisions are negligible → no uniqueness-enforcement primitive needed. On
  the paid tier the founder can rename it to a custom username (e.g. `acme`).
- **`{siteId}`** — chosen by the agent at publish time (e.g. `myblog`); may contain hyphens,
  never a dot: a dot would make the host two labels deep, which the wildcard certificate
  doesn't cover, so `report.md` is stored and served as `report-md`.
  One user hosts many sites, each on its own `{username}-{siteId}` subdomain. Combined length
  is capped (username ≤ 30, siteId ≤ 32) so the label fits the 63-octet DNS limit.

### Asset paths — the win of the subdomain scheme

Because each site is the **root of its own subdomain**, both root-absolute and relative
asset references resolve correctly with no rewriting:

- `<link href="/css/app.css">` → `{username}-{siteId}.agenthost.page/css/app.css` ✅
- `<link href="./css/app.css">` → resolves relative to the page ✅

The Worker injects **no `<base>` tag** anywhere (sites serve like normal static hosting).
The markdown shell used to carry `<base href="/">` so that its site-root-relative sidebar
links would work from a nested page — which also re-based every relative link *inside* a
nested document to the site root. The sidebar now emits root-absolute, percent-encoded
hrefs (`/guide/intro.md`), so `[api](./api.md)` in `guide/intro.md` resolves where the
author meant.

---

## 4. Data model (R2 only)

```
sites/{username}/{siteId}/{path}        # a share's files, OVERWRITTEN IN PLACE (no history)
_sites/{username}/{siteId}             # { generation, createdAt, lastDeployAt, bytes, fileCount, keyCheck, ownerKey, rootKey?, openKey?, public, tombstone?, pending? } (§6.8)
_visits/{username}/{siteId}            # empty; its upload time is the last visit (§9)
_users/{username}                       # JSON, see below
```

**A share is one tree of files.** A page, a docs folder, a single video and a dataset are
the same thing; what `/` shows is decided at serve time (§6). There used to be a separate
"asset" kind (own records, own URLs on the apex, own key gate, no redeploy, no rotation).
The only real difference was how the bytes arrive, so that is all that stayed different
(§5). The storage prefixes kept the name `sites/` because renaming them is a bucket-wide
copy that buys nothing.

The share record is the per-share bookkeeping the **retention sweep** and **per-user quota**
read (§9). User usage is *derived* by summing each share's `bytes` plus its `pending` upload
reservations — there is no mutable
usage counter (we have no Durable Object for atomic increments, so summing the source of
truth avoids a race). The price: publishes and upload reservations of one account, to
different shares or to the same one, each check against a snapshot of the others, so N of
them at once can store
up to N times what is left of the quota, and nothing takes it back. Accepted: the per-caller
rate limits bound N, R2 storage is cheap, and an account-wide counter would put a
contended conditional write on every publish.

**Overwrite-in-place, with a deploy generation for cache invalidation.** Files are written
to a stable key and overwritten on redeploy (only the current copy is stored — no version
history). A per-site `generation` integer bumps on every publish and is embedded in the **Cache
API key** (never in the public URL), so a new deploy instantly orphans all old cached
entries — globally, with no purge API. See §6.

> **Trade-off (accepted):** no instant rollback (no history kept — to revert you
> re-publish), and a short non-atomic window during overwrite (a cache miss mid-deploy may
> serve partly-new files). Mitigated by deploy order: overwrite all files → delete orphans
> → only then commit generation and access metadata together.

`_users/{username}` JSON:

```jsonc
{
  "tokenHash": "sha256(secret)",       // ownerToken is "{username}.{secret}"; the secret is never stored
  "email": "you@x.com",                // optional, unverified contact (PATCH /account)
  "plan": "free" | "paid",             // only the admin changes this
  "createdAt": 1718800000,
  "suspended": true                    // optional; set by the admin, the token is refused (§9)
}
```

**Compact, directly listable metadata.** Small control records (shares and users)
store their JSON once in R2 `customMetadata.json`; the body is only a version stamp (below).
`R2.list({ include: ["customMetadata"] })` returns these records without per-object GETs.
Every record must fit R2's 8 KiB metadata limit. An account's only free-form field is the
email (≤ 254 characters); a share's record grows with its pending upload paths (≤ 512
characters each), which alone could pass the limit in about a dozen, so a reservation that
would take the record's JSON past 6 KiB (`MAX_RECORD_BYTES`) is refused with 413. The rest
is headroom for writes that add to a record, a takedown or the sweep. The same PUT
maintains the object and its index; there is no second index object or paid database.

Older layouts (nested `sites/{u}/{s}/_meta` + `_gen`, JSON bodies, `legacySiteIds`) were
migrated in one pass on 2026-10-18 and are no longer read. The accepted
overwrite-in-place/concurrent-publish quota limitations still apply.

Per-file R2 `httpMetadata`:

```
contentType   = guessed from extension at publish; a direct upload stores one only when
                the caller forced it, and serving falls back to the extension otherwise
```

(Browser caching is handled at serve time with `no-cache` + `ETag`, not stored on the
object — see §6 — because the public key is overwritten in place.)

**Share records are updated atomically, with R2 alone.** A share record has several
writers: a publish, an upload reservation and its completion, a key rotation, a visibility
change, a file delete, the admin's takedown and the sweep. Each used to read the record,
change its copy and put it back, so the last writer silently undid the others. A publish
holds its copy for as long as its body streams, which made the window minutes wide: a key
rotated meanwhile worked again once the publish committed, and a takedown was lifted.

Every write now goes through `updateMeta` (`storage.ts`): read the record, apply the change,
and put it back **only if the record is still the version that was read**
(`onlyIf: { etagMatches }`, or `etagDoesNotMatch: "*"` to create). A lost race reads again
and re-applies the change, a few times, then answers 503. R2 derives an etag from the
object's body, and a record's JSON lives in its metadata, so each write also puts a fresh
random stamp in the body: without it every version would share the etag of the empty
string. Records written before this have an empty body; the first write stamps them.

Account records have the same problem and the same fix. `PATCH /account` used to write
back the record it verified the token against, so a request whose body arrived slowly
could land after the admin's suspension, plan change or rename and undo it. Every change
to an existing account now goes through `updateUser`, the same conditional loop;
`PATCH /account` reads its body before the account and refuses inside the change if the
account was suspended or its token replaced meanwhile. `putUser` only mints new accounts.

The publish commits its own `generation`, `bytes` and `fileCount` on top of whatever the
record holds at that moment, so access state (`accessKey`, `public`, `tombstone`) and
`pending` reservations always come from the latest version. What stays non-atomic is the
file tree itself: two publishes to one share at once still interleave their files (§4's
accepted trade-off), and the quota is still summed from records without a lock.

**Why no DO/KV/D1:** the only hot-path query is `key → bytes`, which R2 serves with strong
consistency, and R2's conditional put is all the coordination a per-share record needs.
Username uniqueness is moot because usernames are auto-generated with entropy.

---

## 5. Writing a share

Two ways in, because the physics differ: a request body through the Worker is cheap,
streamable and capped at ~100 MB by the zone; a 5 GB video can't take that path.
Both write files into the same tree and commit the same record.

| | Body through the Worker | Presigned upload |
|---|---|---|
| Call | `PUT /shares/{id}` or `PUT /shares/{id}/files/{path}` | `POST …/uploads/prepare/{path}` → R2 PUT → `POST …/uploads/complete/{path}` |
| Carries | a tar or one document; or one file at a path | one file at a path |
| Semantics | `replace` (default, deletes orphans) or `?mode=merge`; `/files/` always merges | always merges |

A file is always named by the URL path, never by a query (`?file=`), a body field or
`Content-Disposition`. Each of those once existed somewhere; one rule leaves an agent
nothing to guess. Bodies carry data, the query carries options (`mode`, `cursor`).

**Canonical, zero-install command an agent runs:**

```bash
tar cf - -C ./dist . | curl -s -X PUT --data-binary @- https://agenthost.page/shares/myblog
```

**Server steps (`PUT /shares/{id}`):**

0. **Detect the body** (`src/sniff.ts`). Peek the first 1 KB *without consuming it* (the
   peeked bytes are replayed ahead of the rest, so the stream stays intact) and branch on
   what's actually there: gzip (`1f 8b`) or tar (`ustar`) magic → archive; otherwise a
   single document, front matter → markdown and a doctype/markup opener → html. The
   `Content-Type` header is only a tiebreaker — clients send nothing, `octet-stream`, or
   curl's `x-www-form-urlencoded` far more often than the truth, and trusting it used to
   push a perfectly good `.md` down the untar path to die as "bad archive". A path from
   `PUT /shares/{id}/files/{path}` wins outright (a tar there is stored as a file), and on
   `/shares/{id}` non-archive *binary* is rejected up front rather than published as a
   document.
1. **Resolve account.** No `Authorization` → generate a memorable `username`; create
   `_users/{username}` and mint a secret (random 32 bytes; store only its `sha256`). The
   agent gets `ownerToken = "{username}.{secret}"`: one string both names and proves the
   account (usernames never contain a dot), so no call needs a separate `?username=`.
   The record is written **while the files upload**, not after them (it depends on nothing
   in the body); the commit in step 6 waits for it, and a publish that fails deletes it
   along with its files.
2. **Resolve the share id** from the path; it's sanitized and required.
3. **Compute the effective size budget.** Read the user's `plan`, sum the other shares'
   `bytes` and pending reservations from one `_sites/{username}/` LIST, and list this
   share's files. Budget = `min(perShareCap, userQuota − otherShares) − ownPending`. A merge
   starts its tally from the files already there and subtracts a file it overwrites, so
   the count is exact rather than conservative. This makes the quotas fail *fast* during
   the stream rather than after.
4. **Stream-untar to R2.** Pipe the body through native `node:zlib` gunzip (not
   `DecompressionStream`, which rejects bsdtar's zero-padding after the member and drops
   the archive's tail) + a streaming tar parser; stream each
   entry **straight** to `sites/{username}/{siteId}/{path}` (overwrite-in-place) through a
   `FixedLengthStream`, its bytes as slices of the input chunks, with **bounded concurrency
   (≤6 in-flight puts)**: as many connections as one invocation may have open, and what an
   archive of small files is limited by, since each put spends most of its time waiting
   for R2 to commit. A new account's record counts as one of the six. **Never buffer the whole archive, nor a whole file:** memory stays
   flat, and on the Free plan's ~10 ms CPU budget the Worker can't afford to touch the
   bytes. A bare tar skips inflation entirely, the cheapest path for large or
   already-compressed payloads. Reject: paths containing `..` or `.` segments, symlinks,
   files over the per-file cap, file count over the cap, or total over the effective budget
   from step 3. Every byte the parser walks counts too: GNU long-name and PAX headers are
   read into memory, so each is capped at 64 KiB, and an archive whose headers, padding and
   skipped entries take it past the budget plus 64 MB stops there, so a gzip of skipped
   zeros can't keep the inflater running.
5. **Delete orphans** (replace only): files in the step-3 listing this publish didn't
   write. Paths with an upload in flight are left alone.
6. **Commit `_sites/{username}/{siteId}`** `{ generation: previous + 1, createdAt (preserve),
   lastDeployAt: now, bytes, fileCount, key fields (§6.8), public, tombstone?, pending? }`.
   The first write of a share mints the access key (`public: false`), before step 4, since
   the files are encrypted under it as they stream; later writes preserve key and
   visibility so links keep working. Two publishes creating the same share at once mint
   two keys: the one that commits second answers 409 and has to publish again, because its
   files are encrypted under a key the record doesn't have. `lastDeployAt` is what the retention sweep reads.
   The write is conditional on the version of the record read in step 3 (or on there being
   none, for a new account), so the usual commit is one PUT with no read before it; if
   the record changed while the body streamed, the conditional write fails and the commit
   re-reads and re-applies, as every other writer does. The account is not read again
   at commit: a publish already streaming when its account is suspended can still create
   one share, which the admin takes down like any other. Checking would put an R2 round
   trip on every new share.
7. **Respond 200 JSON:**

   ```json
   { "url": "https://cleverotter4f2-myblog.agenthost.page/?k=<access-key>",
     "id": "myblog",
     "username": "cleverotter4f2",
     "fileCount": 12,
     "bytes": 48213,
     "ownerToken": "<only when this call created the account>" }
   ```

   One link, nothing to choose: `url` always carries the key (unless the share is public),
   on every write and on `GET /shares/{id}`.
8. **Warm the share where it was published** (`warmShare`, after the response, in
   `waitUntil`): the Worker serves itself `/` and up to `WARM.files` of the files just
   written (each at most `WARM.maxBytes`), so their routes, bodies, rendered Markdown and
   doc index land in this location's cache. An agent usually runs near the person it
   hands the link to, so their first open finds the record copy and everything else
   already at the edge. An agent publishing from a far-away cloud warms a location its
   reader will not use; the Cache API cannot write anywhere else, and that reader pays
   one cold open as before.

### 5.5 Presigned uploads

1. `POST /shares/{id}/uploads/prepare/{path}` sends only `{bytes, contentType?}`. The Worker checks the
   per-file cap and the share/account budget — a file already at `path` is replaced, so its
   size is credited back — records `pending[path] = {bytes, expiresAt}` on the share record
   (creating the share if new), and returns a 15-minute presigned PUT for the file's final
   key. `Content-Length` is signed, `Content-Type` when forced, and the three SSE-C headers
   carrying the file's key (§6.8): R2 refuses the PUT unless it sends exactly that key, so
   the caller copies them from `uploadHeaders`. That key opens this one file, so it costs
   nothing when it lands in an agent's logs.
2. The caller PUTs the payload **directly to `<account>.r2.cloudflarestorage.com`**. No bytes
   cross the Worker. The signed length keeps the URL from exceeding the reservation; the URL
   is scoped to one key.
3. `POST /shares/{id}/uploads/complete/{path}` (no body) `R2.head`s the object, checks its size (a mismatch
   deletes it), recounts the tree from one LIST, drops the reservation and bumps the
   generation.

The PUT lands on the live key, before completion. A reader who misses the cache in that
window gets the new file a little early — the same non-atomic window publish already
accepts; staging plus a server-side copy would double the writes of a 5 GB file to close
it. A presigned URL also keeps working for its 15 minutes whatever happens to the file, so
an owner who deletes a file it just uploaded can put it back where no record counts it.
Accepted: it stores bytes on the owner's own share, one URL at a time, and refusing fresh
deletes would make every agent that cleans up after a publish wait 15 minutes. An upload
never completed is deleted by the sweep, with its reservation, after a day.
Presigning needs a bucket-scoped R2 S3 key as Worker secrets. R2 caps a single PUT at 5 GB,
which is the paid per-file cap.

### 5.6 The rest of the API

`GET /shares`, `GET|PATCH|DELETE /shares/{id}`, `POST /shares/{id}/key` (rotate),
`PUT|DELETE /shares/{id}/files/{path}`, `PATCH /account`. REST over the old query-string
endpoints was chosen alongside the hard cut to shares: with every client breaking anyway,
the churn cost nothing.

---

## 6. Serve flow

Worker on `*.agenthost.page/*`, `run_worker_first` enabled:

1. Parse `Host`:
   - apex `agenthost.page` / `www` → landing page + `/shares` API + `/llms.txt` (Static
     Assets + endpoints).
   - `admin.agenthost.page` → admin surface, behind Cloudflare Access (§8).
   - `{username}-{siteId}.agenthost.page` → split on the **first** hyphen (usernames are
     hyphen-free) → `{username, siteId}`; it's a share request.
2. The path, percent-decoded, is the file path within the share (`{rest}`); `siteId` came
   from the Host. Files are stored under their decoded names, so `/a%20b.pdf` is `a b.pdf`.
3. Read the site record: **one R2 HEAD** for generation, takedown and access state,
   unless this edge location read or wrote it less than `RECORD_TTL_MS` (30 s) ago. Then
   the copy kept in the hint decides and R2 is not asked. Nothing is sent, stored in a
   cache, or answered with a conditional 304 before a record allows the request.

   **Why a copy may decide.** The bucket sits in eastern North America (R2 has no South
   American location), so for most readers the record read is the whole cost of a warm
   request: ~150 ms from Brazil against ~30 ms for anything answered at the edge. The
   price is bounded staleness in *other* locations: a key rotation, a switch to private,
   a takedown or a delete can take up to 30 s to reach a reader whose location holds a
   copy. Live reload already tolerated 15 s for a publish. The copy is bounded on the
   unsafe side only:
   - **Only a fresh record refuses.** A refusal from a copy (wrong key, private, gone)
     is checked again against R2, so a reader holding the key the share was just rotated
     to, or a share that just opened up, is let in at once. The rate limiter counts only
     that second check.
   - **Every committed record is written to the location that committed it**
     (`updateMeta`), and a delete removes it (`deleteSite`), so whoever made a change
     sees it at once from where they made it.
   - **No key is cached.** An encrypted share's record holds none (§6.8), only `keyCheck`;
     a record from before encryption has its key swapped for the key's SHA-256 in the copy
     (the gate accepts a hash, as it does for keys minted before keys were stored). HTML
     validators use the same value, so a copy and a fresh read agree on them.
   - **Renewed before it lapses.** A request served from a copy older than half the TTL
     reads the record in the background, so a share in steady use never waits on R2.
   No Cache API purge is involved: `cache.delete` reaches only the local location, which
   is why the bound is a TTL and not an invalidation.

   **Steps 4–6 start while that read is in flight** (`src/generation.ts`), so an open costs
   the slower of "read the record" and "find the content", not their sum — one R2 round
   trip, where it used to be two or more. The record still decides; what was started is
   used only if it allows the request, and is cancelled otherwise. Two things make the
   head start possible:
   - A **hint**: the generation this edge location last saw for the share, whether it
     was public, and the record copy above, kept in the Cache API
     (`https://as-hints.internal/{username}/{siteId}`). It is rewritten by every fresh
     record read, by the `/_gen` poll (so the reload that follows a publish starts from
     the new generation), and by every record write. The route and body caches are asked
     under its generation and R2 only for what they lack. Without one, this location has
     not served the share lately, so the caches are skipped and the files are read
     straight from R2.
   - **Who gets it**: with a hint, any request when it says the share is public;
     otherwise one whose `?k` or cookie hashes to the key hash in the hint's record copy,
     of any age (one SHA-256, no I/O). Without a hint the key can't be checked, so a
     request carrying `?k` or this share's cookie gets it on trust, up to `ACCESS_LIMITER`
     per caller under one shared key: a first open of a link stays one round trip, while
     junk keys sent to cold or nonexistent shares stop buying listings and file reads past
     a few a minute. A request with nothing to offer starts nothing.

   What a cache said under a guessed generation is used only if the record confirms that
   generation; a file read from R2 is good whatever the generation turned out to be, since
   file keys don't carry it. Cache entries are written only under a confirmed generation.
   The one case that still pays the old price is a stale hint with a warm cache behind it:
   a manual refresh right after a publish made far away, before the `/_gen` poll has seen
   it. The caches answer for the old generation, the record disagrees, and the content is
   then read after it.
4. Map path: `/` and `/dir/` → `index.html`; `/dir` prefers the exact file over
   `/dir/index.html`. A Markdown-only homepage uses the first valid SUMMARY entry,
   README, or the first document. File keys don't carry the generation, so on a cold
   route the candidates are read **side by side**, not one miss after another: `/` asks
   for `index.html`, the Markdown index and `README.md` together (a Markdown home costs
   two R2 round trips after the record, not four), and an extensionless `/dir` asks for
   the file and `dir/index.html` together. A read that isn't needed is cancelled; a name
   with an extension is nearly always the file, so it is still probed alone. With neither, `/` is the **file index**: a preview of
   the only file (video, audio, image and PDF inline) or a list of all of them, each with
   a `?download` link — this is what replaced the old asset download page. Successful
   resolutions are edge-cached under
   `https://as-routes.internal/{username}/{siteId}/g{gen}/r{RENDER_VERSION}/{rest}`.
   Cold GET requests retain the fetched object for serving, removing HEAD-then-GET, and
   serve it without asking the body cache first (the put that follows refreshes the entry).
   HEAD requests probe metadata only. Warm route caching avoids repeated file probes.
   Misses are not cached. Only the resolved filename is stored; no access keys or
   access decisions. The separate cache host prevents collisions with share files, and
   paths are re-encoded in both cache URLs so a `?` or `#` in a filename can't split them.
5. **Cache check:** `cache.match` on a synthetic, generation-pinned key
   `cache://{username}/{siteId}/g{gen}/{rest}` (the `gen` is in the *cache* key, never the
   public URL). Hit → return. Because the key embeds `gen`, a deploy bumping `gen` orphans
   every old entry globally — no purge API, no mixed assets. A **rendered** markdown page
   or file index gets one extra segment, `/r{RENDER_VERSION}`: the bytes of a static file belong to the
   site, but that HTML belongs to *our* renderer, and `gen` only moves when the site
   republishes. Without it, shipping a renderer change would reach only sites that happen
   to publish again (`config.ts` — bump it when the markdown output changes).
6. For static files (including raw Markdown), pass range and revalidation headers
   to `cache.match`: Cloudflare can return `304`/`206` directly from the edge. Store
   `ETag`, `Last-Modified`, and `Content-Length` with full responses to support this.
   Objects over 512 MB (the Cache API's limit) are never put: they stream from R2 on every
   request, ranges included, so a 5 GB video seeks fine. Workers impose no response size
   limit; this costs one invocation per range request, and was preferred over presigned
   GETs because it keeps one URL per file that works in `<video src>` and behind the
   share's own key gate.
   **Miss:** `R2.get(key, { onlyIf, range })` handles the same conditions. Legacy cache
   entries without the required headers also fall back to R2. Partial/conditional
   responses never overwrite the cached full object. Unresolved routes use the site's
   `404.html`, else a generic 404. Client responses use `Cache-Control: no-cache`.
   Published HTML and cached rendered Markdown stream through `HTMLRewriter`; only
   uncached Markdown needs full text for parsing. Cache the undecorated body and inject
   the Share widget/live-reload script per request. No `<base>` is injected.
7. `?download` serves any file — HTML and Markdown included — as itself with
   `Content-Disposition: attachment`; `?raw` serves Markdown source as plain text. Both
   are set after the cache, so one entry serves every variant.

Warm requests make no R2 operation at all while their location's record copy is fresh.
Once it has lapsed they pay the record read, but no file-resolution R2 operations, and
their cache lookups overlap that read. The serving regression tests enforce these
storage-operation budgets for a lapsed copy:

| Warm request | Before | After |
| --- | ---: | ---: |
| Static asset | 3 | 2 |
| Directory HTML at `/dir` | 4 | 2 |
| Markdown homepage with SUMMARY | 5 | 2 |
| Static asset revalidation / range | 4 | 2 |

These are operation counts, not production latency measurements. Run
`pnpm -C worker exec vitest run test/serve-performance.test.ts` to check the budgets,
generation invalidation, access changes, streaming, and conditional-cache delegation.

**`noindex` on all shares.** Every response served from a user subdomain carries
`X-Robots-Tag: noindex, nofollow`. Hosted sites are never indexed — this protects the
apex domain's search reputation from spam/phishing content. **Only the landing page** (apex
`agenthost.page`) is indexable. There is no per-site opt-in to indexing in the MVP.

**`/llms.txt`** is served at the apex (`agenthost.page/llms.txt`) — a machine-readable
description of how to publish, so any agent that lands on the domain can self-serve. (This
is the apex/landing surface, distinct from a site's own files.) Only `agenthost.page` lists
the repo and registry installs of the skill, which publish there; another instance points
at its own `/skill/`.

**Rollback:** not instant — no history is kept (overwrite-in-place). To revert, re-publish
the previous build.

**Takedown:** the admin writes a tombstone marker → serving returns 410.

---

## 6.5 Private by default — access control

Every share is **private by default**, gated by a per-share **access key** (the
"password"). Only the apex (landing, `/llms.txt`, the API, `/admin`) is public.

**Key model.** A share's first write generates its access key — a **medium alphanumeric
code (10 chars)**, typeable in the prompt and short enough for a URL — and every response
returns a ready-made **share URL**: `https://{username}-{siteId}.agenthost.page/?k=<key>`.
The key **persists across writes** (shared links keep working). The owner can **rotate** it
(invalidates old links) or set `public: true` to drop the gate entirely.

The key is not stored: it is half of what decrypts the share (§6.8). The record keeps a
copy sealed for the owner token, which is how every response (and `GET /shares/{id}`)
still hands the link back. Records written before encryption kept the key as is, or only
its `keyHash`; the gate accepts both until the share is encrypted.

**Authorization — runs before §6 serve:**
1. **Valid auth cookie** for this site → authorized, serve.
2. Else **`?k=<key>`** present and equal to the share's key → set an auth cookie scoped to
   the site's subdomain (`__Host-as_auth_{siteId}`, `Path=/; Secure; HttpOnly;
   SameSite=Lax; Max-Age` ~1y) **on the page itself**. Opening a share link is the first request every reader makes, so it
   answers with the page rather than a redirect to it: one request and one record read
   instead of two. The key still doesn't linger: a script injected at the top of `<head>`
   (else `<body>`) drops `k` from the URL with `history.replaceState` before the page's
   own scripts run, and the response carries
   `Referrer-Policy: strict-origin-when-cross-origin`. A login never gets a `304`.
   Whatever can't clean its own URL — a static file, `?raw`, `?download`, a `HEAD`, a
   404 — still gets the **302 to the same URL minus `?k`**, its path starting with a single
   `/` so a request for `//evil.com` can't redirect off the host. A reader who already
   holds the cookie and follows a keyed link has the key dropped the same way.
   `ACCESS_LIMITER` (per IP, owner and share) is asked before a fresh record compares a
   `?k`, so past the limit even the right key gets a 429. It slows online guessing; the
   keyspace is what makes brute force infeasible.
   *(This is the "enters once, stays in" requirement.)*
3. Else → serve our **password interstitial**: a small branded HTML page with an input;
   submitting re-tries via `?k`. Wrong key → re-prompt. *(This is the "no key in URL →
   manual prompt" requirement.)*

So a shared link logs the visitor in once and the cookie keeps them in; a bare visit
prompts. `public` shares skip all of this.

**Injected share widget.** On every authorized **`text/html`** response the Worker injects
(via `HTMLRewriter`, appended before `</body>`) a tiny script + a floating **"Share"**
button in a corner. The Worker knows the key at serve time (it validated the cookie/param),
so it **bakes the share URL into the injected script** — the button just copies
`https://{username}-{siteId}.agenthost.page/?k=<key>`. The auth cookie stays `HttpOnly`; the button never needs to read it.
Only HTML is rewritten; other assets pass through untouched.

> **This feature is the concrete reason origin isolation matters** (see §6.6): auth cookies
> and the injected key live on the host serving untrusted user HTML. They must be isolated
> from the control plane (admin/publish).

**Injected live reload.** Next to the Share widget, every served HTML page gets a small
script that polls **`/_gen`** and calls `location.reload()` when the site's version tag
(`g{gen}-r{RENDER_VERSION}`) changes. No morphing, no scroll bookkeeping: the browser
restores scroll natively on reload and the page's own JS starts clean, so the same
mechanism works on our markdown shell and on user-published HTML. Cost is the whole design:

- **Client polls rarely.** Only while the tab is visible, with an immediate check when it
  becomes visible again. Web Locks elect one visible tab per origin; BroadcastChannel
  distributes versions and a hidden/closed leader releases its lock. Older browsers keep
  independent polling. Fast cadence applies only during the five minutes after the last
  publish (the page carries `lastDeployAt`), then 60 seconds, then five minutes while idle.
  Exponential backoff applies on any
  error — an error never reloads. A pending reload waits for a text selection or a focused
  input to clear. Constants live in `LIVE` (`worker/src/config.ts`).
- **Server answers from a per-site edge micro-cache.** `/_gen` is public (a version tag
  reveals nothing the 401/404 pages don't) and handled before the access gate, so it never
  performs authorization or touches `ACCESS_LIMITER`. It reads the site record for its
  generation. The version sits in the Cache API for
  a few seconds, so R2 sees one read per site, per colo, per TTL regardless of readers.
  ETag/304 keeps the steady-state poll to a header exchange. Every poll is still one Worker
  invocation — that is the floor, and why the interval is long.
- **Detection latency is poll interval + TTL by design.** `cache.delete` on publish would
  only clear the publishing colo, so we don't pretend to invalidate.
- Pages opt out with `<meta name="agenthost-live" content="off">`.

---

**Rendering and browser revalidation budgets.** HTML validators hash the site generation,
renderer version, path, host and current access policy. Fresh authorization runs first;
a matching `If-None-Match` skips both rendering and the body-cache read. Decorated HTML
uses `Cache-Control: private, no-cache` because a share widget can contain the reader's
key. Static files retain native ETags, conditional responses and byte ranges.

The Markdown navigation index is cached once per generation and renderer version across
all pages; evicting a rendered body does not repeat the file listing or SUMMARY read.
Navigation membership uses sets rather than repeated linear searches. Highlighting is
limited to 2,048 characters per block and 4,096 across a document. Larger blocks remain
escaped, copyable code. Documents over 262,144 characters display escaped source in the
shell with a bounded preview and a link to the complete raw source. R2 bodies stop being
read once the preview limit is reached; oversized SUMMARY files fall back to filename
navigation. The Markdown parser recurses once per blockquote or list level with no limit of
its own, so a document nested more than about 40 levels deep, or one the parser fails on,
shows its escaped source the same way instead of rendering. These are deliberate
CPU/latency tradeoffs and leave uploaded files and `?raw` downloads intact.

## 6.6 Control-plane isolation

**Control plane** = the privileged surfaces (the **admin** console and the **publish/manage
API**) — they hold secrets and can mutate state. **Data plane** = the **untrusted user
sites** we serve (arbitrary HTML/JS we didn't write).

The risk of co-locating them: serving user content on subdomains of the *same registrable
domain* as the control plane (`*.agenthost.page` while admin/publish are on `agenthost.page`)
lets a malicious site attack the control plane via the shared parent domain — e.g. writing a
`Domain=.agenthost.page` cookie (cookie injection / session fixation), or other same-site
assumptions. The cookie-based private-access feature (§6.5) makes this sharper, since auth
now rides on those hosts.

**Industry-standard fix:** serve untrusted content from a separate registrable domain
(GitHub → `githubusercontent.com`, CodePen → `cdpn.io`). The full version of that would also
move hosted user sites off `agenthost.page`.

**DECIDED (Open Q #6):** we do **not** register a separate content domain. Instead:

- **Admin → `admin.agenthost.page`**, behind Cloudflare Access. It used to sit on the
  Worker's `*.workers.dev` host, a different registrable domain; it moved into the zone, so
  it is now **same-site** with every hosted share and has to defend itself:
  - *Request forgery.* A share's page can send requests here and the browser attaches the
    Access cookie, whatever its `SameSite`, because sibling subdomains are the same site.
    Access forwards a "simple" cross-origin request (a form post, a `text/plain` fetch)
    without a preflight. The Access JWT therefore proves who the operator is, not that the
    operator meant the request. Every admin write must also carry the admin's own `Origin`
    and `Content-Type: application/json`: no form can send that type, and any other origin's
    fetch with it needs a preflight, which Access answers 403.
  - *Framing.* Every admin response sends `frame-ancestors 'none'` and
    `Cross-Origin-Resource-Policy: same-origin`, so a share can neither frame the console
    for a click nor pull an API answer in as a subresource.
  - Reads need no token: without CORS headers another origin cannot read the answer.
  - A share can still set a `Domain=.agenthost.page` cookie that reaches the admin host. The
    worst it can do is shadow the Access cookie and force a new login.
- **Publish API stays on `agenthost.page`** but is **token-based (Authorization header, not
  cookies)**, so cookie injection from user content can't compromise it.
- **Hosted user sites + landing stay on `agenthost.page`.** Sibling shares are the same
  site, which reaches private shares two ways:
  - *The reader's real cookie rides along.* `SameSite` only stops cross-site requests, so
    a share's page that loads `<script src>`, `<img>`, a stylesheet or a frame from a
    private share the reader has opened gets it authorized. Every response for a
    non-public share (files, pages, 304s, its 404, the login redirect and the prompt)
    therefore carries `Cross-Origin-Resource-Policy: same-origin` and
    `X-Content-Type-Options: nosniff`, and its pages `frame-ancestors 'self'`. CORP is
    what stops the load. They are set per request after the cache, so public shares can
    still be embedded anywhere.
  - *Planted cookies.* A share can set a `Domain=.agenthost.page` cookie that reaches its
    siblings. The gate checks every value against the share's key, so a forged one can't
    grant access, and it can't hide the reader's real cookie either: the cookie is
    `__Host-`-prefixed, which a browser refuses to set with `Domain=`, and a value sent
    under the old `as_auth_` name (still accepted until those cookies expire) is one more
    to try, not the only one. A share can still cookie-bomb the parent domain until
    requests are too large to serve, which only a separate content domain would end.
    A content sandbox domain remains an easy future hardening if needed.

---

## 6.7 Markdown rendering (GitBook-style)

Agents can upload **`.md`** files. When a request resolves to a markdown file, the Worker
renders it server-side into our **GitBook-style** shell instead of serving raw text:

- **Render at serve time** with a `workerd`-safe pure-JS markdown lib (e.g. `marked`),
  wrapped in our template: a left **sidebar** listing the site's other `.md` files + the
  rendered content on the right. Result is cached under the same gen-keyed Cache API entry
  (plus `RENDER_VERSION`, §6), so it's only rendered once per deploy.
- **Sidebar / menu** = `R2.list` the site prefix, filter to `*.md`, build a nav tree. If the
  site ships a **`SUMMARY.md`** (GitBook convention), honor its ordering *and* its list
  indentation as nesting; otherwise sort by path. Files the `SUMMARY` forgot are appended
  rather than hidden. The set of `.md` files changes per deploy → `_gen` bump invalidates
  the cache.
- **Default doc:** for a markdown-only site, `/` renders `README.md` (or the first entry in
  `SUMMARY.md`) so the root is the docs home.
- **Page furniture:** headings get GitHub-style slugs (deduped per document) and a hover
  anchor; three or more of them earn an "on this page" column; the sidebar order also drives
  prev/next links under the article. A per-render `Marked` instance keeps that state from
  leaking between documents in a reused isolate.
- **Syntax highlighting** happens here, at render time, with `highlight.js/lib/core` and a
  curated set of ~27 languages (+68 KiB gzipped on the bundle, cached with the render, no
  CDN and no client script). Only *declared* languages are highlighted — auto-detection is a
  coin flip on short snippets — and the token colors are VS Code's own, Dark+ and Light+,
  so a block looks like the editor the reader already reads code in.
  highlight.js publishes `/// <reference lib="dom" />` in its types, which would drag the
  DOM lib over `@cloudflare/workers-types`; `src/shims/` + tsconfig `paths` keep it out.
- **Shell:** a reading page, not an app. Prose is set in a system old-style serif stack
  (Iowan Old Style → Palatino → P052 → Georgia; no webfont) at a ~90-character measure,
  centered on the page; navigation, tables and labels are in the system sans, code in mono,
  and there is no accent color — ink, one grey and a wash for code. A share with a single
  page gets no sidebar at all; with several, the sidebar sits beside the centered column.
  It follows `prefers-color-scheme` both ways, drops the outline and then collapses the
  sidebar behind a CSS-only hamburger under 900px (a hidden checkbox holds the state, so it
  stays keyboard-reachable), and prints without the chrome.
- **Motion:** one entrance — the article rises into place and the outline fades in after
  it; the sidebar never animates, so it holds still while pages change beside it. Moving
  between the pages of a share is a cross-document view transition (a short cross-fade,
  where the browser supports it). `client/entrance.ts`, inlined in `<head>`, sets `still`
  on `<html>` to skip the entrance on a reload — live reload (§6) reloads on every publish,
  usually with the reader mid-document — and under a view transition. All of it sits behind
  `prefers-reduced-motion: no-preference`.
- **JavaScript** is progressive enhancement only: that entrance guard, a copy button per
  code block, a scroll wrapper for wide tables, and the outline marker that follows the
  section being read. The page is complete without it.
- **Mixed sites just work:** `.html` is served as-is (§6); only `.md` gets the renderer. The
  share widget (§6.5), `noindex`, and the private gate all still apply to the rendered page
  (it's our HTML).
- **Raw access** via `?raw` returns the unrendered markdown.
- Markdown may embed raw HTML; since sites are private and origin-isolated (§6.6) this is
  low-risk, but sanitizing is an easy optional hardening.

This turns "drop a folder of `.md`" into an instant hosted docs site with navigation — no
build step on the agent's side.

---

## 6.8 Encryption at rest

Before this, the access key was a gate: the record kept it in clear next to files in
clear, so anything that could read the bucket (the S3 key the Worker signs uploads with,
the dashboard, a bug in the admin) read every share. Now the key is what decrypts it, and
the server keeps nothing that does.

**R2 does the encryption (SSE-C).** Every share file is written and read with an SSE-C
key: R2 encrypts with AES-256, keeps only the key's MD5, and refuses a read without the
right key. Measured from GIG on a 100 KB object: p50 138 ms with SSE-C or without, so the
serve path keeps every budget of §6; ranges, conditional GETs, conditional and streamed
puts work unchanged. Encrypting in the Worker (AES-GCM in chunks) was rejected: CPU per
byte, seconds for a 5 GB video, and a chunk format that breaks the Cache API's own range
handling.

**Keys** (`crypto.ts`). Every derivation is HMAC-SHA256 keyed by `ENCRYPTION_PEPPER`, a
Worker secret, over a labelled message:

| | From | Kept |
|---|---|---|
| `keyCheck` | current access key | in the record; recognises the key, useless without the pepper |
| DEK | root key (the share's first access key) | nowhere |
| file key | DEK + path in the share | nowhere; R2 keeps its MD5 |
| cache tag | current access key | nowhere; a segment of the share's cache keys |
| `ownerKey` | current key sealed (AES-GCM) under pepper + owner token secret | in the record |
| `rootKey` | root key sealed under the current key | in the record, after a rotation |
| `openKey` | current key in clear | in the record, while public |

- **Two halves.** A link's key has 50 bits: enough against online guessing, which is rate
  limited, but not against an offline search. The pepper is what keeps a bucket dump from
  being one, since no guess can be tested without it. Bucket and pepper together bring the
  offline search back (`keyCheck`, or R2's MD5s), one share at a time. A longer key was
  rejected for the links it would make.
- **Rotation is one record write.** The DEK comes from the root key, so no file moves; the
  new key seals the root (`rootKey`) and old links stop at the gate. That revokes access,
  not the cryptography: an old key plus a bucket dump still opens the files.
- **The head start of §6 survives.** A request carrying a key derives the DEK and the cache
  tag on the spot and starts reading before the record answers. Only a rotated share opened
  where no hint holds its record waits for it, to open `rootKey`. A junk key taken on trust
  buys nothing from R2, which refuses the read.
- **The cache is addressed by the key.** An encrypted share's entries (bodies, routes, the
  docs index) sit under its cache tag, so a request without the key can't reach them
  whatever the code in front of the cache gets wrong. The cache still holds plaintext, as
  the Worker does while it serves: Cloudflare's runtime is inside the trust boundary either
  way, since TLS ends there.
- **One key per file.** A presigned upload hands its SSE-C key to the client, which logs it;
  derived from the path, that key opens only the file the client already had.
- **Nobody else can recover a share.** Without the owner token or a link it is lost: a
  recovery key for the operator would be the gate again under another name. The admin still
  takes shares down and suspends accounts, which needs no key, but can't copy files any
  more, so renaming moved to the owner (§7).
- **What it does not hide.** The Worker sees the key on every request and the content it
  serves, so a malicious deploy or a compromised Cloudflare account reads whatever is opened
  from then on. File names, sizes, counts and times stay in clear, and the share id is in
  the hostname. Workers Logs drop query strings (`redact_query_string`), or every `?k` would
  sit there.

**Migration** (`migrate.ts`). A share from before encryption is encrypted under the key its
links already carry: files first, in place (R2 CopyObject with SSE-C, no bytes through the
Worker), then the record, so a reader in between finds each file one way or the other
(`getFile` falls back on R2's answer that the encryption parameters don't apply). The admin
runs it over every record that kept its key, in bounded batches; a share that kept only a
hash waits for its first reader, whose visit encrypts it. The key a migration seals goes
under the pepper alone (`legacyKey`), since the owner's secret isn't there, and moves under
the owner token at the owner's next write.

---

## 7. Ownership, claim & tiers

Three tiers, friction-zero default, founder-gated upgrades:

| | **Free** | **Paid** (admin enables) |
|---|---|---|
| URL | `{auto}-{id}.agenthost.page` | + **custom username** |
| Publish / serve | full | full (identical) |
| Retention | 15 days without a visit | 1 year without a visit |
| Storage | 500 MB/account | 1 TB/account |

- **Anonymous (default).** The first `PUT` returns `ownerToken` once (only the secret's
  hash is stored). Every later call sends `Authorization: Bearer <ownerToken>`. Token loss
  = start over at new URLs (documented plainly).
- **Recovery email (optional, free).** `PATCH /account` attaches a recovery/abuse contact
  (unverified string in v1).
- **Paid (founder enables via admin).** Custom username: the owner renames with
  `PATCH /account {"username"}` (the new account record is created only if the name is
  free, so two renames cannot both win it). It used to be an admin operation; an encrypted
  file can't be copied without its key, which only the owner's token opens (§6.8).
  A rename keeps the token's secret but changes its prefix: the owner now sends
  `{newname}.{secret}`. The customer's URLs change anyway, so they have to be told either way;
  an alias record for the old name was rejected as permanent machinery for a rare,
  operator-driven event. Rename first suspends the old name, so no publish under it
  starts once the copy has begun; one already streaming can still land a share there. It
  then copies every object: an encrypted file with R2's CopyObject under the same file key
  (the key comes from the path inside the share, not the account), the rest as a GET and a
  PUT through the Worker. A failure deletes the copies and lifts the suspension, so the
  owner can try again; on Workers Free (50 subrequests) it fails past a few dozen objects.

---

## 8. Admin

A thin, founder-operated surface — **not** a multi-user dashboard.

- Lives **in the same Worker**, served on **`admin.agenthost.page`** — an Access-protected
  hostname in our own zone (control-plane isolation, §6.6). Routing: `Host === admin.` +
  `APEX_HOST` → admin surface (Static Assets UI + JSON routes).
- **Auth = Cloudflare Access**, configured in the dashboard to allow only the operator's
  email (`ALLOWED_ADMIN_EMAIL`). The Worker verifies the signed Access JWT
  (`Cf-Access-Jwt-Assertion`) as defense-in-depth — no hand-rolled auth.
- **Operations** (all behind Access): list users/shares (`R2.list` on `_users/` and
  `_sites/{username}/`), set `plan`, take down an abusive share, suspend an account, and
  encrypt the shares written before encryption at rest (§6.8). None of them can read a
  share's files.
- Scales fine on `R2.list` at low volume; D1 can back the admin later if listing grows —
  additive, never touches the hot path.

---

## 9. Limits, quotas, retention & abuse (MVP)

### Limits & quotas (all tunable)

| Limit | Free | Paid |
|---|---|---|
| **Storage per account** | **500 MB** | **1 TB** |
| **Retention** | **15 days** without a visit | **1 year** without a visit |

Plans differ only in what costs us money: storage and how long it's kept. Per-file and
per-share byte caps went away — with an account quota they only decided how the owner may
split their own storage. What remains is technical and the same for everyone:

- **1000 files per share.** Listing, docs navigation, the file index and orphan deletes
  scale with file count, which is CPU, not storage.
- **5 GB per file**, R2's single-PUT limit. Bodies through the Worker stop at ~100 MB (the
  zone), which only decides the door, not the allowance.
- **32 MB for a single file sent without `Content-Length`**, since it must be buffered to
  learn its size. curl always sends the length.

Caps are enforced **during the untar stream** (fail fast, §5 step 4) and at upload
reservation (§5.5). The per-user total is derived from the share records — `bytes` plus
pending reservations — with no mutable counter. A reservation that replaces a file counts
both until it completes: briefly conservative, never under.

**What the account quota does not bound.** A request without a token gets a new account
with a full free quota, so for someone minting accounts the quota is no ceiling at all;
the rate limits are. Two things make them hold:

- The per-caller limiters key an IPv6 caller on its **/64**, not its address. One customer
  is routinely handed a /64 or more, which is 2^64 separate keys otherwise.
- `SIGNUP_LIMITER` has **one key for everyone**: how many anonymous accounts may be
  created per minute (per Cloudflare location). It is the ceiling on storage handed to
  strangers, and it never slows a caller that sends its token. The rate-limit binding
  counts per minute and per location, so this is a brake, not a daily budget; a billing
  notification in the Cloudflare dashboard is the backstop for the bill itself.
- `SIGNUP_IP_LIMITER` holds each caller to 3 new accounts a minute and is checked first,
  so a refused caller spends nothing of the shared budget. Without it two addresses could
  drain `SIGNUP_LIMITER` and turn away every new user in that location; now it takes about
  twenty.

**What a token can cost.** One token is enough to loop the owner API, and every call is
R2 work: a LIST for `GET /shares` or completing an upload, a record write for visibility,
key rotation or the account. `OWNER_LIMITER` counts every owner call per account (120 a
minute) once the token verifies, so switching addresses doesn't help; a wrong token costs
one HEAD and isn't counted. Publishes don't go through it; prepares count against both.

### Retention sweep (cron)

A **Cron Trigger** on the same Worker runs nightly and deletes shares neither written nor
visited within their plan's retention (15 days free, 1 year paid) — keeping R2 from
bloating with abandoned shares, while a link people still open stays up. The last write is
`lastDeployAt`; the last visit is the upload time of `_visits/{user}/{id}`.

A visit is an authorized request that resolves to content: a denied key, a 404 or a
`/_gen` poll doesn't count, so neither a bot hitting the prompt nor a forgotten open tab
keeps a share alive. A link preview that opens the `?k` link does count, once.
Visits live in their own empty object rather than the share record because updating the
record from the serve path would make every reader contend with publishes for it. Writes are throttled to one per share, per colo, per day: an in-isolate
set plus a day-keyed Cache API marker, both off the response path in `waitUntil`.
Keeping a share alive forever by curling it from a cron is possible, but so was
republishing it; the account quota is what bounds storage. Deleting a share = `R2.list` its prefix + delete all keys and its record.
Uploads reserved more than a day ago and never completed are deleted, with whatever
landed at their path, on every plan. A free account whose `createdAt` is older than 90 days
and has no share left after the pass loses its `_users/{username}` record too; its owner
token then gets a 403 and the agent starts a new account. The 90-day floor keeps a
brand-new account mid-first-publish safe. A taken-down share past retention loses its
files and visit but keeps its record, so the address stays taken (§9 Abuse) and the
account is never judged empty.

**The sweep reads three flat listings, not one per account.** `_users/`, `_sites/` and
`_visits/` each come back a thousand rows per LIST, in key order, which groups the last two
by owner in the same order as the accounts. One pass joins them holding one account's rows
in memory, so a night costs about `(accounts + shares + visits) / 1000` LISTs plus the
deletes. It used to make two LISTs per account; every anonymous publish is an account, so
that passed the subrequest limit at a few thousand of them, and because a failed run
restarts from the top, accounts late in the alphabet were never reached again. The join
relies on usernames being `[a-z0-9]` (each sorts after `/`); a row owned by any other name,
or by an account whose record is gone, is left alone and counted as `unowned` in the log.

**A run has a budget** (`SWEEP` in `config.ts`: R2 operations and wall time, under the
platform's subrequest and cron limits). When it runs out the sweep stops between shares
and reports `complete: false`. There is no checkpoint: what a run deleted is gone, so the
next one pays for the listing again and carries on from there. Deletions are idempotent
and logged with a bounded sample plus full counts. A share whose delete or write fails (a
record kept busy, an R2 error) is logged, counted in `errors` and left for the next night,
and the run goes on: one account must not stop the sweep for every account after it. The
cron handler awaits the sweep and rethrows a failure of the run itself, so the invocation
is recorded as failed where the dashboard and a Cloudflare notification can see it.

**Files no record points at.** A publish writes its files before its share record, so a
first publish that fails or is cut off leaves files under `sites/` that nothing names; so
does a presigned URL used after its share was deleted, or a delete that died halfway. No
quota counts them and no share's retention reaches them. Two things remove them. A publish
that fails with no share record deletes what it wrote before it answers. And after the
retention pass the sweep walks every file next to every share record, both grouped by
owner in the same order, and deletes a file whose share has no record once the file is a
day old (`ORPHAN_GRACE_MS`: a publish in flight, and a presigned URL's 15 minutes, are far
inside that). This pass costs one LIST per thousand files and shares the run's budget.

### Abuse

Public-by-default publishing means day-one abuse risk. Controls, **no Durable Object**:

- **`X-Robots-Tag: noindex`** on all shares (§6) so spam/phishing can't ride the
  domain's search reputation.
- **Rate limits**: per IP on publishes, uploads, signups and wrong access keys; per
  account on every owner call.
- **Size/count/quota caps** (above), enforced during untar.
- **Takedown** in the admin (§8): the share serves 410, and its pending uploads are dropped
  with whatever landed at their paths, so the write always shrinks the record and a record
  filled to R2's metadata limit cannot refuse it. It holds against its owner: a
  publish keeps it (the record is updated, never replaced, §4), and the owner can't delete
  a taken-down share, because deleting the record would delete the takedown and free the
  address for the next PUT. For the same reason the sweep, once its retention runs out,
  deletes its files but keeps the record.
- **Suspension** in the admin: a takedown stops one address, and the same token would
  publish the next. Suspending sets `suspended` on the account and takes down every share
  it has; the owner API then answers every call with 403 `account suspended`. One call
  takes down as many shares as `SUSPEND_MAX_OPS` (`config.ts`) allows, skipping those
  already down, and answers `done: false` when some are left; the console calls again
  until it is done, and reports a share it could not write instead of stopping. Lifting it
  gives the token back and leaves the shares down, each restored on its own. What it cannot
  stop is a new anonymous account, which costs one request; that is the rate limits' job.
- **A place to report.** `ABUSE_EMAIL`, when set, is linked from the landing page, from the
  key prompt of every private share (with the share's host in the subject) and from
  `/llms.txt`, next to the one-line rule it enforces.
- **The domain is shared.** Shares are subdomains of the apex, which is not on the Public
  Suffix List, so a browser blocklist that flags one share's host can flag the whole
  domain, landing page included. The fixes are a separate registrable domain for shares or
  a PSL entry; neither is done.
- Turnstile deferred.

---

## 10. Monorepo layout

**Tooling:** **pnpm** (latest) workspaces · **Turborepo** (latest) for task orchestration ·
TypeScript · **Hono** in the Worker · **Astro** for the landing · **Svelte** for the admin ·
**rolldown** to minify the browser scripts the Worker inlines · Wrangler to deploy. The landing and admin are each built to static output and copied into
`public/`, which the Worker serves via Static Assets — so it's still **one `wrangler
deploy`**. Vitest for the Worker's tests; no linter or formatter — kept deliberately lean.

```
agenthost/
├─ package.json                 # workspace root; turbo pipeline (build → copy → deploy)
├─ pnpm-workspace.yaml
├─ turbo.json                   # build/deploy task graph across packages
├─ worker/                      # (2) THE BACKEND — the entire server (Hono on Workers)
│  ├─ src/index.ts              # fetch entry: routes by Host ; apex→landing/API ; admin ; *→serve
│  ├─ src/apex.ts               # the /shares REST API, /account, /llms.txt, /skill/
│  ├─ src/publish.ts            # PUT /shares/{id}: streaming files → bounded R2 puts → orphans → metadata commit
│  ├─ src/uploads.ts            # presigned uploads: quota reservation, exact-size signing, completion
│  ├─ src/serve.ts              # host→username, fresh metadata, gen-keyed Cache API, R2 get, file index, /_gen probe, widget + live-reload inject
│  ├─ src/client/*.ts           # browser scripts (live reload, copy link, docs shell), readable TS with DOM types
│  ├─ src/client/gen/           # ↑ minified into `export default "<js>"` modules by scripts/build-client.mjs (gitignored)
│  ├─ src/r2-signed.ts          # short-lived exact-size R2 PUT signing
│  ├─ src/skill.ts              # /skill/* — skills/agenthost with agenthost.page → APEX_HOST
│  ├─ src/admin.ts              # admin JSON routes (Hono sub-router, behind Cloudflare Access)
│  ├─ src/ids.ts                # username gen, reserved-word denylist, content-type guess
│  ├─ src/tar.ts                # streaming gzip+tar reader (no full buffering)
│  ├─ src/sniff.ts              # peek the first 1 KB → archive vs md vs html (Content-Type optional)
│  └─ wrangler.jsonc            # r2=SITES; assets binding + run_worker_first; routes; cron
├─ landing/                     # (1) LANDING PAGE for agents — Astro, static build → landing/dist
│  └─ src/pages/index.astro     #   the one-liner + curl contract
├─ skills/agenthost/           # (3) THE SHAREABLE SKILL (Agent Skill layout); also served at /skill/ for APEX_HOST
│  ├─ SKILL.md                  #   agent-readable; name + description frontmatter
│  └─ references/http-api.md    #   full HTTP API contract
├─ admin/                       # (4) ADMIN UI — Svelte (Vite SPA), static build → admin/dist
│  └─ src/App.svelte            #   founder dashboard; talks to worker /admin JSON routes
├─ public/                      # build output: landing/dist → / , admin/dist → /admin (ASSETS)
└─ README.md
```

One deployable. The build copies `landing/dist` and `admin/dist` into `public/`; the Worker
serves both via Static Assets and routes everything else by Host.

Dev runs local-first against Miniflare-simulated R2/Cache.
