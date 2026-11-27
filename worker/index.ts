import {
  byteLength,
  limits,
  MB,
  resolveBoard,
  storageUsed,
  timingSafeEqual,
  type AccessibleBoard,
  type Env,
  type LinkAccess,
  type Role,
  type User,
} from "./core";
import { EVENTS_PROTOCOL, UserChannel } from "./channel";
import { BoardRoom, LIVE_PROTOCOL, type LiveIdentity } from "./room";

// The module's exports are what the Workers runtime loads: the fetch handler and the Durable Object classes.
export { BoardRoom, UserChannel };

interface BoardRow {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
}

interface StoredFileRow {
  file_id: string;
  object_key: string;
}

interface GitHubUser {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string | null;
  type?: string;
}

// `__Host-` cookies must be Secure, host-only and Path=/, so sibling subdomains of
// hariharprasad.com cannot plant or overwrite them.
const SESSION_COOKIE = "__Host-draw_session";
const OAUTH_COOKIE = "__Host-draw_oauth";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const OAUTH_TTL_SECONDS = 10 * 60;
const CALLBACK_PATH = "/api/auth/github/callback";
const USER_AGENT = "draw-hariharprasad-com";
const MAX_MEMBERS_PER_BOARD = 50;
const SHARE_TOKEN = /^[A-Za-z0-9_-]{32}$/;
const BOARD_ID = "([a-f0-9-]{36})";
// GitHub usernames: alphanumerics and single inner hyphens, at most 39 characters.
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const encoder = new TextEncoder();
class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

function noContent(headers: HeadersInit = {}): Response {
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store", ...headers } });
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function parseCookies(request: Request): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name) cookies.set(name, value.join("="));
  }
  return cookies;
}

function cookie(name: string, value: string, maxAge: number): string {
  // Lax rather than Strict: the OAuth callback is a top-level navigation coming from github.com,
  // and Strict would withhold the state cookie on exactly that request.
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function randomToken(byteLength = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

async function sha256(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(value));
}

async function sha256Hex(value: string): Promise<string> {
  return [...new Uint8Array(await sha256(value))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Reads a JSON body while refusing anything over `maxBytes` before it is parsed. */
async function readJson<T>(request: Request, maxBytes: number): Promise<T> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > maxBytes) throw new HttpError(413, "This request is too large.");
  const text = await request.text();
  if (byteLength(text) > maxBytes) throw new HttpError(413, "This request is too large.");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, "The request body is not valid JSON.");
  }
}

function boardSummary(row: BoardRow) {
  return { id: row.id, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at };
}

function publicBoard(board: AccessibleBoard) {
  return {
    id: board.id,
    name: board.name,
    createdAt: board.createdAt,
    updatedAt: board.updatedAt,
    role: board.role,
    ownerLogin: board.ownerLogin,
  };
}

function libraryKey(userId: string): string {
  return `users/${userId}/library.json`;
}

// ---------------------------------------------------------------------------
// Sessions

async function createSession(env: Env, userId: string): Promise<string> {
  const token = randomToken();
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);
  await env.EXCALIDRAW_DB.batch([
    // Opportunistic cleanup keeps the table from growing without a scheduled job.
    env.EXCALIDRAW_DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now.toISOString()),
    env.EXCALIDRAW_DB.prepare(
      "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    ).bind(await sha256Hex(token), userId, now.toISOString(), expires.toISOString()),
  ]);
  return token;
}

async function sessionHash(request: Request): Promise<string | null> {
  const token = parseCookies(request).get(SESSION_COOKIE);
  return token && token.length <= 128 ? sha256Hex(token) : null;
}

async function getSessionUser(request: Request, env: Env): Promise<User | null> {
  const token = parseCookies(request).get(SESSION_COOKIE);
  if (!token || token.length > 128) return null;
  const row = await env.EXCALIDRAW_DB.prepare(
    `SELECT users.id, users.github_id, users.github_login, users.name, users.avatar_url
     FROM sessions JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = ? AND sessions.expires_at > ?`,
  ).bind(await sha256Hex(token), new Date().toISOString())
    .first<{ id: string; github_id: number; github_login: string; name: string | null; avatar_url: string | null }>();
  return row
    ? { id: row.id, githubId: row.github_id, githubLogin: row.github_login, name: row.name, avatarUrl: row.avatar_url }
    : null;
}

// ---------------------------------------------------------------------------
// GitHub OAuth (authorization code flow with state and PKCE)

/** Only share-link pages are valid post-sign-in destinations, which rules out open redirects. */
function safeReturnPath(value: string | null | undefined): string {
  return value && /^\/s\/[A-Za-z0-9_-]{32}$/.test(value) ? value : "/";
}

async function startGitHubSignIn(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const origin = url.origin;
  const next = safeReturnPath(url.searchParams.get("next"));
  const state = randomToken();
  const verifier = randomToken(48);
  const challenge = base64Url(await sha256(verifier));
  const authorize = new URL("https://github.com/login/oauth/authorize");
  authorize.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: `${origin}${CALLBACK_PATH}`,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    // No scopes: the public profile is all sign-in needs, so the token can do nothing else.
    scope: "",
    allow_signup: "true",
  }).toString();
  return redirect(authorize.toString(), [cookie(OAUTH_COOKIE, `${state}.${verifier}.${next}`, OAUTH_TTL_SECONDS)]);
}

async function finishGitHubSignIn(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const clearOAuth = cookie(OAUTH_COOKIE, "", 0);
  const fail = (reason: string) => redirect(`/?auth_error=${reason}`, [clearOAuth]);

  if (url.searchParams.get("error")) return fail("denied");
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  const [expectedState, verifier, next] = (parseCookies(request).get(OAUTH_COOKIE) ?? "").split(".");
  if (!code || !returnedState || !expectedState || !verifier || !timingSafeEqual(returnedState, expectedState)) {
    return fail("state");
  }

  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${url.origin}${CALLBACK_PATH}`,
      code_verifier: verifier,
    }),
  });
  const tokenData = (await tokenResponse.json().catch(() => null)) as { access_token?: string } | null;
  if (!tokenResponse.ok || !tokenData?.access_token) return fail("github");

  const profileResponse = await fetch("https://api.github.com/user", {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${tokenData.access_token}`,
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  // The GitHub token is used only for this one profile lookup and is never stored.
  const profile = (await profileResponse.json().catch(() => null)) as GitHubUser | null;
  if (!profileResponse.ok || !profile || typeof profile.id !== "number" || typeof profile.login !== "string") {
    return fail("github");
  }

  const now = new Date().toISOString();
  const existing = await env.EXCALIDRAW_DB.prepare("SELECT id FROM users WHERE github_id = ?")
    .bind(profile.id).first<{ id: string }>();
  let userId: string;
  if (existing) {
    userId = existing.id;
    await env.EXCALIDRAW_DB.prepare(
      "UPDATE users SET github_login = ?, name = ?, avatar_url = ?, last_login_at = ? WHERE id = ?",
    ).bind(profile.login, profile.name, profile.avatar_url, now, userId).run();
  } else {
    if (env.SIGNUPS_OPEN === "false") return fail("signups_closed");
    userId = crypto.randomUUID();
    await env.EXCALIDRAW_DB.prepare(
      "INSERT INTO users (id, github_id, github_login, name, avatar_url, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(userId, profile.id, profile.login, profile.name, profile.avatar_url, now, now).run();
  }

  const session = await createSession(env, userId);
  return redirect(safeReturnPath(next), [clearOAuth, cookie(SESSION_COOKIE, session, SESSION_TTL_SECONDS)]);
}

const FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function shareTokenFrom(request: Request): string | null {
  const token = request.headers.get("X-Share-Token");
  return token && SHARE_TOKEN.test(token) ? token : null;
}

async function requireOwnedBoard(env: Env, boardId: string, user: User): Promise<void> {
  const owned = await env.EXCALIDRAW_DB.prepare(
    "SELECT 1 FROM boards WHERE id = ? AND owner_id = ? AND deleted_at IS NULL",
  ).bind(boardId, user.id).first();
  if (!owned) throw new HttpError(404, "Drawing not found.");
}

async function sharingState(env: Env, boardId: string) {
  const board = await env.EXCALIDRAW_DB.prepare(
    "SELECT link_access, link_token FROM boards WHERE id = ?",
  ).bind(boardId).first<{ link_access: LinkAccess; link_token: string | null }>();
  const members = await env.EXCALIDRAW_DB.prepare(
    `SELECT board_members.github_id, COALESCE(users.github_login, board_members.github_login) AS github_login,
            users.name, users.avatar_url, board_members.role, users.id IS NOT NULL AS has_account
     FROM board_members LEFT JOIN users ON users.github_id = board_members.github_id
     WHERE board_members.board_id = ? ORDER BY board_members.created_at`,
  ).bind(boardId).all<{
    github_id: number;
    github_login: string;
    name: string | null;
    avatar_url: string | null;
    role: "viewer" | "editor";
    has_account: number;
  }>();
  return {
    linkAccess: board?.link_access ?? "none",
    linkToken: board?.link_access === "none" ? null : board?.link_token ?? null,
    members: members.results.map((member) => ({
      githubId: member.github_id,
      githubLogin: member.github_login,
      name: member.name,
      avatarUrl: member.avatar_url,
      role: member.role,
      hasAccount: Boolean(member.has_account),
    })),
  };
}

/** Finds a GitHub account by username: people who already use the app first, then GitHub itself. */
async function findGitHubAccount(env: Env, login: string): Promise<{ id: number; login: string }> {
  const known = await env.EXCALIDRAW_DB.prepare(
    "SELECT github_id, github_login FROM users WHERE github_login = ? COLLATE NOCASE",
  ).bind(login).first<{ github_id: number; github_login: string }>();
  if (known) return { id: known.github_id, login: known.github_login };

  const response = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": USER_AGENT, "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (response.status === 404) throw new HttpError(404, `There is no GitHub user called “${login}”.`);
  if (!response.ok) throw new HttpError(502, "GitHub could not be reached to look up that user. Try again in a few minutes.");
  const profile = (await response.json().catch(() => null)) as GitHubUser | null;
  if (!profile || typeof profile.id !== "number" || typeof profile.login !== "string") {
    throw new HttpError(502, "GitHub returned an unexpected response.");
  }
  if (profile.type && profile.type !== "User") throw new HttpError(400, "Drawings can only be shared with people, not organizations.");
  return { id: profile.id, login: profile.login };
}

function parseRole(value: unknown): "viewer" | "editor" {
  if (value === "viewer" || value === "editor") return value;
  throw new HttpError(400, "Role must be viewer or editor.");
}

// ---------------------------------------------------------------------------
// API

async function getScene(env: Env, board: AccessibleBoard): Promise<Response> {
  const scene = await env.EXCALIDRAW_DB.prepare(
    "SELECT scene_json, scene_version FROM boards WHERE id = ?",
  ).bind(board.id).first<{ scene_json: string; scene_version: number }>();
  if (!scene) throw new HttpError(404, "Drawing not found.");
  const rows = await env.EXCALIDRAW_DB.prepare(
    "SELECT file_id, object_key FROM board_files WHERE board_id = ?",
  ).bind(board.id).all<StoredFileRow>();
  const fileEntries = await Promise.all(rows.results.map(async (row) => {
    const object = await env.EXCALIDRAW_FILES.get(row.object_key);
    return object ? [row.file_id, await object.json()] as const : null;
  }));
  return json({
    data: {
      ...JSON.parse(scene.scene_json),
      files: Object.fromEntries(fileEntries.filter(Boolean) as [string, unknown][]),
      version: scene.scene_version,
    },
  });
}

/** Stores images for a drawing. Scenes themselves are saved by the drawing's BoardRoom. */
async function storeFiles(request: Request, env: Env, board: AccessibleBoard): Promise<Response> {
  const caps = limits(env);
  const body = await readJson<{ files?: Record<string, unknown> }>(request, caps.storageBytes);
  const files = body.files && typeof body.files === "object" && !Array.isArray(body.files) ? body.files : null;
  if (!files) return json({ error: "Invalid file data." }, 400);

  // Excalidraw file IDs are content hashes, so a file already stored for this board never changes.
  const known = new Set((await env.EXCALIDRAW_DB.prepare(
    "SELECT file_id FROM board_files WHERE board_id = ?",
  ).bind(board.id).all<{ file_id: string }>()).results.map((row) => row.file_id));
  const newFiles: { fileId: string; serialized: string; bytes: number }[] = [];
  for (const [fileId, file] of Object.entries(files)) {
    if (!FILE_ID.test(fileId) || !file || typeof file !== "object") return json({ error: "Invalid file data." }, 400);
    if (known.has(fileId)) continue;
    const serialized = JSON.stringify(file);
    newFiles.push({ fileId, serialized, bytes: byteLength(serialized) });
  }
  if (newFiles.length === 0) return json({ data: { stored: Object.keys(files) } });

  // Everything stored for a drawing counts against its owner, whoever adds it.
  const used = await storageUsed(env, board.ownerId);
  const added = newFiles.reduce((sum, file) => sum + file.bytes, 0);
  if (used + added > caps.storageBytes) {
    const whose = board.role === "owner" ? "your" : `${board.ownerLogin}'s`;
    return json({ error: `Storage limit reached for ${whose} account (${Math.round(caps.storageBytes / MB)} MB). Delete images or drawings to free space.` }, 413);
  }

  const now = new Date().toISOString();
  await Promise.all(newFiles.map((file) => env.EXCALIDRAW_FILES.put(`${board.id}/${file.fileId}.json`, file.serialized, {
    httpMetadata: { contentType: "application/json" },
  })));
  await env.EXCALIDRAW_DB.batch(newFiles.map((file) => env.EXCALIDRAW_DB.prepare(
    "INSERT INTO board_files (board_id, file_id, object_key, size_bytes, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(board_id, file_id) DO UPDATE SET object_key = excluded.object_key, size_bytes = excluded.size_bytes, updated_at = excluded.updated_at",
  ).bind(board.id, file.fileId, `${board.id}/${file.fileId}.json`, file.bytes, now)));
  return json({ data: { stored: Object.keys(files) } });
}

async function readFiles(env: Env, board: AccessibleBoard, ids: string[]): Promise<Response> {
  if (ids.length === 0 || ids.length > 100 || !ids.every((id) => FILE_ID.test(id))) {
    return json({ error: "Invalid file IDs." }, 400);
  }
  const rows = await env.EXCALIDRAW_DB.prepare(
    `SELECT file_id, object_key FROM board_files WHERE board_id = ? AND file_id IN (${ids.map(() => "?").join(", ")})`,
  ).bind(board.id, ...ids).all<StoredFileRow>();
  const entries = await Promise.all(rows.results.map(async (row) => {
    const object = await env.EXCALIDRAW_FILES.get(row.object_key);
    return object ? [row.file_id, await object.json()] as const : null;
  }));
  return json({ data: Object.fromEntries(entries.filter(Boolean) as [string, unknown][]) });
}

/** Tells a drawing's room to re-check everyone connected, after sharing or the drawing itself changed. */
async function notifyRoom(env: Env, boardId: string) {
  try {
    await env.BOARD_ROOMS.get(env.BOARD_ROOMS.idFromName(boardId)).fetch("https://room/revalidate", { method: "POST" });
  } catch (error) {
    // Access was already changed in D1; a failed nudge only delays disconnecting someone until they reconnect.
    console.error("Room revalidation failed", error);
  }
}

/** Tells each person's open tabs that their drawing list changed, so it updates without a reload. */
async function notifyPeople(env: Env, githubIds: number[]) {
  await Promise.all([...new Set(githubIds)].map(async (githubId) => {
    try {
      await env.USER_CHANNELS.get(env.USER_CHANNELS.idFromName(`gh:${githubId}`)).fetch("https://channel/notify", { method: "POST" });
    } catch (error) {
      // Only a convenience: the list is still correct on the next load.
      console.error("User notification failed", error);
    }
  }));
}

/** The owner and everyone invited to a drawing, by GitHub ID. */
async function boardAudience(env: Env, boardId: string): Promise<number[]> {
  const rows = await env.EXCALIDRAW_DB.prepare(
    `SELECT users.github_id FROM boards JOIN users ON users.id = boards.owner_id WHERE boards.id = ?1
     UNION SELECT github_id FROM board_members WHERE board_id = ?1`,
  ).bind(boardId).all<{ github_id: number }>();
  return rows.results.map((row) => row.github_id);
}

function openEventStream(request: Request, env: Env, user: User): Promise<Response> | Response {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "Expected a WebSocket." }, 426);
  // Same cross-site WebSocket protection as live drawings.
  if (request.headers.get("Origin") !== new URL(request.url).origin) return json({ error: "Cross-site request rejected." }, 403);
  const protocols = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((value) => value.trim());
  if (!protocols.includes(EVENTS_PROTOCOL)) return json({ error: "Unsupported protocol." }, 400);
  return env.USER_CHANNELS.get(env.USER_CHANNELS.idFromName(`gh:${user.githubId}`)).fetch("https://channel/connect", {
    headers: { Upgrade: "websocket" },
  });
}

async function openLiveConnection(request: Request, env: Env, boardId: string, user: User | null): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "Expected a WebSocket." }, 426);
  // Browsers attach cookies to WebSocket handshakes from any site and CORS does not apply,
  // so checking the origin is what stops other sites from opening a socket as the user.
  if (request.headers.get("Origin") !== new URL(request.url).origin) return json({ error: "Cross-site request rejected." }, 403);
  // Browsers cannot set headers on WebSockets, so a share token rides along as a subprotocol.
  const protocols = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((value) => value.trim());
  if (!protocols.includes(LIVE_PROTOCOL)) return json({ error: "Unsupported protocol." }, 400);
  const shareToken = protocols
    .filter((value) => value.startsWith("share."))
    .map((value) => value.slice("share.".length))
    .find((token) => SHARE_TOKEN.test(token)) ?? null;

  const board = await resolveBoard(env, boardId, user, shareToken);
  if (!board) return json({ error: "Drawing not found." }, 404);
  const identity: LiveIdentity = {
    boardId,
    sid: crypto.randomUUID(),
    userId: user?.id ?? null,
    githubId: user?.githubId ?? null,
    sessionHash: user ? await sessionHash(request) : null,
    login: user?.githubLogin ?? null,
    name: user?.name ?? null,
    avatarUrl: user?.avatarUrl ?? null,
    role: board.role,
    shareToken,
  };
  // A fresh request carries only what the worker vouches for; nothing from the client reaches the room.
  return env.BOARD_ROOMS.get(env.BOARD_ROOMS.idFromName(boardId)).fetch("https://room/connect", {
    headers: { Upgrade: "websocket", "X-Live-Identity": JSON.stringify(identity) },
  });
}

async function routeApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.slice(4);
  const method = request.method;
  const caps = limits(env);

  if (path === "/auth/github" && method === "GET") return startGitHubSignIn(request, env);
  if (path === "/auth/github/callback" && method === "GET") return finishGitHubSignIn(request, env);

  // Every state-changing request must come from this app's own origin. Together with SameSite
  // cookies this blocks cross-site request forgery even from sibling subdomains.
  if (method !== "GET" && method !== "HEAD") {
    if (request.headers.get("Origin") !== url.origin) return json({ error: "Cross-site request rejected." }, 403);
  }

  if (path === "/auth/logout" && method === "POST") {
    const token = parseCookies(request).get(SESSION_COOKIE);
    if (token) {
      await env.EXCALIDRAW_DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256Hex(token)).run();
    }
    return noContent({ "Set-Cookie": cookie(SESSION_COOKIE, "", 0) });
  }

  const user = await getSessionUser(request, env);

  // Routes that work signed out, for people holding a share link.
  const linkMatch = path.match(/^\/links\/([A-Za-z0-9_-]{32})$/);
  if (linkMatch && method === "GET") {
    const row = await env.EXCALIDRAW_DB.prepare(
      "SELECT id FROM boards WHERE link_token = ? AND link_access != 'none' AND deleted_at IS NULL",
    ).bind(linkMatch[1]).first<{ id: string }>();
    const board = row ? await resolveBoard(env, row.id, user, linkMatch[1]) : null;
    if (!board) return json({ error: "This link is invalid or sharing has been turned off." }, 404);
    return json({ data: { ...publicBoard(board), linkAccess: board.linkAccess } });
  }

  const sceneMatch = path.match(new RegExp(`^/boards/${BOARD_ID}/scene$`, "i"));
  if (sceneMatch && method === "GET") {
    const board = await resolveBoard(env, sceneMatch[1].toLowerCase(), user, shareTokenFrom(request));
    if (!board) return json({ error: "Drawing not found." }, 404);
    return getScene(env, board);
  }

  // Viewers holding a link can watch live without signing in.
  const liveMatch = path.match(new RegExp(`^/boards/${BOARD_ID}/live$`, "i"));
  if (liveMatch && method === "GET") return openLiveConnection(request, env, liveMatch[1].toLowerCase(), user);

  const filesMatch = path.match(new RegExp(`^/boards/${BOARD_ID}/files$`, "i"));
  if (filesMatch && method === "GET") {
    const board = await resolveBoard(env, filesMatch[1].toLowerCase(), user, shareTokenFrom(request));
    if (!board) return json({ error: "Drawing not found." }, 404);
    return readFiles(env, board, (url.searchParams.get("ids") ?? "").split(",").filter(Boolean));
  }

  if (!user) return json({ error: "Authentication required." }, 401);

  if (path === "/events" && method === "GET") return openEventStream(request, env, user);

  if (path === "/me" && method === "GET") {
    return json({ data: user });
  }

  if (path === "/library" && method === "GET") {
    const stored = await env.EXCALIDRAW_FILES.get(libraryKey(user.id));
    return json({ data: stored ? await stored.json() : [] });
  }

  if (path === "/library" && method === "PUT") {
    const body = await readJson<{ items?: unknown[] }>(request, caps.libraryBytes + MB);
    if (!Array.isArray(body.items)) return json({ error: "Invalid library data." }, 400);
    const serialized = JSON.stringify(body.items);
    if (byteLength(serialized) > caps.libraryBytes) {
      return json({ error: `Libraries are limited to ${Math.round(caps.libraryBytes / MB)} MB.` }, 413);
    }
    await env.EXCALIDRAW_FILES.put(libraryKey(user.id), serialized, {
      httpMetadata: { contentType: "application/json" },
    });
    return noContent();
  }

  if (path === "/boards" && method === "GET") {
    const [owned, shared] = await Promise.all([
      env.EXCALIDRAW_DB.prepare(
        `SELECT id, name, created_at, updated_at,
                link_access != 'none' OR EXISTS (SELECT 1 FROM board_members WHERE board_id = boards.id) AS is_shared
         FROM boards WHERE owner_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC`,
      ).bind(user.id).all<BoardRow & { is_shared: number }>(),
      env.EXCALIDRAW_DB.prepare(
        `SELECT boards.id, boards.name, boards.created_at, boards.updated_at, board_members.role,
                owners.github_login AS owner_login
         FROM board_members
         JOIN boards ON boards.id = board_members.board_id
         JOIN users AS owners ON owners.id = boards.owner_id
         WHERE board_members.github_id = ? AND boards.owner_id != ? AND boards.deleted_at IS NULL
         ORDER BY boards.updated_at DESC`,
      ).bind(user.githubId, user.id).all<BoardRow & { role: Role; owner_login: string }>(),
    ]);
    return json({
      data: [
        ...owned.results.map((row) => ({
          ...boardSummary(row), role: "owner", ownerLogin: user.githubLogin, isShared: Boolean(row.is_shared),
        })),
        ...shared.results.map((row) => ({ ...boardSummary(row), role: row.role, ownerLogin: row.owner_login })),
      ],
    });
  }

  if (path === "/boards" && method === "POST") {
    const body = await readJson<{ name?: string }>(request, 4096);
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
    if (!name) return json({ error: "A drawing name is required." }, 400);
    const count = await env.EXCALIDRAW_DB.prepare(
      "SELECT COUNT(*) AS total FROM boards WHERE owner_id = ? AND deleted_at IS NULL",
    ).bind(user.id).first<{ total: number }>();
    if ((count?.total ?? 0) >= caps.boards) {
      return json({ error: `You can keep up to ${caps.boards} drawings. Delete one to make room.` }, 403);
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.EXCALIDRAW_DB.prepare(
      "INSERT INTO boards (id, name, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(id, name, user.id, now, now).run();
    await notifyPeople(env, [user.githubId]);
    return json({
      data: { id, name, createdAt: now, updatedAt: now, role: "owner", ownerLogin: user.githubLogin, isShared: false },
    }, 201);
  }

  if (filesMatch && method === "PUT") {
    const board = await resolveBoard(env, filesMatch[1].toLowerCase(), user, shareTokenFrom(request));
    if (!board) return json({ error: "Drawing not found." }, 404);
    if (board.role === "viewer") return json({ error: "You can view this drawing but not edit it." }, 403);
    return storeFiles(request, env, board);
  }

  // Sharing settings are owner-only; for anyone else the drawing does not exist.
  const sharingMatch = path.match(new RegExp(`^/boards/${BOARD_ID}/sharing$`, "i"));
  if (sharingMatch && method === "GET") {
    const id = sharingMatch[1].toLowerCase();
    await requireOwnedBoard(env, id, user);
    return json({ data: await sharingState(env, id) });
  }

  const linkSettingsMatch = path.match(new RegExp(`^/boards/${BOARD_ID}/link$`, "i"));
  if (linkSettingsMatch && method === "PUT") {
    const id = linkSettingsMatch[1].toLowerCase();
    await requireOwnedBoard(env, id, user);
    const body = await readJson<{ access?: unknown; reset?: unknown }>(request, 1024);
    if (body.access !== "none" && body.access !== "view" && body.access !== "edit") {
      return json({ error: "Link access must be none, view or edit." }, 400);
    }
    // A token is kept while the link is off so switching it back on restores the same URL,
    // unless the owner explicitly resets it to invalidate every copy handed out before.
    await env.EXCALIDRAW_DB.prepare(
      `UPDATE boards SET link_access = ?,
         link_token = CASE WHEN ? OR link_token IS NULL THEN ? ELSE link_token END
       WHERE id = ?`,
    ).bind(body.access, body.reset === true ? 1 : 0, randomToken(24), id).run();
    await Promise.all([notifyRoom(env, id), notifyPeople(env, [user.githubId])]);
    return json({ data: await sharingState(env, id) });
  }

  const membersMatch = path.match(new RegExp(`^/boards/${BOARD_ID}/members$`, "i"));
  if (membersMatch && method === "POST") {
    const id = membersMatch[1].toLowerCase();
    await requireOwnedBoard(env, id, user);
    const body = await readJson<{ login?: unknown; role?: unknown }>(request, 1024);
    const login = typeof body.login === "string" ? body.login.trim().replace(/^@/, "") : "";
    if (!GITHUB_LOGIN.test(login)) return json({ error: "Enter a valid GitHub username." }, 400);
    const role = parseRole(body.role);
    const count = await env.EXCALIDRAW_DB.prepare(
      "SELECT COUNT(*) AS total FROM board_members WHERE board_id = ?",
    ).bind(id).first<{ total: number }>();
    if ((count?.total ?? 0) >= MAX_MEMBERS_PER_BOARD) {
      return json({ error: `A drawing can be shared with up to ${MAX_MEMBERS_PER_BOARD} people.` }, 403);
    }
    const account = await findGitHubAccount(env, login);
    if (account.id === user.githubId) return json({ error: "You already own this drawing." }, 400);
    await env.EXCALIDRAW_DB.prepare(
      `INSERT INTO board_members (board_id, github_id, github_login, role, invited_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(board_id, github_id) DO UPDATE SET github_login = excluded.github_login, role = excluded.role`,
    ).bind(id, account.id, account.login, role, user.id, new Date().toISOString()).run();
    await Promise.all([notifyRoom(env, id), notifyPeople(env, [account.id, user.githubId])]);
    return json({ data: await sharingState(env, id) });
  }

  const memberMatch = path.match(new RegExp(`^/boards/${BOARD_ID}/members/(\\d{1,15})$`, "i"));
  if (memberMatch && method === "PATCH") {
    const id = memberMatch[1].toLowerCase();
    await requireOwnedBoard(env, id, user);
    const body = await readJson<{ role?: unknown }>(request, 1024);
    await env.EXCALIDRAW_DB.prepare(
      "UPDATE board_members SET role = ? WHERE board_id = ? AND github_id = ?",
    ).bind(parseRole(body.role), id, Number(memberMatch[2])).run();
    await Promise.all([notifyRoom(env, id), notifyPeople(env, [Number(memberMatch[2])])]);
    return json({ data: await sharingState(env, id) });
  }

  if (memberMatch && method === "DELETE") {
    const id = memberMatch[1].toLowerCase();
    const githubId = Number(memberMatch[2]);
    // People can always remove themselves from a drawing shared with them.
    if (githubId === user.githubId) {
      await env.EXCALIDRAW_DB.prepare("DELETE FROM board_members WHERE board_id = ? AND github_id = ?")
        .bind(id, githubId).run();
      await Promise.all([notifyRoom(env, id), notifyPeople(env, [githubId])]);
      return noContent();
    }
    await requireOwnedBoard(env, id, user);
    await env.EXCALIDRAW_DB.prepare("DELETE FROM board_members WHERE board_id = ? AND github_id = ?")
      .bind(id, githubId).run();
    await Promise.all([notifyRoom(env, id), notifyPeople(env, [githubId, user.githubId])]);
    return json({ data: await sharingState(env, id) });
  }

  const boardMatch = path.match(new RegExp(`^/boards/${BOARD_ID}$`, "i"));
  if (boardMatch && method === "PATCH") {
    const body = await readJson<{ name?: string }>(request, 4096);
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
    if (!name) return json({ error: "A drawing name is required." }, 400);
    const now = new Date().toISOString();
    const result = await env.EXCALIDRAW_DB.prepare(
      "UPDATE boards SET name = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL RETURNING id, name, created_at, updated_at",
    ).bind(name, now, boardMatch[1].toLowerCase(), user.id).first<BoardRow>();
    if (!result) return json({ error: "Drawing not found." }, 404);
    await notifyPeople(env, await boardAudience(env, result.id));
    return json({ data: boardSummary(result) });
  }

  if (boardMatch && method === "DELETE") {
    const id = boardMatch[1].toLowerCase();
    const now = new Date().toISOString();
    const result = await env.EXCALIDRAW_DB.prepare(
      "UPDATE boards SET deleted_at = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL",
    ).bind(now, now, id, user.id).run();
    if (result.meta.changes) await Promise.all([notifyRoom(env, id), boardAudience(env, id).then((ids) => notifyPeople(env, ids))]);
    return noContent();
  }

  return json({ error: "Not found." }, 404);
}

function withSecurityHeaders(response: Response): Response {
  const secured = new Response(response.body, response);
  secured.headers.set("X-Content-Type-Options", "nosniff");
  // Share links carry a secret in the path, so never leak full URLs to other sites.
  secured.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  // Pages must not be framed by other sites (clickjacking).
  secured.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  secured.headers.set("X-Frame-Options", "DENY");
  return secured;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/")) {
        const response = await routeApi(request, env);
        // A 101 carries the WebSocket itself; copying it into a new Response would drop the socket.
        return response.status === 101 ? response : withSecurityHeaders(response);
      }
      return withSecurityHeaders(await env.ASSETS.fetch(request));
    } catch (error) {
      if (error instanceof HttpError) return withSecurityHeaders(json({ error: error.message }, error.status));
      console.error("Unhandled request error", error);
      return withSecurityHeaders(json({ error: "An unexpected error occurred." }, 500));
    }
  },
} satisfies ExportedHandler<Env>;
