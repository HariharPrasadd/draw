import { DurableObject } from "cloudflare:workers";
import type { Env } from "./core";

/**
 * One UserChannel per GitHub account (addressed as `gh:<github id>`), holding a WebSocket for each
 * of that person's open tabs. The API pokes it whenever something in their drawing list changes
 * (shared with them, unshared, renamed, deleted), and the tabs refetch the list.
 *
 * Messages carry no drawing data, only "your list changed": the tab re-reads it with its own
 * session, so a stale socket can never reveal anything. Sockets use the hibernation API, so idle
 * tabs cost nothing.
 */

export const EVENTS_PROTOCOL = "draw-events";
const MAX_TABS = 20;

export class UserChannel extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalive pings are answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/connect") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Bad request", { status: 400 });
      const open = this.ctx.getWebSockets();
      // Drop the oldest tab rather than refusing the newest one.
      if (open.length >= MAX_TABS) open[0].close(1008, "Too many tabs");
      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": EVENTS_PROTOCOL } });
    }

    if (url.pathname === "/notify" && request.method === "POST") {
      const message = JSON.stringify({ type: "boards" });
      for (const socket of this.ctx.getWebSockets()) {
        try {
          socket.send(message);
        } catch {
          // Closing; its close handler cleans up.
        }
      }
      return new Response(null, { status: 204 });
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage() {
    // Clients send nothing but keepalive pings, which the auto-response already answered.
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string) {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // Already closed.
    }
  }

  async webSocketError(socket: WebSocket) {
    await this.webSocketClose(socket, 1011, "Connection error");
  }
}
