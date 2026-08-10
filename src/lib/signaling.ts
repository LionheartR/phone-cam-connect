import { supabase } from "@/integrations/supabase/client";
import type { RealtimeChannel } from "@supabase/supabase-js";

export type SignalEvent =
  | { type: "phone-hello" }
  | { type: "viewer-hello" }
  | { type: "offer"; sdp: RTCSessionDescriptionInit }
  | { type: "answer"; sdp: RTCSessionDescriptionInit }
  | { type: "ice"; candidate: RTCIceCandidateInit }
  | { type: "meta"; label: string }
  | { type: "restart" }
  | { type: "bye" };

export const ICE_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  { urls: ["stun:stun.cloudflare.com:3478"] },
  { urls: ["stun:global.stun.twilio.com:3478"] },
];

const EVENT_NAME = "signal";
const MAX_ATTEMPTS = 6;

export type SignalStatus = "connecting" | "open" | "retrying" | "failed";

export type SignalChannelHandle = {
  channel: RealtimeChannel;
  send: (event: SignalEvent) => void;
  ready: Promise<void>;
  close: () => void;
};

/**
 * Thin wrapper around a Realtime broadcast channel used purely to exchange
 * WebRTC SDP/ICE payloads. No media ever goes through the server.
 *
 * The channel self-heals: if the socket drops or the initial subscribe fails
 * (flaky Wi-Fi, sleeping laptop, captive portal), it re-subscribes with
 * exponential backoff instead of dead-ending the pairing flow. Events sent
 * while offline are queued and flushed once the channel is open again.
 */
export function createSignalChannel(
  sessionId: string,
  onEvent: (event: SignalEvent) => void,
  onStatus?: (status: SignalStatus) => void,
): SignalChannelHandle {
  let channel: RealtimeChannel | null = null;
  let attempts = 0;
  let closed = false;
  let open = false;
  let retryTimer: number | undefined;
  const queue: SignalEvent[] = [];

  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let readySettled = false;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const flush = () => {
    if (!channel || !open) return;
    while (queue.length) {
      const event = queue.shift()!;
      void channel.send({ type: "broadcast", event: EVENT_NAME, payload: event });
    }
  };

  const scheduleRetry = () => {
    if (closed) return;
    if (attempts >= MAX_ATTEMPTS) {
      onStatus?.("failed");
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error("Could not reach the pairing service."));
      }
      return;
    }
    onStatus?.("retrying");
    const delay = Math.min(500 * 2 ** attempts, 8000);
    retryTimer = window.setTimeout(connect, delay);
  };

  function connect() {
    if (closed) return;
    attempts += 1;
    open = false;

    // Realtime channels cannot be re-subscribed after an error — build a new one.
    if (channel) void supabase.removeChannel(channel);

    const next = supabase.channel(`camera:${sessionId}:${attempts}`, {
      config: { broadcast: { self: false, ack: false } },
    });
    channel = next;

    next.on("broadcast", { event: EVENT_NAME }, (message) => {
      const payload = (message as { payload?: SignalEvent }).payload;
      if (payload && typeof payload.type === "string") onEvent(payload);
    });

    onStatus?.(attempts === 1 ? "connecting" : "retrying");

    next.subscribe((status) => {
      if (closed) return;
      if (status === "SUBSCRIBED") {
        open = true;
        attempts = 0;
        onStatus?.("open");
        if (!readySettled) {
          readySettled = true;
          resolveReady();
        }
        flush();
        return;
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        open = false;
        scheduleRetry();
      }
    });
  }

  connect();

  const send = (event: SignalEvent) => {
    if (channel && open) {
      void channel.send({ type: "broadcast", event: EVENT_NAME, payload: event });
      return;
    }
    queue.push(event);
  };

  const close = () => {
    closed = true;
    if (retryTimer) window.clearTimeout(retryTimer);
    if (channel) void supabase.removeChannel(channel);
    channel = null;
  };

  // `ready` is surfaced to callers; swallow the rejection when nobody awaits it.
  void ready.catch(() => undefined);

  return { channel: channel as RealtimeChannel, send, ready, close };
}
