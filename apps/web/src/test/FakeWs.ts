import type { WsEvent } from "@arb/shared";
import { WsClient } from "../lib/ws";

/** In-memory WsClient: records subscriptions and lets a test push server events. */
export class FakeWs extends WsClient {
  private readonly handlers = new Map<string, Set<(e: WsEvent) => void>>();
  constructor() {
    super("ws://test/ws");
  }
  override start(): void {
    this.status = "open";
  }
  override stop(): void {}
  override subscribe(channel: string, handler: (e: WsEvent) => void): () => void {
    let set = this.handlers.get(channel);
    if (!set) this.handlers.set(channel, (set = new Set()));
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  }
  channels(): string[] {
    return [...this.handlers.entries()].filter(([, s]) => s.size > 0).map(([c]) => c);
  }
  emit(channel: string, event: string, data: unknown): void {
    for (const h of this.handlers.get(channel) ?? []) h({ channel, event, data, ts: new Date().toISOString() });
  }
}
