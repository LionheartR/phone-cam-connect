import { supabase } from "@/integrations/supabase/client";
import type { RealtimeChannel } from "@supabase/supabase-js";

export type SignalEvent =
  | { type: "phone-hello" }
  | { type: "viewer-hello" }
  | { type: "offer"; sdp: RTCSessionDescriptionInit }
  | { type: "answer"; sdp: RTCSessionDescriptionInit }
  | { type: "ice"; candidate: RTCIceCandidateInit }
  | { type: "meta"; label: string }
  | { type: "bye" };

export const ICE_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  { urls: ["stun:stun.cloudflare.com:3478"] },
];

const EVENT_NAME = "signal";

/**
 * Thin wrapper around a Realtime broadcast channel used purely to exchange
 * WebRTC SDP/ICE payloads. No media ever goes through the server.
 */
export function createSignalChannel(
  sessionId: string,
  onEvent: (event: SignalEvent) => void,
): { channel: RealtimeChannel; send: (event: SignalEvent) => void; ready: Promise<void> } {
  const channel = supabase.channel(`camera:${sessionId}`, {
    config: { broadcast: { self: false, ack: false } },
  });

  channel.on("broadcast", { event: EVENT_NAME }, (message) => {
    const payload = (message as { payload?: SignalEvent }).payload;
    if (payload && typeof payload.type === "string") onEvent(payload);
  });

  const ready = new Promise<void>((resolve, reject) => {
    channel.subscribe((status) => {
      if (status === "SUBSCRIBED") resolve();
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        reject(new Error("Could not reach the pairing service."));
      }
    });
  });

  const send = (event: SignalEvent) => {
    void channel.send({ type: "broadcast", event: EVENT_NAME, payload: event });
  };

  return { channel, send, ready };
}
