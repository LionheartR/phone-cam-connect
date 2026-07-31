## PhoneCam — use your phone as a wireless camera

Desktop opens a session and shows a QR code. Phone scans it, grants camera access, and streams live video (and optional audio) to the desktop over a direct peer-to-peer connection.

### One honest caveat up front
A browser app **cannot register itself as a virtual webcam** for Zoom, Meet, or Teams — that requires an OS-level driver, which no website can install. What I'll do instead:
- Make the desktop viewer a clean, chrome-free full-screen view that works perfectly as a **window/tab share** in any meeting app.
- Add a short "Use in Zoom/Meet" help panel explaining the two working routes: share the browser tab, or pipe it through OBS Virtual Camera.

Everything else you picked is fully buildable.

### Screens

**1. Desktop viewer (`/`)**
- Creates a session, shows a large QR code plus the join link and a copyable short code as backup.
- Status: Waiting for phone → Connecting → Live (with resolution + latency indicator).
- Once live: full-bleed video, and a control bar with
  - Snapshot → captures a full-resolution PNG, saved to a strip of recent shots, each downloadable
  - Record → captures the live stream to a WebM clip with a running timer, downloadable when stopped
  - Fullscreen, mute, mirror toggle
  - "Use in Zoom/Meet" help
- Disconnect handling with automatic reconnect attempts.

**2. Phone camera page (`/join/$sessionId`)**
- Opens straight into camera permission, then a self-preview.
- Controls: front/back switch, torch/flash (shown only if the device reports support), microphone on/off, resolution picker (480p / 720p / 1080p).
- Screen-wake lock so the phone doesn't sleep mid-stream, plus a big "Stop streaming" button.

### How the connection works
- Lovable Cloud is enabled to provide the signaling channel: a `sessions` table holding session id, status, and expiry, and realtime channels carrying the WebRTC offer/answer/ICE messages between the two devices.
- Actual video never touches the server — it flows directly phone → desktop via WebRTC, with public STUN servers for NAT traversal. On restrictive networks (some corporate/mobile setups) a direct link may fail; I'll show a clear error explaining that rather than hanging.
- Sessions are single-use, expire after a short window, and only the two paired devices can join.

### Design
Dark, instrument-panel aesthetic: near-black canvas so the video is the only bright thing, a single warm signal accent for the live/record state, monospaced readouts for resolution and timers. Phone UI is thumb-reachable with large tap targets.

### Technical notes
- TanStack Start routes: `/` (viewer) and `/join/$sessionId` (phone).
- `RTCPeerConnection` with a media-only offer from the phone side; desktop is receive-only.
- Snapshot via canvas draw from the video element; recording via `MediaRecorder` on the received stream.
- Torch via `MediaStreamTrack.applyConstraints({ advanced: [{ torch: true }] })`, feature-detected.
- QR generated client-side with a small QR library.
- Lovable Cloud tables get explicit grants and RLS; signaling rows are scoped to the session id and auto-expire.
