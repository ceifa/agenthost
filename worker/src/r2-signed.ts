// SigV4 presigning for direct R2 uploads. The Worker signs control-plane
// requests only; upload bytes travel client → R2 and never cross the Worker.

import { AwsClient } from "aws4fetch";
import type { Env } from "./env";
import { encodePath } from "./ids";

export interface SignedUpload {
  url: string;
  headers: Record<string, string>;
  expiresIn: number;
}

function credentials(env: Env): AwsClient {
  if (!env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    throw new Error("direct R2 uploads are not configured");
  }
  return new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: "s3",
    region: "auto",
  });
}

function objectUrl(env: Env, key: string): URL {
  if (!env.R2_ACCOUNT_ID || !env.R2_BUCKET_NAME) {
    throw new Error("direct R2 uploads are not configured");
  }
  const path = `/${encodeURIComponent(env.R2_BUCKET_NAME)}/${encodePath(key)}`;
  const url = new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com${path}`);
  // URL parsing drops "." segments; signing that path would send the bytes to another key.
  if (url.pathname !== path) throw new Error(`key does not survive as a URL path: ${key}`);
  return url;
}

// `sse`: the SSE-C headers of an encrypted share. They are signed, so R2
// refuses the upload unless it carries exactly that key.
export async function signDirectUpload(
  env: Env,
  key: string,
  opts: { bytes: number; contentType?: string; expiresIn: number; sse?: Record<string, string> },
): Promise<SignedUpload> {
  const headers: Record<string, string> = { "content-length": String(opts.bytes), ...opts.sse };
  if (opts.contentType) headers["content-type"] = opts.contentType;
  const url = objectUrl(env, key);
  url.searchParams.set("X-Amz-Expires", String(opts.expiresIn));
  const signed = await credentials(env).sign(url, {
    method: "PUT",
    headers,
    aws: { signQuery: true, allHeaders: true },
  });
  return { url: signed.url, headers, expiresIn: opts.expiresIn };
}

// Whether this instance holds S3 credentials, which presigned uploads and
// server-side copies need.
export const s3Configured = (env: Env) => !!(env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_ACCOUNT_ID && env.R2_BUCKET_NAME);

// R2's CopyObject: the bytes never leave R2, so a 5 GB file costs one
// request. `headers` carry the SSE-C keys of the source and the destination.
export async function copyObject(env: Env, source: string, dest: string, headers: Record<string, string>): Promise<void> {
  const res = await credentials(env).fetch(objectUrl(env, dest), {
    method: "PUT",
    headers: {
      "x-amz-copy-source": `/${encodeURIComponent(env.R2_BUCKET_NAME!)}/${encodePath(source)}`,
      "x-amz-metadata-directive": "COPY",
      ...headers,
    },
  });
  if (!res.ok) throw new Error(`copy of ${source} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  await res.body?.cancel();
}
