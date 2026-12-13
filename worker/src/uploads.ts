// Presigned uploads into a share: the Worker reserves quota and signs an
// exact-size PUT to the file's final key; the bytes travel client → R2 and never
// cross the Worker. Completing checks the object and commits a new generation.

import { LIMITS, MAX_FILE_BYTES, MAX_FILES, MAX_RECORD_BYTES, UPLOAD_EXPIRY_MS, UPLOAD_URL_TTL_SECONDS } from "./config";
import { ownedShare, readJson, requireOwner, type AppContext } from "./auth";
import { committedFiles, fileSsec, listAll, shareUsage, siteFileKey, sitePrefix, updateMeta, userUsage, RESERVED_FILE, type SiteMeta } from "./storage";
import { clientIp, generateAccessKey, sanitizeSiteId, shareUrl, siteHost } from "./ids";
import { claimLegacy, encryptionConfigured, EncryptionUnavailableError, isEncrypted, keyFields, keyMd5, ownerAccessKey, sealedFor, sseHeaders } from "./crypto";
import { routeFilePath, safePath } from "./publish";
import { signDirectUpload, type SignedUpload } from "./r2-signed";

// The file path after /shares/{id}/uploads/{prepare|complete}/.
function uploadPath(c: AppContext): string | null {
  const raw = routeFilePath(c.req.url, 4);
  if (raw === null || raw.length > 512) return null;
  const path = safePath(raw);
  return path && !RESERVED_FILE(path) ? path : null;
}

export async function createUpload(c: AppContext): Promise<Response> {
  if (!(await c.env.PUBLISH_LIMITER.limit({ key: `upload:${clientIp(c.req.raw)}` })).success) {
    return c.json({ error: "rate limit exceeded — slow down and retry shortly" }, 429);
  }
  const owner = await requireOwner(c);
  if (owner instanceof Response) return owner;
  if (!encryptionConfigured(c.env)) return c.json({ error: new EncryptionUnavailableError().message }, 503);
  const id = sanitizeSiteId(c.req.param("id"));
  if (!id) return c.json({ error: "invalid share id" }, 400);
  const path = uploadPath(c);
  if (!path) return c.json({ error: "valid file path required" }, 400);
  const body = await readJson(c);
  if (!body) return c.json({ error: "JSON body required" }, 400);
  const bytes = body.bytes;
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0) {
    return c.json({ error: "bytes must be a positive integer" }, 400);
  }
  // Optional: without it the file is served with the type of its extension.
  const contentType = body.contentType;
  if (contentType !== undefined && (typeof contentType !== "string" || contentType.length > 120 ||
      !/^[\w.+-]+\/[\w.+-]+(?:\s*;\s*[\w.+-]+=[\w.+-]+)*$/.test(contentType))) {
    return c.json({ error: "contentType must be a MIME type" }, 400);
  }

  const limits = LIMITS[owner.user.plan];
  if (bytes > MAX_FILE_BYTES) return c.json({ error: `file is ${bytes} bytes; max is ${MAX_FILE_BYTES}` }, 413);
  const fileKey = siteFileKey(owner.username, id, path);
  const [otherUsage, current] = await Promise.all([
    userUsage(c.env.SITES, owner.username, id),
    c.env.SITES.head(fileKey),
  ]);
  const now = Date.now();
  let upload: SignedUpload | undefined;
  let refusal: Response | undefined;
  let key: string | null = null;
  const meta = await updateMeta(c.env.SITES, owner.username, id, async existing => {
    // A new share is created encrypted, under a key minted here.
    const minted = existing ? null : generateAccessKey();
    const meta: SiteMeta = existing ? await claimLegacy(c.env, id, existing, owner.secret) : {
      generation: 0, createdAt: now, lastDeployAt: now, bytes: 0, fileCount: 0, public: false,
      ...await keyFields(c.env, id, owner.secret, minted!, minted!, false),
    };
    key = minted ?? await ownerAccessKey(c.env, id, meta, owner.secret);
    // The upload replaces whatever is at `path`: a committed file or an earlier
    // reservation for the same path.
    const pending = { ...meta.pending };
    const replacesFile = !!current && !pending[path];
    delete pending[path];
    const shareBytes = shareUsage({ ...meta, pending }) - (replacesFile ? current.size : 0) + bytes;
    const files = meta.fileCount + Object.keys(pending).length + (replacesFile ? 0 : 1);
    if (files > MAX_FILES) {
      refusal = c.json({ error: `too many files; max is ${MAX_FILES}` }, 413);
      return null;
    }
    if (shareBytes > limits.perUser - otherUsage) {
      refusal = c.json({ error: `account storage exceeded (plan ${owner.user.plan})` }, 413);
      return null;
    }
    pending[path] = { bytes, expiresAt: now + UPLOAD_EXPIRY_MS };
    const next = { ...meta, pending };
    if (new TextEncoder().encode(JSON.stringify(next)).length > MAX_RECORD_BYTES) {
      refusal = c.json({ error: "too many uploads pending on this share; complete them before reserving more" }, 413);
      return null;
    }
    try {
      // A share from before encryption takes the file in clear, like the rest of it.
      const ssecKey = isEncrypted(meta) ? await fileSsec(await sealedFor(c.env, id, meta, key), fileKey) : null;
      upload = await signDirectUpload(c.env, fileKey, {
        bytes, contentType: contentType?.toLowerCase(), expiresIn: UPLOAD_URL_TTL_SECONDS, sse: ssecKey ? sseHeaders(ssecKey) : undefined,
      });
    } catch (error) {
      refusal = c.json({ error: error instanceof Error ? error.message : "direct R2 uploads are not configured" }, 503);
      return null;
    }
    return next;
  });
  if (!meta || !upload) return refusal!;
  return c.json({
    uploadUrl: upload.url,
    uploadHeaders: upload.headers,
    uploadExpiresIn: upload.expiresIn,
    url: shareUrl(siteHost(owner.username, id, c.env.APEX_HOST), meta.public ? null : key),
  });
}

export async function completeUpload(c: AppContext): Promise<Response> {
  const share = await ownedShare(c);
  if (share instanceof Response) return share;
  const { owner, id, meta } = share;
  const path = uploadPath(c);
  const reserved = path ? meta.pending?.[path] : undefined;
  if (!path || !reserved) return c.json({ error: "no pending upload at that path" }, 404);

  // One LIST both finds the upload and recounts the tree.
  const key = siteFileKey(owner.username, id, path);
  const listed = await listAll(c.env.SITES, sitePrefix(owner.username, id));
  const object = listed.find(o => o.key === key);
  if (!object) return c.json({ error: "upload not found in R2 — PUT the file before completing" }, 409);
  // Each write starts from the record as it is now: a publish or another upload
  // may have committed since this request read it.
  const without = (current: SiteMeta) => {
    const pending = { ...current.pending };
    delete pending[path];
    return pending;
  };
  if (object.size !== reserved.bytes) {
    await c.env.SITES.delete(key);
    await updateMeta(c.env.SITES, owner.username, id, current => current && { ...current, pending: without(current) });
    return c.json({ error: `uploaded size is ${object.size}; expected ${reserved.bytes}; object deleted` }, 400);
  }
  // The signature already holds R2 to the key it was signed with; this catches
  // an object that reached the path any other way.
  const shareKey = await ownerAccessKey(c.env, id, meta, owner.secret);
  const ssecKey = isEncrypted(meta) ? await fileSsec(await sealedFor(c.env, id, meta, shareKey), key) : null;
  if (ssecKey && object.ssecKeyMd5 !== undefined && object.ssecKeyMd5 !== keyMd5(ssecKey)) {
    await c.env.SITES.delete(key);
    await updateMeta(c.env.SITES, owner.username, id, current => current && { ...current, pending: without(current) });
    return c.json({ error: "the file was not uploaded with the headers it was signed with; object deleted" }, 400);
  }

  const next = await updateMeta(c.env.SITES, owner.username, id, current => {
    if (!current) return null;
    const pending = without(current);
    const files = committedFiles(listed, owner.username, id, { ...current, pending });
    const next: SiteMeta = {
      ...current,
      pending,
      generation: current.generation + 1,
      lastDeployAt: Date.now(),
      bytes: files.reduce((n, o) => n + o.size, 0),
      fileCount: files.length,
    };
    if (!Object.keys(pending).length) delete next.pending;
    return next;
  });
  if (!next) return c.json({ error: "share not found" }, 404);
  const url = shareUrl(siteHost(owner.username, id, c.env.APEX_HOST), next.public ? null : await ownerAccessKey(c.env, id, next, owner.secret));
  return c.json({ url, id, path, bytes: next.bytes, fileCount: next.fileCount });
}
