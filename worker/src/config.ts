// Tunable limits & quotas. All sizes in bytes.

export const MB = 1024 * 1024;
export const GB = 1024 * MB;

// Plans differ only in storage and retention; how it's split across shares
// and files is the account's business.
export interface PlanLimits {
  perUser: number;
  retentionDays: number; // days without a deploy or visit before the sweep deletes
}

export const LIMITS: Record<"free" | "paid", PlanLimits> = {
  free: { perUser: 500 * MB, retentionDays: 15 },
  paid: { perUser: 1024 * GB, retentionDays: 365 },
};

// Same for every plan. Listing, docs navigation, the file index and orphan
// deletes all scale with the file count; R2 takes at most 5 GB in one PUT.
export const MAX_FILES = 1000;
export const MAX_FILE_BYTES = 5 * GB;
// A single-file body without Content-Length has to be buffered to learn its size.
export const MAX_BUFFERED_BYTES = 32 * MB;
// R2 caps an object's custom metadata, where a share record lives, at 8 KiB.
// Upload reservations stop growing a record here, which leaves room for the
// writes that only add to it: a takedown, the sweep.
export const MAX_RECORD_BYTES = 6 * 1024;

// Past UPLOAD_EXPIRY_MS the sweep deletes a reservation and whatever landed at its path.
export const UPLOAD_URL_TTL_SECONDS = 15 * 60;
export const UPLOAD_EXPIRY_MS = 24 * 60 * 60 * 1000;

// The nightly sweep stops, cleanly, once it has spent this many R2 operations or
// this long, and the next night carries on: what it deleted is gone, so a rerun
// from the top only pays for the listing again. Workers Paid allows 10,000
// subrequests per invocation and a cron 15 minutes; on the Free plan (50
// subrequests) lower maxOps to about 40.
export const SWEEP = { maxOps: 8_000, maxMs: 10 * 60_000 };

// An admin suspension takes shares down until it has spent this many R2
// operations, then answers `done: false` and the console calls it again. Sized
// for the Free plan's 50 subrequests; on Paid it can be raised to thousands.
export const SUSPEND_MAX_OPS = 40;

// One call of the admin's migration to encryption at rest spends at most this
// many R2 operations (one per file, plus a few per share), then answers with
// where to resume. Needs Workers Paid, like SWEEP; on Free lower it to about 40.
export const MIGRATE_MAX_OPS = 900;

// A file under no share record is deleted by the sweep once it is this old. A
// first publish writes its files before its record, and a presigned URL can
// write for 15 minutes; a day is far past both.
export const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

// The Cache API refuses objects past this size; larger files stream from R2.
export const CACHE_MAX_BYTES = 512 * MB;

// In-flight R2 puts during untar. Entries stream into R2 one at a time, so this
// only overlaps a put's commit with reading the next entries; no put holds a
// buffered file. An archive of small files is bounded by how many commits are
// in the air, and six is as many connections as one invocation may have open:
// more would queue inside the runtime, not run.
export const PUT_CONCURRENCY = 6;
// __Host- cookies can't carry Domain=, so no sibling share can plant one here.
export const AUTH_COOKIE_PREFIX = "__Host-as_auth_";
// The name cookies were set under before that, still accepted until they expire.
export const LEGACY_AUTH_COOKIE_PREFIX = "as_auth_";
export const AUTH_COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // ~1 year, seconds

// Rendered markdown is cached per deploy generation, which a *site* bumps when it
// publishes — a Worker deploy doesn't. Without this, shipping a change to the
// renderer or the shell would only reach sites that happen to republish. Bump it
// whenever the markdown output changes.
export const RENDER_VERSION = 8;

// Bound untrusted Markdown work per cache miss, independent of upload limits.
export const RENDER_LIMITS = {
  documentChars: 256 * 1024,
  highlightBlockChars: 2048,
  highlightTotalChars: 4096,
};

// How long an edge location serves from the share record it last read or wrote
// instead of reading R2 again. It is also how long a key rotation, a switch to
// private, a takedown, a delete or a publish can take to reach a reader at
// another location; where the change was made, it shows at once.
export const RECORD_TTL_MS = 30_000;

// After a publish, the Worker opens the share's home and up to `files` of the
// files it wrote, each at most `maxBytes`, from where it was published, so the
// first reader nearby finds them in the edge cache.
export const WARM = { files: 24, maxBytes: MB };

// Live reload. One visible tab per origin polls /_gen and shares the site's version
// changes. Each poll is a Worker invocation, so the client polls rarely and only
// while visible; the Worker answers from a short edge micro-cache so R2 sees one
// read per site, per colo, per TTL no matter how many readers there are. The
// TTL adds to the poll interval as worst-case detection delay.
export const LIVE = {
  genCacheTtlSeconds: 15,
  // Client cadence (ms). Fast for recently published content (an agent iterating
  // on a page), base otherwise, slow once the reader is idle.
  fastMs: 15_000,
  fastForMs: 5 * 60_000,
  baseMs: 60_000,
  idleMs: 5 * 60_000,
  idleAfterMs: 30 * 60_000,
  // Errors (network, 5xx, 429) back off exponentially up to this, never reload.
  maxBackoffMs: 10 * 60_000,
  // Re-check this often while a pending reload waits for the reader to finish a
  // text selection or leave a focused input.
  busyRetryMs: 5_000,
};
