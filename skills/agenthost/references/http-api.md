# agenthost HTTP API

Paths are relative to `https://agenthost.page/`. Every call sends `Authorization: Bearer <ownerToken>`, except a `PUT` meant to create a new account. JSON bodies need no `Content-Type`.

`{path}` is a file's path inside the share, percent-encoded (`a%20b.png`). No call takes a file name anywhere else.

## Shares

| Call | Does |
|---|---|
| `PUT /shares/{id}` | Publish a tar or one `.md`/`.html` as the whole share. |
| `PUT /shares/{id}/files/{path}` | Write the body as one file at `path`, keeping the other files. |
| `GET /shares` | List your shares (`?cursor=` pages past 1000). |
| `GET /shares/{id}` | One share, including its `url`. |
| `PATCH /shares/{id}` | `{"public": true}` drops the access gate; `false` restores it. |
| `POST /shares/{id}/key` | New access key. **Every link handed out before stops working**; the share turns private. |
| `DELETE /shares/{id}` | Delete the share and all its files. |
| `DELETE /shares/{id}/files/{path}` | Delete one file. |
| `POST /shares/{id}/uploads/prepare/{path}` | Reserve a large-file upload. |
| `POST /shares/{id}/uploads/complete/{path}` | Commit it. |
| `PATCH /account` | `{"email": "you@example.com"}` sets a recovery/abuse contact. `{"username": "acme"}` renames the account (paid plans). |

`id` is lowercased and reduced to `[a-z0-9_-]`, at most 32 characters: anything else, a dot included, becomes `-` (`report.md` is `report-md`). The response's `id` is the one to reuse.

### Publishing

`PUT /shares/{id}` replaces every file; `?mode=merge` keeps the ones the body doesn't carry. A tar (gzipped or not) is a folder. Anything else must be one document: Markdown is stored as `README.md`, HTML as `index.html`. `.DS_Store`, `._*` and directory entries are skipped.

`PUT /shares/{id}/files/{path}` stores the body as is, a tar included; the extension sets the served type. `_gen` is reserved. Files are served with the type of their extension.

Both answer:

```jsonc
{
  "url": "https://cleverotter4f2-myblog.agenthost.page/?k=<key>", // give THIS to a human
  "id": "myblog",
  "username": "cleverotter4f2",
  "fileCount": 12,
  "bytes": 48213,
  "ownerToken": "<only when this call created the account>"
}
```

`GET`, `PATCH` and `POST …/key` answer with `{ id, url, public, bytes, fileCount, createdAt, lastDeployAt }`. A public share's `url` carries no key.

### Uploads

1. `POST /shares/{id}/uploads/prepare/media/demo.mp4` with `{"bytes": <exact size>}`. An optional `"contentType"` overrides the type of the extension; the `PUT` must then send it as `content-type`. Returns `uploadUrl`, `uploadHeaders`, `uploadExpiresIn` and the share's `url`.
2. `PUT` the file to `uploadUrl` within `uploadExpiresIn` seconds, sending every header in `uploadHeaders`. They are signed: storage refuses the file without them. The three `x-amz-server-side-encryption-customer-*` ones encrypt it under a key that opens this one file only.
3. `POST /shares/{id}/uploads/complete/media/demo.mp4`, no body. Returns `{ url, id, path, bytes, fileCount }`.

The reserved bytes count against the account until completed. A size mismatch deletes the upload; one never completed is discarded after a day. A `PUT` that replaces the share leaves uploads in flight alone.

### Renaming the account

`PATCH /account` with `{"username": "acme"}` (2–30 lowercase letters and digits, paid plans) moves every share to `https://acme-{id}.agenthost.page/` and answers `{ username, ownerToken }`: from then on the token is `acme.<secret>`, and links to the old addresses stop working. Their keys stay the same.

## Encryption

Every file is stored encrypted under a key derived from the share's access key, which only its links carry, and a secret only the server holds. The server keeps neither the access key nor any key that opens the files: `GET /shares/{id}` gets the link back by opening a copy of the key sealed for your owner token. **Lose the owner token and the links, and nobody can open the share again.** A public share keeps its key in its record while it is public.

## Reading a share

- A share lives at `https://{username}-{id}.agenthost.page/`, the root of its own subdomain: `/css/app.css` and `./css/app.css` both resolve.
- `/` serves `index.html`, else the Markdown home, else a preview of the single file or a list of all of them.
- `?download` on any file saves it with its name. `?raw` on a `.md` shows the source.
- Open pages poll for changes and reload. Opt out with `<meta name="agenthost-live" content="off">`.
- Every response is `noindex`.

## Errors

JSON `{ "error": "<message>" }`:

| Status | Cause |
|---|---|
| 400 | Empty or unrecognized body, unsafe path, link in the tar, bad `id`, `mode` or JSON. |
| 401 | Missing or malformed `Authorization`. |
| 403 | Wrong owner token, a suspended account, deleting a share that was taken down, or renaming on the free plan. |
| 404 | No such share, file or pending upload. |
| 409 | Completing an upload whose file never arrived, a username taken, or two publishes creating the same share at once (publish again). |
| 413 | Out of account storage, over 1000 files, a file over 5 GB, or too many uploads pending on one share. |
| 429 | Rate limited. Back off and retry. |
| 503 | This server has large-file uploads or encryption switched off. |

## Limits

| | Free | Paid |
|---|---|---|
| Storage, across all shares | 500 MB | 1 TB |
| Retention | 15 days without a visit | 1 year without a visit |

Any plan: up to 1000 files per share and 5 GB per file. A single file sent without `Content-Length` is capped at 32 MB.

Paid plans and custom usernames are enabled by the operator, not self-serve.
