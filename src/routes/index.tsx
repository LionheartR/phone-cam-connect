import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Camera,
  CircleDot,
  Copy,
  Expand,
  FlipHorizontal2,
  Info,
  Loader2,
  RefreshCw,
  Square,
  Volume2,
  VolumeX,
  Download,
  X,
} from "lucide-react";

import { QrCode } from "@/components/qr-code";
import { createCameraSession, setSessionStatus, type CameraSession } from "@/lib/camera-session";
import {
  createSignalChannel,
  ICE_SERVERS,
  type SignalEvent,
  type SignalStatus,
} from "@/lib/signaling";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "PhoneCam — Use Your Phone as a Wireless Camera" },
      {
        name: "description",
        content:
          "Scan the QR code with your phone and stream its camera to this screen. Snapshot, record, switch lenses and toggle the torch.",
      },
      { property: "og:title", content: "PhoneCam — Use Your Phone as a Wireless Camera" },
      {
        property: "og:description",
        content: "Pair by QR code and stream your phone camera to your computer in seconds.",
      },
    ],
  }),
  component: Viewer,
});

type Phase = "starting" | "waiting" | "connecting" | "reconnecting" | "live" | "error";

const MAX_ICE_RESTARTS = 4;

type Shot = { id: string; url: string; at: string };

function formatClock(totalSeconds: number) {
  const m = Math.floor(totalSeconds / 60)
    .toString()
    .padStart(2, "0");
  const s = Math.floor(totalSeconds % 60)
    .toString()
    .padStart(2, "0");
  return `${m}:${s}`;
}

function Viewer() {
  const [session, setSession] = useState<CameraSession | null>(null);
  const [phase, setPhase] = useState<Phase>("starting");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [muted, setMuted] = useState(true);
  const [mirrored, setMirrored] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [readout, setReadout] = useState({ width: 0, height: 0, fps: 0, rtt: 0 });
  const [shots, setShots] = useState<Shot[]>([]);
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [clips, setClips] = useState<Shot[]>([]);

  const videoRef = useRef<HTMLVideoElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sendRef = useRef<((event: SignalEvent) => void) | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const [joinUrl, setJoinUrl] = useState("");
  const [linkStatus, setLinkStatus] = useState<SignalStatus>("connecting");
  const restartAttemptsRef = useRef(0);
  const restartTimerRef = useRef<number | undefined>(undefined);

  const closePeer = useCallback(() => {
    pcRef.current?.close();
    pcRef.current = null;
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  const requestRestart = useCallback(() => {
    if (restartTimerRef.current) return;
    if (restartAttemptsRef.current >= MAX_ICE_RESTARTS) {
      closePeer();
      setError(
        "The video link kept dropping and couldn't be re-established. Some networks block peer-to-peer video — try both devices on the same Wi-Fi.",
      );
      setPhase("error");
      return;
    }
    restartAttemptsRef.current += 1;
    setPhase((current) => (current === "error" ? current : "reconnecting"));
    // Ask the phone (the offerer) for a fresh offer with an ICE restart.
    sendRef.current?.({ type: "restart" });
    restartTimerRef.current = window.setTimeout(() => {
      restartTimerRef.current = undefined;
      const pc = pcRef.current;
      if (pc && pc.connectionState !== "connected") requestRestart();
    }, 6000);
  }, [closePeer]);

  const ensurePeer = useCallback(() => {
    if (pcRef.current) return pcRef.current;

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    pc.ontrack = (event) => {
      const [stream] = event.streams;
      if (!stream) return;
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        void videoRef.current.play().catch(() => undefined);
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) sendRef.current?.({ type: "ice", candidate: event.candidate.toJSON() });
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === "connected") {
        restartAttemptsRef.current = 0;
        if (restartTimerRef.current) {
          window.clearTimeout(restartTimerRef.current);
          restartTimerRef.current = undefined;
        }
        setPhase("live");
      }
      // A dropped or failed link is usually recoverable with an ICE restart,
      // so try that before giving up on the session.
      if (state === "disconnected" || state === "failed") requestRestart();
      if (state === "closed") {
        setPhase((current) => (current === "error" ? current : "waiting"));
      }
    };

    pcRef.current = pc;
    return pc;
  }, [requestRestart]);

  // Create the pairing session and listen for the phone.
  useEffect(() => {
    let cancelled = false;
    let cleanupChannel: (() => void) | undefined;

    const boot = async () => {
      try {
        const created = await createCameraSession();
        if (cancelled) return;
        setSession(created);
        setJoinUrl(`${window.location.origin}/join/${created.id}`);
        setPhase("waiting");

        const handle = async (event: SignalEvent) => {
          if (event.type === "phone-hello") {
            sendRef.current?.({ type: "viewer-hello" });
            return;
          }
          if (event.type === "offer") {
            const pc = ensurePeer();
            setPhase((current) => (current === "live" ? current : "connecting"));
            await pc.setRemoteDescription(event.sdp);
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendRef.current?.({ type: "answer", sdp: answer });
            return;
          }
          if (event.type === "ice") {
            try {
              await pcRef.current?.addIceCandidate(event.candidate);
            } catch {
              /* candidate arrived before the description — safe to ignore */
            }
            return;
          }
          if (event.type === "bye") {
            closePeer();
            setPhase("waiting");
          }
        };

        const { send, ready, close } = createSignalChannel(
          created.id,
          (event) => {
            void handle(event);
          },
          (status) => {
            if (cancelled) return;
            setLinkStatus(status);
            if (status === "failed") {
              setError("Couldn't reach the pairing service. Check your connection and start again.");
              setPhase("error");
            }
          },
        );
        sendRef.current = send;
        cleanupChannel = close;
        await ready;
        if (cancelled) return;
        send({ type: "viewer-hello" });
      } catch (bootError) {
        if (cancelled) return;
        setError(bootError instanceof Error ? bootError.message : "Couldn't start a session.");
        setPhase("error");
      }
    };

    void boot();

    return () => {
      cancelled = true;
      cleanupChannel?.();
      sendRef.current = null;
      if (restartTimerRef.current) window.clearTimeout(restartTimerRef.current);
      pcRef.current?.close();
      pcRef.current = null;
    };
  }, [closePeer, ensurePeer]);



  // Live readout of resolution, framerate and round-trip time.
  useEffect(() => {
    if (phase !== "live") return;
    const interval = window.setInterval(async () => {
      const video = videoRef.current;
      const pc = pcRef.current;
      let fps = 0;
      let rtt = 0;
      if (pc) {
        const stats = await pc.getStats();
        stats.forEach((report) => {
          if (report.type === "inbound-rtp" && (report as RTCInboundRtpStreamStats).kind === "video") {
            fps = Math.round((report as RTCInboundRtpStreamStats & { framesPerSecond?: number }).framesPerSecond ?? 0);
          }
          if (report.type === "candidate-pair" && (report as RTCIceCandidatePairStats).nominated) {
            rtt = Math.round(((report as RTCIceCandidatePairStats).currentRoundTripTime ?? 0) * 1000);
          }
        });
      }
      setReadout({ width: video?.videoWidth ?? 0, height: video?.videoHeight ?? 0, fps, rtt });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [phase]);

  // Surface blocked-network situations instead of spinning on "connecting".
  useEffect(() => {
    if (phase !== "connecting") return;
    const timeout = window.setTimeout(() => {
      if (pcRef.current?.connectionState !== "connected") {
        setError(
          "The phone was found, but a direct video connection couldn't be established. Some networks block peer-to-peer video — try both devices on the same Wi-Fi.",
        );
        setPhase("error");
      }
    }, 25000);
    return () => window.clearTimeout(timeout);
  }, [phase]);

  useEffect(() => {
    if (!recording) return;
    const interval = window.setInterval(() => setRecordSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(interval);
  }, [recording]);

  useEffect(() => {
    if (!session) return;
    void setSessionStatus(session.id, phase === "live" ? "connected" : "waiting");
  }, [phase, session]);

  const takeSnapshot = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) return;
    if (mirrored) {
      context.translate(canvas.width, 0);
      context.scale(-1, 1);
    }
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL("image/png");
    setShots((current) =>
      [
        { id: crypto.randomUUID(), url, at: new Date().toLocaleTimeString() },
        ...current,
      ].slice(0, 8),
    );
  };

  const toggleRecording = () => {
    if (recording) {
      recorderRef.current?.stop();
      return;
    }
    const stream = streamRef.current;
    if (!stream) return;
    const mimeType = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find(
      (type) => MediaRecorder.isTypeSupported(type),
    );
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: recorder.mimeType || "video/webm" });
      setClips((current) =>
        [
          { id: crypto.randomUUID(), url: URL.createObjectURL(blob), at: new Date().toLocaleTimeString() },
          ...current,
        ].slice(0, 5),
      );
      setRecording(false);
      setRecordSeconds(0);
      recorderRef.current = null;
    };
    recorderRef.current = recorder;
    recorder.start(1000);
    setRecordSeconds(0);
    setRecording(true);
  };

  const goFullscreen = () => {
    const shell = shellRef.current;
    if (!shell) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void shell.requestFullscreen().catch(() => undefined);
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(joinUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <main className="min-h-screen bg-background font-sans text-foreground">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-6 sm:px-6 lg:py-10">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="grid size-9 place-items-center rounded-md bg-primary text-primary-foreground">
              <Camera className="size-5" />
            </span>
            <div>
              <h1 className="text-lg font-semibold tracking-tight">PhoneCam</h1>
              <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground">
                phone → this screen
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <StatusPill phase={phase} />
            <button
              onClick={() => setShowHelp(true)}
              className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm transition-colors hover:bg-accent"
            >
              <Info className="size-4" /> Use in Zoom / Meet
            </button>
          </div>
        </header>

        <div
          ref={shellRef}
          className="relative overflow-hidden rounded-xl border border-border bg-black"
        >
          <video
            ref={videoRef}
            playsInline
            autoPlay
            muted={muted}
            className="aspect-video w-full bg-black object-contain"
            style={mirrored ? { transform: "scaleX(-1)" } : undefined}
          />

          {phase === "reconnecting" && (
            <div className="absolute inset-x-0 top-0 flex items-center justify-center gap-2 bg-primary/15 py-1.5 font-mono text-[11px] uppercase tracking-[0.16em] text-primary">
              <Loader2 className="size-3 animate-spin" /> reconnecting…
            </div>
          )}

          {phase !== "live" && phase !== "reconnecting" && (
            <div className="absolute inset-0 grid place-items-center bg-background/95 p-6">
              {phase === "error" ? (
                <div className="max-w-md text-center">
                  <h2 className="text-lg font-semibold">Connection problem</h2>
                  <p className="mt-2 text-sm text-muted-foreground">{error}</p>
                  <button
                    onClick={() => window.location.reload()}
                    className="mt-5 inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground"
                  >
                    <RefreshCw className="size-4" /> Start a new session
                  </button>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-5 text-center">
                  {session ? (
                    <>
                      <QrCode value={joinUrl} />
                      <div>
                        <p className="text-base font-medium">Scan with your phone camera</p>
                        <p className="mt-1 text-sm text-muted-foreground">
                          Then allow camera access — the video comes straight here.
                        </p>
                      </div>
                      <div className="flex flex-col items-center gap-2">
                        <p className="font-mono text-2xl tracking-[0.35em] text-primary">
                          {session.code}
                        </p>
                        <button
                          onClick={() => void copyLink()}
                          className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-1.5 font-mono text-xs text-muted-foreground transition-colors hover:bg-accent"
                        >
                          <Copy className="size-3.5" />
                          {copied ? "link copied" : "copy join link"}
                        </button>
                      </div>
                      {(phase === "connecting" || phase === "reconnecting") && (
                        <p className="inline-flex items-center gap-2 font-mono text-xs uppercase tracking-widest text-primary">
                          <Loader2 className="size-3.5 animate-spin" />
                          {phase === "reconnecting" ? "reconnecting" : "handshaking"}
                        </p>
                      )}
                      {linkStatus === "retrying" && (
                        <p className="font-mono text-xs uppercase tracking-widest text-muted-foreground">
                          pairing link retrying…
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="inline-flex items-center gap-2 text-sm text-muted-foreground">
                      <Loader2 className="size-4 animate-spin" /> Opening a session…
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {recording && (
            <div className="absolute left-4 top-4 inline-flex items-center gap-2 rounded-md bg-destructive/90 px-2.5 py-1 font-mono text-xs text-destructive-foreground">
              <CircleDot className="size-3.5 animate-pulse" /> REC {formatClock(recordSeconds)}
            </div>
          )}

          {(phase === "live" || phase === "reconnecting") && (
            <div className="absolute right-4 top-4 rounded-md bg-black/60 px-2.5 py-1 font-mono text-[11px] text-white/80">
              {readout.width}×{readout.height} · {readout.fps} fps · {readout.rtt} ms
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ControlButton onClick={takeSnapshot} disabled={phase !== "live"} primary>
            <Camera className="size-4" /> Snapshot
          </ControlButton>
          <ControlButton onClick={toggleRecording} disabled={phase !== "live"}>
            {recording ? <Square className="size-4" /> : <CircleDot className="size-4" />}
            {recording ? `Stop (${formatClock(recordSeconds)})` : "Record"}
          </ControlButton>
          <ControlButton onClick={() => setMuted((m) => !m)} disabled={phase !== "live"}>
            {muted ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
            {muted ? "Unmute" : "Mute"}
          </ControlButton>
          <ControlButton onClick={() => setMirrored((m) => !m)}>
            <FlipHorizontal2 className="size-4" /> Mirror
          </ControlButton>
          <ControlButton onClick={goFullscreen}>
            <Expand className="size-4" /> Fullscreen
          </ControlButton>
        </div>

        {(shots.length > 0 || clips.length > 0) && (
          <section className="grid gap-6 md:grid-cols-2">
            {shots.length > 0 && (
              <div>
                <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground">
                  Snapshots
                </h2>
                <div className="mt-3 flex flex-wrap gap-3">
                  {shots.map((shot) => (
                    <a
                      key={shot.id}
                      href={shot.url}
                      download={`phonecam-${shot.id.slice(0, 8)}.png`}
                      className="group relative overflow-hidden rounded-md border border-border"
                    >
                      <img src={shot.url} alt={`Snapshot at ${shot.at}`} className="h-20 w-32 object-cover" />
                      <span className="absolute inset-0 grid place-items-center bg-background/70 opacity-0 transition-opacity group-hover:opacity-100">
                        <Download className="size-4" />
                      </span>
                    </a>
                  ))}
                </div>
              </div>
            )}
            {clips.length > 0 && (
              <div>
                <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground">
                  Recordings
                </h2>
                <ul className="mt-3 space-y-2">
                  {clips.map((clip) => (
                    <li
                      key={clip.id}
                      className="flex items-center justify-between rounded-md border border-border bg-card px-3 py-2 text-sm"
                    >
                      <span className="font-mono text-xs text-muted-foreground">clip · {clip.at}</span>
                      <a
                        href={clip.url}
                        download={`phonecam-${clip.id.slice(0, 8)}.webm`}
                        className="inline-flex items-center gap-2 text-primary hover:underline"
                      >
                        <Download className="size-4" /> Download
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        )}
      </div>

      {showHelp && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-background/80 p-4">
          <div className="relative w-full max-w-lg rounded-xl border border-border bg-card p-6">
            <button
              onClick={() => setShowHelp(false)}
              className="absolute right-4 top-4 text-muted-foreground hover:text-foreground"
              aria-label="Close"
            >
              <X className="size-4" />
            </button>
            <h2 className="text-lg font-semibold">Using this in Zoom, Meet or Teams</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              A website can't register itself as a system webcam — that needs an installed driver. Two
              routes work today:
            </p>
            <ol className="mt-4 space-y-3 text-sm">
              <li>
                <strong className="text-foreground">Share this tab.</strong> Put the video in
                fullscreen, then in your meeting choose Share screen → this browser tab. Everyone sees
                the phone feed.
              </li>
              <li>
                <strong className="text-foreground">OBS Virtual Camera.</strong> In OBS add a Window
                Capture of this tab, click Start Virtual Camera, then pick “OBS Virtual Camera” as your
                camera inside Zoom or Meet.
              </li>
            </ol>
          </div>
        </div>
      )}
    </main>
  );
}

function StatusPill({ phase }: { phase: Phase }) {
  const map: Record<Phase, { label: string; className: string }> = {
    starting: { label: "starting", className: "bg-muted text-muted-foreground" },
    waiting: { label: "waiting for phone", className: "bg-muted text-muted-foreground" },
    connecting: { label: "connecting", className: "bg-primary/20 text-primary" },
    reconnecting: { label: "reconnecting", className: "bg-primary/20 text-primary" },
    live: { label: "live", className: "bg-primary text-primary-foreground" },
    error: { label: "error", className: "bg-destructive text-destructive-foreground" },
  };
  const state = map[phase];
  return (
    <span
      className={`inline-flex items-center gap-2 rounded-full px-3 py-1 font-mono text-[11px] uppercase tracking-[0.16em] ${state.className}`}
    >
      <span className="size-1.5 rounded-full bg-current" />
      {state.label}
    </span>
  );
}

function ControlButton({
  children,
  onClick,
  disabled,
  primary,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex items-center gap-2 rounded-md px-4 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        primary
          ? "bg-primary text-primary-foreground hover:bg-primary/90"
          : "border border-border bg-card hover:bg-accent"
      }`}
    >
      {children}
    </button>
  );
}
