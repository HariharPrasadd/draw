# Drawings

A self-hosted Excalidraw workspace for `draw.hariharprasad.com` with live collaboration. One Cloudflare Worker serves the React client (as static assets) and the API, a Durable Object per drawing runs live editing, drawings, accounts and sharing live in D1, and embedded images and each person's library live in R2.

`mermaid` is pinned to 11.12.x on purpose: `@excalidraw/mermaid-to-excalidraw` 2.x looks up rendered SVG nodes by ID, and mermaid 11.13+ prefixes those IDs, which silently turns ER, class and state diagrams into flat images.

## Keyboard shortcuts

On top of Excalidraw's own (press `?` in the editor):

| Shortcut | Action |
|---|---|
| `⌘\` / `Ctrl+\` | Show or hide the drawings sidebar |
| `⌘⇧\` / `Ctrl+Shift+\` | Show or hide the top bar |
| `⌘⌃M` / `Ctrl+Alt+M` | Insert or edit a Mermaid diagram (`⌘⇧M` / `Ctrl+Shift+M` also works where the browser allows it) |

Hovering (or keyboard-focusing) the matching buttons shows the shortcut.

## Accounts

Anyone can sign in with GitHub; each account sees only its own drawings and library, plus drawings shared with it. Sessions are random tokens stored hashed in D1 (30 days, revoked on sign-out). Settings live under `vars` in `wrangler.jsonc`:

- `SIGNUPS_OPEN`: set to `"false"` to stop new accounts while existing users can still sign in.
- `MAX_BOARDS_PER_USER`, `MAX_SCENE_BYTES`, `MAX_STORAGE_BYTES_PER_USER`, `MAX_LIBRARY_BYTES`: per-user limits. Storage counts drawings and embedded images, including trashed drawings.

## Sharing

The owner of a drawing controls sharing from the Share button:

- **People**: add a GitHub username as viewer or editor. Invites are stored by numeric GitHub ID, so they work before the person has ever signed in (it appears under "Shared with me" on their first sign-in) and survive username changes. Unknown usernames are resolved through GitHub's public API.
- **Link**: off, view-only, or "view; signed-in people can edit". Anonymous visitors only ever get view access. The link is `/s/<token>` with a random 192-bit token; resetting it revokes every copy handed out.

Only the owner can rename, delete or change sharing. Everything stored for a drawing counts against the owner's storage limit.

## Live editing

Every open drawing connects over a WebSocket (`/api/boards/:id/live`) to a `BoardRoom` Durable Object (`worker/room.ts`), one per drawing:

- **Sync**: clients send only elements whose `version` moved past what the room has. The room keeps the winner per element using Excalidraw's reconcile rule (higher version wins; on a tie, the lower `versionNonce`), relays accepted changes to everyone else, and acknowledges each batch. Clients merge incoming changes with `reconcileElements`.
- **Saving**: the room is the only writer of a drawing's scene. It mirrors its working copy into its own SQLite storage (so nothing is lost if it is evicted) and writes the scene to D1 about 1.5 s after edits stop, enforcing the scene-size and storage limits. Once everyone leaves and D1 is up to date, the working copy is dropped.
- **Images** are uploaded over HTTP (`PUT /api/boards/:id/files`, editors only) and announced over the socket; others fetch them with `GET /api/boards/:id/files?ids=…`.
- **Presence**: cursors, laser pointer, selections and avatars use Excalidraw's built-in collaborator UI. Anonymous link viewers appear as "Guest".
- **Offline**: the client reconnects with backoff; after reconnecting it compares against the room's copy and sends whatever the room is missing.
- **Security**: the handshake requires this site's `Origin` (blocks cross-site WebSocket hijacking), a valid session or share token (sent as a `share.<token>` subprotocol because browsers cannot set headers on WebSockets), and the worker passes the room only an identity it has verified. Viewers cannot send edits. Messages are size-capped (8 MB) and rate-limited (60/s sustained per connection), elements are shape-checked, and a drawing holds at most 50 connections and 50,000 elements. Changing sharing, removing someone or deleting the drawing makes the room re-check every connection immediately; anyone who lost access (including after signing out) is disconnected, and role changes apply live.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars   # add GITHUB_CLIENT_SECRET to sign in locally
npm run db:migrate:local
npm run preview                  # builds, then serves the Worker at http://localhost:8799
```

Local GitHub sign-in needs `http://localhost:8799/api/auth/github/callback` to be accepted by the OAuth app.

## Deployment

```bash
npm run db:migrate:remote   # whenever migrations/ has something new
npm run deploy              # builds the client and deploys the Worker
```

`GITHUB_CLIENT_SECRET` is a Worker secret: `npx wrangler secret put GITHUB_CLIENT_SECRET`. The GitHub OAuth app's callback URL is `https://draw.hariharprasad.com/api/auth/github/callback`.

The custom domain is attached through `routes` in `wrangler.jsonc` (`{ "pattern": "draw.hariharprasad.com", "custom_domain": true }`), which requires `hariharprasad.com` to be a zone on Cloudflare. `workers.dev` and preview URLs are disabled because sign-in only works on the real domain.

D1 point-in-time recovery (`wrangler d1 time-travel`) and periodic exports should be used for backups.
