// Working on a request's content before, or instead of, reading its share record.
//
// Nothing is sent before a record says the reader may have it. That record is
// read fresh from R2, unless this edge location read or wrote it less than
// RECORD_TTL_MS ago: then the copy kept in the hint decides, and R2 is not asked.
// While a fresh read is in flight, the route and the content no longer queue
// behind it. Two things make that head start possible:
//
// - a Gen, a generation that may still be a guess. Lookups in the gen-keyed
//   caches use the guess; writes to them wait for the record to confirm it.
// - a Hint, what this edge location last saw of the share, which is where the
//   guess comes from. A wrong or missing hint costs only the head start.

import { RECORD_TTL_MS } from "./config";
import { sha256Hex } from "./ids";
import { isGated } from "./crypto";
import type { SiteMeta } from "./storage";

export interface Gen {
  // The generation to look cache entries up under; null when none is known,
  // and then they are skipped.
  guess: number | null;
  // The record's generation once it has authorized this request, else null.
  // Cache writes hang off this, so nothing is stored under a guess.
  confirmed: Promise<number | null>;
  // Set once an answer has come from an entry keyed by the guess: that answer
  // is only good if the guess was right. One read from R2 is good regardless,
  // since file keys don't carry the generation.
  cached: boolean;
}

// A generation already read from the record.
export const knownGen = (gen: number): Gen => ({ guess: gen, confirmed: Promise.resolve(gen), cached: false });

export interface Hint {
  gen: number;
  // Readable without a key, so worth starting on for a request that has none.
  open: boolean;
  // The record itself and when it was read. Hints written before these carry
  // only the guess.
  meta?: SiteMeta;
  at?: number;
}

export const hintOf = (meta: SiteMeta): Hint => ({
  gen: meta.generation,
  open: !isGated(meta),
  meta,
  at: Date.now(),
});

// The record a hint holds, while it is recent enough to stand in for R2.
export function trustedRecord(hint: Hint | null): { meta: SiteMeta; age: number } | null {
  const age = hint?.at === undefined ? Infinity : Date.now() - hint.at;
  return hint?.meta && age < RECORD_TTL_MS ? { meta: hint.meta, age } : null;
}

const hintRequest = (username: string, siteId: string) => new Request(`https://as-hints.internal/${username}/${siteId}`);

export async function readHint(username: string, siteId: string): Promise<Hint | null> {
  try {
    const hit = await caches.default.match(hintRequest(username, siteId));
    return hit ? await hit.json<Hint>() : null;
  } catch {
    return null;
  }
}

// Best effort, like the hint itself. Every committed record is written here
// too, so a reader near whoever changed it sees the change at once.
export async function writeHint(username: string, siteId: string, meta: SiteMeta): Promise<void> {
  try {
    // No access key is kept in a cache: the copy holds its hash, which the gate
    // takes as well. (An encrypted share's record holds no key to begin with,
    // except a public one's.)
    const { accessKey, ...rest } = meta;
    const copy = accessKey ? { ...rest, keyHash: await sha256Hex(accessKey) } : meta;
    await caches.default.put(hintRequest(username, siteId), new Response(JSON.stringify(hintOf(copy)), {
      headers: { "content-type": "application/json", "cache-control": "public, max-age=2592000" },
    }));
  } catch {
    /* no hint: the next request waits for the record, as it always could */
  }
}

export async function forgetHint(username: string, siteId: string): Promise<void> {
  try {
    await caches.default.delete(hintRequest(username, siteId));
  } catch {
    /* the copy expires on its own */
  }
}
