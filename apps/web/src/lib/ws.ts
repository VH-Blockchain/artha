import { WsEventSchema, type WsEvent } from "@arb/shared";

/**
 * WebSocket client (P5.13 protocol, P6.5): one socket for the app, reconnect with exponential backoff
 * (0.5 s → 30 s, jittered), automatic resubscribe of every channel after reconnecting, a ping every 25 s,
 * and a fresh connection whenever the access token changes (private channels need the JWT).
 */
type Handler = (e: WsEvent) => void;

export type WsStatus = "connecting" | "open" | "closed";

export class WsClient {
  private socket: WebSocket | null = null;
  private readonly subs = new Map<string, Set<Handler>>();
  private readonly statusListeners = new Set<(s: WsStatus) => void>();
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private token: string | null = null;
  private stopped = false;
  status: WsStatus = "closed";

  constructor(private readonly url: string) {}

  private setStatus(s: WsStatus) {
    this.status = s;
    for (const l of this.statusListeners) l(s);
  }

  onStatus(l: (s: WsStatus) => void): () => void {
    this.statusListeners.add(l);
    return () => this.statusListeners.delete(l);
  }

  start(token: string | null): void {
    this.stopped = false;
    if (token === this.token && this.socket) return;
    this.token = token;
    this.reconnectNow();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.socket?.close(1000);
    this.socket = null;
    this.setStatus("closed");
  }

  private clearTimers() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.retryTimer = null;
    this.pingTimer = null;
  }

  private reconnectNow() {
    this.clearTimers();
    const old = this.socket;
    this.socket = null;
    old?.close(1000);
    this.connect();
  }

  private connect() {
    if (this.stopped) return;
    this.setStatus("connecting");
    const url = this.token ? `${this.url}?access_token=${encodeURIComponent(this.token)}` : this.url;
    const ws = new WebSocket(url);
    this.socket = ws;
    ws.addEventListener("open", () => {
      this.attempt = 0;
      this.setStatus("open");
      const channels = [...this.subs.keys()];
      if (channels.length) ws.send(JSON.stringify({ op: "subscribe", channels }));
      this.pingTimer = setInterval(() => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ op: "ping" })), 25_000);
    });
    ws.addEventListener("message", (m) => {
      let data: unknown;
      try {
        data = JSON.parse(String(m.data));
      } catch {
        return;
      }
      const parsed = WsEventSchema.safeParse(data);
      if (!parsed.success) return;
      for (const h of this.subs.get(parsed.data.channel) ?? []) h(parsed.data);
    });
    ws.addEventListener("close", (ev) => {
      if (this.socket !== ws) return; // replaced on purpose
      this.clearTimers();
      this.setStatus("closed");
      if (this.stopped) return;
      if (ev.code === 4401) this.token = null; // token rejected: fall back to public channels
      const delay = Math.min(30_000, 500 * 2 ** this.attempt++) * (0.75 + Math.random() * 0.5);
      this.retryTimer = setTimeout(() => this.connect(), delay);
    });
  }

  subscribe(channel: string, handler: Handler): () => void {
    let set = this.subs.get(channel);
    if (!set) {
      this.subs.set(channel, (set = new Set()));
      if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ op: "subscribe", channel }));
    }
    set.add(handler);
    return () => {
      set.delete(handler);
      if (!set.size) {
        this.subs.delete(channel);
        if (this.socket?.readyState === WebSocket.OPEN)
          this.socket.send(JSON.stringify({ op: "unsubscribe", channel }));
      }
    };
  }
}

export function defaultWsUrl(): string {
  const api = import.meta.env.VITE_API_URL;
  if (api) return `${api.replace(/^http/, "ws").replace(/\/$/, "")}/ws`;
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
}
