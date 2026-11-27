import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { BoardRole } from "./types";

export type LiveStatus = "connecting" | "live" | "offline" | "closed";
export type LiveCloseReason = "revoked" | "gone";

export interface LivePerson {
  sid: string;
  login: string | null;
  name: string | null;
  avatarUrl: string | null;
  role: BoardRole;
}

export interface LivePointer {
  x: number;
  y: number;
  tool: "pointer" | "laser";
}

export interface LiveHandlers {
  onInit: (message: { you: string; role: BoardRole; elements: ExcalidrawElement[]; appState: { viewBackgroundColor?: string }; error: string | null }) => void;
  onUpdate: (elements: ExcalidrawElement[], appState?: { viewBackgroundColor?: string }) => void;
  onPresence: (people: LivePerson[]) => void;
  onPointer: (sid: string, pointer: LivePointer, button: "up" | "down", selected: string[]) => void;
  onFiles: (ids: string[]) => void;
  onRole: (role: BoardRole) => void;
  onServerError: (message: string | null) => void;
  onStatus: (status: LiveStatus) => void;
  onPendingChange: (pending: number) => void;
  onClosed: (reason: LiveCloseReason) => void;
}

const PROTOCOL = "draw-live";
// Close codes the room uses when access ends; reconnecting would only be refused again.
const CLOSE_REVOKED = 4403;
const CLOSE_GONE = 4404;
// Keep each message well under the room's 8 MB cap even for drawings full of freehand strokes.
const CHUNK_CHARS = 1024 * 1024;
const MAX_BACKOFF_MS = 15_000;

/**
 * One WebSocket to a drawing's room, reconnecting with backoff. Element updates are only sent
 * while connected; after a reconnect the hook compares against the room's copy and resends
 * whatever the room is missing, so nothing has to be queued here.
 */
export class LiveConnection {
  private socket: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private retryTimer: number | null = null;
  private seq = 0;
  private unacked = new Set<number>();

  constructor(
    private readonly boardId: string,
    private readonly shareToken: string | undefined,
    private readonly handlers: LiveHandlers,
  ) {}

  get isOpen() {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  get pending() {
    return this.unacked.size;
  }

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) window.clearTimeout(this.retryTimer);
    this.socket?.close(1000, "Closed");
    this.socket = null;
  }

  private open() {
    if (this.stopped) return;
    this.handlers.onStatus("connecting");
    const url = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/api/boards/${this.boardId}/live`;
    const protocols = this.shareToken ? [PROTOCOL, `share.${this.shareToken}`] : [PROTOCOL];
    const socket = new WebSocket(url, protocols);
    this.socket = socket;

    socket.addEventListener("open", () => {
      this.attempt = 0;
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      this.handle(message);
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.setUnacked(() => this.unacked.clear());
      if (event.code === CLOSE_REVOKED || event.code === CLOSE_GONE) {
        this.finish(event.code === CLOSE_GONE ? "gone" : "revoked");
        return;
      }
      if (this.stopped) return;
      this.handlers.onStatus("offline");
      const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** this.attempt) * (0.75 + Math.random() * 0.5);
      this.attempt += 1;
      this.retryTimer = window.setTimeout(() => this.open(), delay);
    });
  }

  /** The room ended this connection on purpose; reconnecting would only be refused. */
  private finish(reason: LiveCloseReason) {
    if (this.stopped) return;
    this.stopped = true;
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, "Closed");
    this.setUnacked(() => this.unacked.clear());
    this.handlers.onStatus("closed");
    this.handlers.onClosed(reason);
  }

  private handle(message: Record<string, unknown>) {
    switch (message.type) {
      case "closed":
        this.finish(message.reason === "gone" ? "gone" : "revoked");
        return;
      case "init":
        this.handlers.onStatus("live");
        this.handlers.onInit(message as unknown as Parameters<LiveHandlers["onInit"]>[0]);
        return;
      case "update":
        this.handlers.onUpdate(message.elements as ExcalidrawElement[], message.appState as { viewBackgroundColor?: string } | undefined);
        return;
      case "presence":
        this.handlers.onPresence(message.people as LivePerson[]);
        return;
      case "pointer":
        this.handlers.onPointer(message.sid as string, message.pointer as LivePointer, message.button as "up" | "down", message.selected as string[]);
        return;
      case "files":
        this.handlers.onFiles(message.ids as string[]);
        return;
      case "role":
        this.handlers.onRole(message.role as BoardRole);
        return;
      case "ack":
        this.setUnacked(() => this.unacked.delete(message.seq as number));
        return;
      case "error":
        this.handlers.onServerError((message.message as string | null) ?? null);
        return;
      default:
        return;
    }
  }

  private setUnacked(change: () => void) {
    const before = this.unacked.size;
    change();
    if (this.unacked.size !== before) this.handlers.onPendingChange(this.unacked.size);
  }

  private sendRaw(message: unknown) {
    if (!this.isOpen) return false;
    this.socket!.send(JSON.stringify(message));
    return true;
  }

  /** Sends changed elements, split into chunks. Returns false when offline (nothing was sent). */
  sendElements(elements: readonly ExcalidrawElement[], appState?: { viewBackgroundColor: string }) {
    if (!this.isOpen) return false;
    let chunk: ExcalidrawElement[] = [];
    let size = 0;
    const flush = (withAppState: boolean) => {
      if (!chunk.length && !withAppState) return;
      const seq = ++this.seq;
      this.setUnacked(() => this.unacked.add(seq));
      this.sendRaw({ type: "update", seq, elements: chunk, ...(withAppState && appState ? { appState } : {}) });
      chunk = [];
      size = 0;
    };
    for (const element of elements) {
      const elementSize = JSON.stringify(element).length;
      if (size + elementSize > CHUNK_CHARS && chunk.length) flush(false);
      chunk.push(element);
      size += elementSize;
    }
    flush(Boolean(appState));
    return true;
  }

  sendPointer(pointer: LivePointer, button: "up" | "down", selected: string[]) {
    this.sendRaw({ type: "pointer", pointer, button, selected });
  }

  sendFiles(ids: string[]) {
    this.sendRaw({ type: "files", ids });
  }
}
