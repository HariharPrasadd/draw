import { DurableObject } from "cloudflare:workers";
import { byteLength, limits, MB, resolveBoard, storageUsed, type Env, type Role, type User } from "./core";

/**
 * One BoardRoom exists per drawing (addressed by the drawing ID). While anyone has the drawing
 * open, the room is the single writer for its scene: clients send changed elements over a
 * WebSocket, the room keeps the newest version of each element, relays accepted changes to
 * everyone else, and writes the scene to D1 shortly after edits stop.
 *
 * The working copy is mirrored into the room's own SQLite storage, so it survives the room being
 * hibernated or evicted between messages. Once everyone has left and the scene is safely in D1,
 * that copy is dropped and D1 is authoritative again.
 */

export const LIVE_PROTOCOL = "draw-live";

/** Who a socket belongs to. Created by the API worker after it has checked access. */
export interface LiveIdentity {
  boardId: string;
  sid: string;
  userId: string | null;
  githubId: number | null;
  sessionHash: string | null;
  login: string | null;
  name: string | null;
  avatarUrl: string | null;
  role: Role;
  shareToken: string | null;
}

interface StoredElement {
  id: string;
  type: string;
  version: number;
  versionNonce: number;
  index?: string | null;
  [key: string]: unknown;
}

// Limits on what one socket may send. A whole 5 MB scene fits in one message, so a client that
// reconnects after editing offline can always catch the room up.
const MAX_MESSAGE_CHARS = 8 * MB;
const MAX_ELEMENT_CHARS = 2 * MB;
const MAX_ELEMENTS_PER_MESSAGE = 20_000;
const MAX_ELEMENTS_PER_BOARD = 50_000;
const MAX_CONNECTIONS = 50;
const MAX_FILE_IDS = 100;
const MAX_SELECTED_IDS = 500;
const FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;
// Token bucket per socket: bursts of 120 messages, sustained 60 per second (pointer moves included).
const BUCKET_CAPACITY = 120;
const BUCKET_REFILL_PER_MS = 60 / 1000;
const FLUSH_DELAY_MS = 1500;
const RETRY_DELAY_MS = 10_000;

export const CLOSE_REVOKED = 4403;
export const CLOSE_GONE = 4404;

function isElement(value: unknown): value is StoredElement {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const element = value as Record<string, unknown>;
  return typeof element.id === "string" && element.id.length > 0 && element.id.length <= 64
    && typeof element.type === "string" && element.type.length <= 32
    && Number.isSafeInteger(element.version) && (element.version as number) >= 0
    && typeof element.versionNonce === "number" && Number.isFinite(element.versionNonce)
    && (element.index === undefined || element.index === null || (typeof element.index === "string" && element.index.length <= 256));
}

/** Excalidraw's reconcile rule, so the room and every client converge on the same winner. */
function incomingWins(current: StoredElement | undefined, incoming: StoredElement) {
  if (!current) return true;
  if (incoming.version !== current.version) return incoming.version > current.version;
  return incoming.versionNonce < current.versionNonce;
}

function byIndex(a: StoredElement, b: StoredElement) {
  const left = a.index ?? "";
  const right = b.index ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
}

export class BoardRoom extends DurableObject<Env> {
  private boardId: string | null = null;
  private elements = new Map<string, StoredElement>();
  private appState: Record<string, unknown> = {};
  private dirty = false;
  private lastError: string | null = null;
  private buckets = new WeakMap<WebSocket, { tokens: number; at: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS elements (id TEXT PRIMARY KEY, json TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const meta = Object.fromEntries(
      sql.exec<{ key: string; value: string }>("SELECT key, value FROM meta").toArray().map((row) => [row.key, row.value]),
    );
    if (meta.boardId) {
      this.boardId = meta.boardId;
      this.appState = JSON.parse(meta.appState ?? "{}");
      this.dirty = meta.dirty === "1";
      for (const row of sql.exec<{ json: string }>("SELECT json FROM elements")) {
        const element = JSON.parse(row.json) as StoredElement;
        this.elements.set(element.id, element);
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/connect") return this.acceptConnection(request);
    if (url.pathname === "/revalidate") {
      await this.revalidate();
      return new Response(null, { status: 204 });
    }
    return new Response("Not found", { status: 404 });
  }

  // -------------------------------------------------------------------------------------------
  // Connections

  private async acceptConnection(request: Request): Promise<Response> {
    const identity = JSON.parse(request.headers.get("X-Live-Identity") ?? "null") as LiveIdentity | null;
    if (!identity || request.headers.get("Upgrade") !== "websocket") return new Response("Bad request", { status: 400 });
    if (this.ctx.getWebSockets().length >= MAX_CONNECTIONS) {
      return new Response("Too many people have this drawing open.", { status: 503 });
    }
    if (!(await this.ensureLoaded(identity.boardId))) return new Response("Drawing not found", { status: 404 });

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(identity);
    server.send(JSON.stringify({
      type: "init",
      you: identity.sid,
      role: identity.role,
      elements: this.sortedElements(),
      appState: this.appState,
      error: this.lastError,
    }));
    this.broadcastPresence();
    return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": LIVE_PROTOCOL } });
  }

  private openSockets(except?: WebSocket) {
    return this.ctx.getWebSockets().filter((socket) => socket !== except && socket.readyState === WebSocket.OPEN);
  }

  private identity(socket: WebSocket) {
    return socket.deserializeAttachment() as LiveIdentity;
  }

  private send(socket: WebSocket, message: unknown) {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // The socket closed between the readyState check and the send; its close handler cleans up.
    }
  }

  private broadcast(message: unknown, except?: WebSocket) {
    const text = JSON.stringify(message);
    for (const socket of this.openSockets(except)) {
      try {
        socket.send(text);
      } catch {
        // See send().
      }
    }
  }

  /**
   * Ends a connection on purpose. The reason is sent as a message first because a close frame's
   * code only reaches the page once the closing handshake completes, which can lag.
   */
  private end(socket: WebSocket, reason: "revoked" | "gone") {
    this.send(socket, { type: "closed", reason });
    try {
      socket.close(reason === "gone" ? CLOSE_GONE : CLOSE_REVOKED, reason === "gone" ? "Drawing deleted" : "Access removed");
    } catch {
      // Already closing.
    }
  }

  private broadcastPresence(except?: WebSocket) {
    const people = this.openSockets(except).map((socket) => {
      const who = this.identity(socket);
      return { sid: who.sid, login: who.login, name: who.name, avatarUrl: who.avatarUrl, role: who.role };
    });
    this.broadcast({ type: "presence", people }, except);
  }

  private allow(socket: WebSocket) {
    const now = Date.now();
    const bucket = this.buckets.get(socket) ?? { tokens: BUCKET_CAPACITY, at: now };
    bucket.tokens = Math.min(BUCKET_CAPACITY, bucket.tokens + (now - bucket.at) * BUCKET_REFILL_PER_MS);
    bucket.at = now;
    this.buckets.set(socket, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || raw.length > MAX_MESSAGE_CHARS) {
      socket.close(1009, "Message too large");
      return;
    }
    if (!this.allow(socket)) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    const who = this.identity(socket);
    const canEdit = who.role === "owner" || who.role === "editor";

    switch (message.type) {
      case "update": {
        if (!canEdit) {
          this.send(socket, { type: "error", message: "You can view this drawing but not edit it." });
          return;
        }
        this.applyUpdate(socket, message);
        return;
      }
      case "pointer": {
        const pointer = message.pointer as Record<string, unknown> | undefined;
        if (!pointer || !Number.isFinite(pointer.x) || !Number.isFinite(pointer.y)) return;
        const tool = pointer.tool === "laser" ? "laser" : "pointer";
        const selected = Array.isArray(message.selected)
          ? message.selected.filter((id): id is string => typeof id === "string" && id.length <= 64).slice(0, MAX_SELECTED_IDS)
          : [];
        this.broadcast({
          type: "pointer",
          sid: who.sid,
          pointer: { x: pointer.x, y: pointer.y, tool },
          button: message.button === "down" ? "down" : "up",
          selected,
        }, socket);
        return;
      }
      case "files": {
        if (!canEdit || !Array.isArray(message.ids)) return;
        const ids = message.ids.filter((id): id is string => typeof id === "string" && FILE_ID.test(id)).slice(0, MAX_FILE_IDS);
        if (ids.length) this.broadcast({ type: "files", ids }, socket);
        return;
      }
      default:
        return;
    }
  }

  private applyUpdate(socket: WebSocket, message: Record<string, unknown>) {
    const incoming = Array.isArray(message.elements) ? message.elements : [];
    if (incoming.length > MAX_ELEMENTS_PER_MESSAGE) {
      this.send(socket, { type: "error", message: "Too many changes in one message." });
      return;
    }
    const accepted: StoredElement[] = [];
    const rows: [string, string][] = [];
    for (const candidate of incoming) {
      if (!isElement(candidate)) continue;
      const current = this.elements.get(candidate.id);
      if (!incomingWins(current, candidate)) continue;
      if (!current && this.elements.size >= MAX_ELEMENTS_PER_BOARD) {
        this.send(socket, { type: "error", message: `A drawing can hold up to ${MAX_ELEMENTS_PER_BOARD.toLocaleString()} elements.` });
        break;
      }
      const serialized = JSON.stringify(candidate);
      if (serialized.length > MAX_ELEMENT_CHARS) continue;
      this.elements.set(candidate.id, candidate);
      accepted.push(candidate);
      rows.push([candidate.id, serialized]);
    }

    let appStateChanged = false;
    const background = (message.appState as Record<string, unknown> | undefined)?.viewBackgroundColor;
    if (typeof background === "string" && background.length <= 64 && background !== this.appState.viewBackgroundColor) {
      this.appState = { ...this.appState, viewBackgroundColor: background };
      appStateChanged = true;
    }

    if (accepted.length || appStateChanged) {
      const sql = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => {
        for (const [id, json] of rows) sql.exec("INSERT OR REPLACE INTO elements (id, json) VALUES (?, ?)", id, json);
        sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('appState', ?), ('dirty', '1')", JSON.stringify(this.appState));
      });
      this.dirty = true;
      void this.scheduleFlush(FLUSH_DELAY_MS);
      this.broadcast({
        type: "update",
        elements: accepted,
        ...(appStateChanged ? { appState: { viewBackgroundColor: this.appState.viewBackgroundColor } } : {}),
      }, socket);
    }
    // Acknowledge even when nothing won, so the sender knows its edit was considered.
    if (typeof message.seq === "number") this.send(socket, { type: "ack", seq: message.seq });
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string) {
    // Finish the closing handshake; otherwise the other side can sit in CLOSING indefinitely.
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // Already fully closed.
    }
    this.broadcastPresence(socket);
    if (this.openSockets(socket).length === 0) await this.scheduleFlush(0);
  }

  async webSocketError(socket: WebSocket) {
    await this.webSocketClose(socket, 1011, "Connection error");
  }

  // -------------------------------------------------------------------------------------------
  // Access changes

  /** Re-checks every connection after sharing settings change; anyone who lost access is disconnected. */
  private async revalidate() {
    const now = new Date().toISOString();
    if (this.boardId) {
      const live = await this.env.EXCALIDRAW_DB.prepare("SELECT 1 FROM boards WHERE id = ? AND deleted_at IS NULL")
        .bind(this.boardId).first();
      if (!live) {
        for (const socket of this.openSockets()) this.end(socket, "gone");
        return;
      }
    }
    for (const socket of this.openSockets()) {
      const who = this.identity(socket);
      let user: User | null = null;
      if (who.userId && who.sessionHash) {
        const row = await this.env.EXCALIDRAW_DB.prepare(
          `SELECT users.id, users.github_id, users.github_login, users.name, users.avatar_url
           FROM sessions JOIN users ON users.id = sessions.user_id
           WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND users.id = ?`,
        ).bind(who.sessionHash, now, who.userId)
          .first<{ id: string; github_id: number; github_login: string; name: string | null; avatar_url: string | null }>();
        if (row) user = { id: row.id, githubId: row.github_id, githubLogin: row.github_login, name: row.name, avatarUrl: row.avatar_url };
      }
      const board = await resolveBoard(this.env, who.boardId, user, who.shareToken);
      if (!board) {
        this.end(socket, "revoked");
        continue;
      }
      if (board.role !== who.role) {
        socket.serializeAttachment({ ...who, role: board.role });
        this.send(socket, { type: "role", role: board.role });
      }
    }
    this.broadcastPresence();
  }

  // -------------------------------------------------------------------------------------------
  // Persistence

  private async ensureLoaded(boardId: string): Promise<boolean> {
    if (this.boardId === boardId) return true;
    const row = await this.env.EXCALIDRAW_DB.prepare(
      "SELECT scene_json FROM boards WHERE id = ? AND deleted_at IS NULL",
    ).bind(boardId).first<{ scene_json: string }>();
    if (!row) return false;
    // Another connection may have loaded the scene while this one waited on D1.
    if (this.boardId === boardId) return true;
    const scene = JSON.parse(row.scene_json) as { elements?: unknown[]; appState?: Record<string, unknown> };
    this.elements = new Map();
    for (const element of scene.elements ?? []) if (isElement(element)) this.elements.set(element.id, element);
    this.appState = { viewBackgroundColor: scene.appState?.viewBackgroundColor ?? "#ffffff" };
    this.boardId = boardId;
    this.dirty = false;
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM elements");
      for (const element of this.elements.values()) {
        sql.exec("INSERT INTO elements (id, json) VALUES (?, ?)", element.id, JSON.stringify(element));
      }
      sql.exec(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('boardId', ?), ('appState', ?), ('dirty', '0')",
        boardId,
        JSON.stringify(this.appState),
      );
    });
    return true;
  }

  private sortedElements() {
    return [...this.elements.values()].sort(byIndex);
  }

  private async scheduleFlush(delay: number) {
    const existing = await this.ctx.storage.getAlarm();
    const at = Date.now() + delay;
    if (existing === null || existing > at) await this.ctx.storage.setAlarm(at);
  }

  async alarm() {
    if (this.dirty && !(await this.flush())) {
      await this.ctx.storage.setAlarm(Date.now() + RETRY_DELAY_MS);
      return;
    }
    // Nobody is here and D1 has everything: drop the working copy so the next visitor starts from D1.
    if (!this.dirty && this.openSockets().length === 0) {
      this.ctx.storage.sql.exec("DELETE FROM elements");
      this.ctx.storage.sql.exec("DELETE FROM meta");
      this.boardId = null;
      this.elements = new Map();
      this.appState = {};
      this.lastError = null;
    }
  }

  /** Writes the scene to D1. Returns false only for failures worth retrying. */
  private async flush(): Promise<boolean> {
    if (!this.boardId) return true;
    const caps = limits(this.env);
    const sceneJson = JSON.stringify({ elements: this.sortedElements(), appState: this.appState });
    const sceneBytes = byteLength(sceneJson);
    try {
      const board = await this.env.EXCALIDRAW_DB.prepare(
        "SELECT owner_id, scene_bytes FROM boards WHERE id = ? AND deleted_at IS NULL",
      ).bind(this.boardId).first<{ owner_id: string; scene_bytes: number }>();
      if (!board) {
        // The drawing was deleted: there is nowhere to save to and nobody should stay connected.
        this.dirty = false;
        for (const socket of this.openSockets()) this.end(socket, "gone");
        return true;
      }
      if (sceneBytes > caps.sceneBytes) {
        this.reportError(`This drawing is over the ${Math.round(caps.sceneBytes / MB)} MB limit, so recent changes are not being saved. Remove something to continue.`);
        return true;
      }
      const used = await storageUsed(this.env, board.owner_id);
      const projected = used - board.scene_bytes + sceneBytes;
      if (projected > caps.storageBytes && projected > used) {
        this.reportError(`The owner's storage is full (${Math.round(caps.storageBytes / MB)} MB), so recent changes are not being saved.`);
        return true;
      }
      await this.env.EXCALIDRAW_DB.prepare(
        "UPDATE boards SET scene_json = ?, scene_bytes = ?, updated_at = ?, scene_version = scene_version + 1 WHERE id = ? AND deleted_at IS NULL",
      ).bind(sceneJson, sceneBytes, new Date().toISOString(), this.boardId).run();
      this.dirty = false;
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('dirty', '0')");
      this.reportError(null);
      this.broadcast({ type: "saved" });
      return true;
    } catch (error) {
      console.error("Board flush failed", error);
      return false;
    }
  }

  private reportError(message: string | null) {
    if (message === this.lastError) return;
    this.lastError = message;
    this.broadcast({ type: "error", message });
  }
}
