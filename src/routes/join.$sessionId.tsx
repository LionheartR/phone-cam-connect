import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Camera,
  Flashlight,
  Loader2,
  Mic,
  MicOff,
  PowerOff,
  RefreshCcw,
  SwitchCamera,
} from "lucide-react";

import { getCameraSession, setSessionStatus } from "@/lib/camera-session";
import { createSignalChannel, ICE_SERVERS, type SignalEvent } from "@/lib/signaling";

export const Route = createFileRoute("/join/$sessionId")({
  head: () => ({
    meta: [
      { title: "Stream this phone's camera — PhoneCam" },
      {
        name: "description",
        content:
          "Allow camera access to send this phone's video to the paired computer. Switch lenses, toggle the torch and pick a resolution.",
      },
      { property: "og:title", content: "Stream this phone's camera — PhoneCam" },
      {
        property: "og:description",
        content: "Allow camera access to send this phone's video to the paired computer.",
      },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: PhoneCamera,
});

type Phase = "checking" | "expired" | "ready" | "starting" | "streaming" | "stopped" | "error";

const RESOLUTIONS = [
  { label: "480p", width: 854, height: 480 },
  { label: "720p", width: 1280, height: 720 },
  { label: "1080p", width: 1920, height: 1080 },
] as const;

type ResolutionLabel = (typeof RESOLUTIONS)[number]["label"];

type TorchConstraint = MediaTrackConstraintSet & { torch?: boolean };

function PhoneCamera() {
  const { sessionId } = Route.useParams();

  const [phase, setPhase] = useState<Phase>("checking");
  const [error, setError] = useState<string | null>(null);
  const [facing, setFacing] = useState<"environment" | "user">("environment");
  const [resolution, setResolution] = useState<ResolutionLabel>("720p");
  const [micOn, setMicOn] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const sendRef = useRef<((event: SignalEvent) => void) | null>(null);
  const videoSenderRef = useRef<RTCRtpSender | null>(null);
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  const closeChannelRef = useRef<(() => void) | null>(null);
  const restartingRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const found = await getCameraSession(sessionId);
        if (cancelled) return;
        setPhase(found ? "ready" : "expired");
      } catch (lookupError) {
        if (cancelled) return;
        // A network failure is not the same as an expired link.
        setError(
          lookupError instanceof Error
            ? lookupError.message
            : "Couldn't reach the pairing service.",
        );
        setPhase("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  const attachStream = useCallback((stream: MediaStream) => {
    streamRef.current = stream;
    if (videoRef.current) {
      videoRef.current.srcObject = stream;
      void videoRef.current.play().catch(() => undefined);
    }
    const track = stream.getVideoTracks()[0];
    const capabilities = track?.getCapabilities?.() as { torch?: boolean } | undefined;
    setTorchSupported(Boolean(capabilities && "torch" in capabilities));
  }, []);

  const requestStream = useCallback(
    async (nextFacing: "environment" | "user", nextResolution: ResolutionLabel, withAudio: boolean) => {
      const preset = RESOLUTIONS.find((item) => item.label === nextResolution) ?? RESOLUTIONS[1];
      return navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: nextFacing },
          width: { ideal: preset.width },
          height: { ideal: preset.height },
        },
        audio: withAudio,
      });
    },
    [],
  );

  const startStreaming = async () => {
    setPhase("starting");
    setError(null);
    try {
      const stream = await requestStream(facing, resolution, true);
      stream.getAudioTracks().forEach((track) => {
        track.enabled = micOn;
      });
      attachStream(stream);

      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      pcRef.current = pc;

      stream.getTracks().forEach((track) => {
        const sender = pc.addTrack(track, stream);
        if (track.kind === "video") videoSenderRef.current = sender;
      });

      pc.onicecandidate = (event) => {
        if (event.candidate) sendRef.current?.({ type: "ice", candidate: event.candidate.toJSON() });
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "connected") {
          setPhase("streaming");
          void setSessionStatus(sessionId, "connected");
        }
        if (pc.connectionState === "disconnected") {
          // Try to heal the link before surfacing an error.
          void (async () => {
            if (restartingRef.current) return;
            restartingRef.current = true;
            try {
              const offer = await pc.createOffer({ iceRestart: true });
              await pc.setLocalDescription(offer);
              sendRef.current?.({ type: "offer", sdp: offer });
            } catch {
              /* ignore */
            } finally {
              restartingRef.current = false;
            }
          })();
        }
        if (pc.connectionState === "failed") {
          setError(
            "Couldn't reach your computer directly. Some networks block peer-to-peer video — try putting both devices on the same Wi-Fi.",
          );
          setPhase("error");
        }
      };

      const handle = async (event: SignalEvent) => {
        if (event.type === "answer") {
          if (pc.signalingState === "have-local-offer") await pc.setRemoteDescription(event.sdp);
          return;
        }

        if (event.type === "restart") {
          // The viewer lost the media path — renegotiate with an ICE restart.
          if (restartingRef.current || pc.signalingState === "closed") return;
          restartingRef.current = true;
          try {
            const restartOffer = await pc.createOffer({ iceRestart: true });
            await pc.setLocalDescription(restartOffer);
            sendRef.current?.({ type: "offer", sdp: restartOffer });
          } catch {
            /* the next restart request will try again */
          } finally {
            restartingRef.current = false;
          }
          return;
        }
        if (event.type === "ice") {
          try {
            await pc.addIceCandidate(event.candidate);
          } catch {
            /* ignore early candidates */
          }
        }
      };

      const { send, ready, close } = createSignalChannel(sessionId, (event) => {
        void handle(event);
      });
      closeChannelRef.current = close;
      sendRef.current = send;
      await ready;

      send({ type: "phone-hello" });
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      send({ type: "offer", sdp: offer });

      // If ICE never completes (blocked network), say so instead of spinning forever.
      window.setTimeout(() => {
        if (pcRef.current === pc && pc.connectionState !== "connected") {
          setError(
            "Still trying to reach your computer. Some networks block direct device-to-device video — putting both devices on the same Wi-Fi usually fixes it.",
          );
        }
      }, 20000);

      const wakeLock = navigator as Navigator & {
        wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
      };
      if (wakeLock.wakeLock) {
        wakeLockRef.current = await wakeLock.wakeLock.request("screen").catch(() => null);
      }
    } catch (startError) {
      const message =
        startError instanceof DOMException && startError.name === "NotAllowedError"
          ? "Camera access was blocked. Allow the camera for this page in your browser settings, then try again."
          : startError instanceof Error
            ? startError.message
            : "Couldn't start the camera.";
      setError(message);
      setPhase("error");
    }
  };

  const swapVideoTrack = useCallback(
    async (nextFacing: "environment" | "user", nextResolution: ResolutionLabel) => {
      const current = streamRef.current;
      if (!current) return;
      try {
        const next = await requestStream(nextFacing, nextResolution, false);
        const nextTrack = next.getVideoTracks()[0];
        if (!nextTrack) return;
        const oldTrack = current.getVideoTracks()[0];
        await videoSenderRef.current?.replaceTrack(nextTrack);
        if (oldTrack) {
          current.removeTrack(oldTrack);
          oldTrack.stop();
        }
        current.addTrack(nextTrack);
        attachStream(current);
        setTorchOn(false);
      } catch {
        setError("This phone couldn't switch to that camera setting.");
      }
    },
    [attachStream, requestStream],
  );

  const stopStreaming = useCallback(() => {
    sendRef.current?.({ type: "bye" });
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    void wakeLockRef.current?.release().catch(() => undefined);
    wakeLockRef.current = null;
    void setSessionStatus(sessionId, "ended");
    setPhase("stopped");
  }, [sessionId]);

  useEffect(() => {
    return () => {
      streamRef.current?.getTracks().forEach((track) => track.stop());
      pcRef.current?.close();
      closeChannelRef.current?.();
    };
  }, [sessionId]);

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn } as TorchConstraint] });
      setTorchOn((value) => !value);
    } catch {
      setTorchSupported(false);
    }
  };

  const toggleMic = () => {
    const next = !micOn;
    streamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = next;
    });
    setMicOn(next);
  };

  if (phase === "checking") {
    return (
      <Shell>
        <p className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Checking the pairing link…
        </p>
      </Shell>
    );
  }

  if (phase === "expired") {
    return (
      <Shell>
        <h1 className="text-xl font-semibold">This pairing link has expired</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Pairing links last 15 minutes. Refresh PhoneCam on your computer to get a new QR code.
        </p>
      </Shell>
    );
  }

  const isLive = phase === "streaming";

  return (
    <main className="min-h-screen bg-background font-sans text-foreground">
      <div className="mx-auto flex min-h-screen max-w-md flex-col px-4 pb-8 pt-6">
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="grid size-8 place-items-center rounded-md bg-primary text-primary-foreground">
              <Camera className="size-4" />
            </span>
            <h1 className="text-base font-semibold">PhoneCam</h1>
          </div>
          <span
            className={`inline-flex items-center gap-2 rounded-full px-3 py-1 font-mono text-[11px] uppercase tracking-[0.16em] ${
              isLive ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"
            }`}
          >
            <span className="size-1.5 rounded-full bg-current" />
            {isLive ? "streaming" : phase === "starting" ? "connecting" : "idle"}
          </span>
        </header>

        <div className="relative mt-5 overflow-hidden rounded-xl border border-border bg-black">
          <video
            ref={videoRef}
            playsInline
            autoPlay
            muted
            className="aspect-[3/4] w-full object-cover"
            style={facing === "user" ? { transform: "scaleX(-1)" } : undefined}
          />
          {!isLive && phase !== "starting" && (
            <div className="absolute inset-0 grid place-items-center p-6 text-center">
              <div>
                <p className="text-base font-medium">
                  {phase === "stopped" ? "Streaming stopped" : "Ready to stream"}
                </p>
                <p className="mt-2 text-sm text-muted-foreground">
                  {phase === "stopped"
                    ? "You can start again any time while the link is valid."
                    : "Tap start, then allow camera and microphone access."}
                </p>
              </div>
            </div>
          )}
          {phase === "starting" && (
            <div className="absolute inset-0 grid place-items-center bg-background/70">
              <Loader2 className="size-6 animate-spin text-primary" />
            </div>
          )}
        </div>

        {error && (
          <p className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground">
            {error}
          </p>
        )}

        <div className="mt-5 space-y-4">
          <div>
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground">
              Resolution
            </p>
            <div className="mt-2 grid grid-cols-3 gap-2">
              {RESOLUTIONS.map((preset) => (
                <button
                  key={preset.label}
                  onClick={() => {
                    setResolution(preset.label);
                    if (streamRef.current) void swapVideoTrack(facing, preset.label);
                  }}
                  className={`rounded-md border py-3 font-mono text-sm transition-colors ${
                    resolution === preset.label
                      ? "border-primary bg-primary/15 text-primary"
                      : "border-border bg-card text-muted-foreground"
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <BigToggle
              label="Flip"
              active={facing === "user"}
              onClick={() => {
                const next = facing === "environment" ? "user" : "environment";
                setFacing(next);
                if (streamRef.current) void swapVideoTrack(next, resolution);
              }}
            >
              <SwitchCamera className="size-5" />
            </BigToggle>
            <BigToggle
              label={torchSupported ? "Torch" : "No torch"}
              active={torchOn}
              disabled={!torchSupported || !isLive}
              onClick={() => void toggleTorch()}
            >
              <Flashlight className="size-5" />
            </BigToggle>
            <BigToggle label={micOn ? "Mic on" : "Mic off"} active={micOn} onClick={toggleMic}>
              {micOn ? <Mic className="size-5" /> : <MicOff className="size-5" />}
            </BigToggle>
          </div>

          {isLive || phase === "starting" ? (
            <button
              onClick={stopStreaming}
              className="flex w-full items-center justify-center gap-2 rounded-md bg-destructive px-4 py-4 text-base font-semibold text-destructive-foreground"
            >
              <PowerOff className="size-5" /> Stop streaming
            </button>
          ) : (
            <button
              onClick={() => void startStreaming()}
              type="button"
              className="flex w-full items-center justify-center gap-2 rounded-md bg-primary px-4 py-4 text-base font-semibold text-primary-foreground disabled:opacity-50"
            >
              {phase === "stopped" ? <RefreshCcw className="size-5" /> : <Camera className="size-5" />}
              {phase === "stopped" ? "Start again" : "Start streaming"}
            </button>
          )}

          <p className="text-center text-xs text-muted-foreground">
            Keep this page open while streaming. Video goes directly to your computer — never through a
            server.
          </p>
        </div>
      </div>
    </main>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="grid min-h-screen place-items-center bg-background px-6 text-center font-sans text-foreground">
      <div className="max-w-sm">{children}</div>
    </main>
  );
}

function BigToggle({
  children,
  label,
  active,
  disabled,
  onClick,
}: {
  children: React.ReactNode;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`flex flex-col items-center gap-1.5 rounded-md border py-4 text-xs transition-colors disabled:opacity-40 ${
        active ? "border-primary bg-primary/15 text-primary" : "border-border bg-card text-muted-foreground"
      }`}
    >
      {children}
      {label}
    </button>
  );
}
