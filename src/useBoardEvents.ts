import { useEffect, useRef } from "react";

const PROTOCOL = "draw-events";
const PING_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;
// Several changes often land together (e.g. invite + role); refetch once.
const DEBOUNCE_MS = 250;

/**
 * Listens for "your drawing list changed" pushes from the server and calls `onChange`, so drawings
 * shared, unshared, renamed or deleted elsewhere show up without a reload. Also fires after a
 * reconnect, since pushes sent while disconnected are not replayed.
 */
export function useBoardEvents(onChange: () => void) {
  const callback = useRef(onChange);
  callback.current = onChange;

  useEffect(() => {
    let socket: WebSocket | null = null;
    let stopped = false;
    let attempt = 0;
    let connectedBefore = false;
    let retryTimer: number | undefined;
    let pingTimer: number | undefined;
    let debounceTimer: number | undefined;

    const changed = () => {
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => callback.current(), DEBOUNCE_MS);
    };

    const connect = () => {
      if (stopped) return;
      const url = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/api/events`;
      const current = new WebSocket(url, PROTOCOL);
      socket = current;
      current.addEventListener("open", () => {
        attempt = 0;
        if (connectedBefore) changed();
        connectedBefore = true;
        // Keeps proxies from dropping an idle connection; answered without waking the server object.
        pingTimer = window.setInterval(() => current.readyState === WebSocket.OPEN && current.send("ping"), PING_MS);
      });
      current.addEventListener("message", (event) => {
        if (event.data === "pong") return;
        changed();
      });
      current.addEventListener("close", () => {
        window.clearInterval(pingTimer);
        if (stopped || socket !== current) return;
        socket = null;
        const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
        attempt += 1;
        retryTimer = window.setTimeout(connect, delay);
      });
    };

    connect();
    return () => {
      stopped = true;
      window.clearTimeout(retryTimer);
      window.clearTimeout(debounceTimer);
      window.clearInterval(pingTimer);
      socket?.close(1000, "Closed");
    };
  }, []);
}
