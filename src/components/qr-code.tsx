import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";

export function QrCode({ value, size = 260 }: { value: string; size?: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    QRCode.toCanvas(canvas, value, {
      width: size,
      margin: 1,
      color: { dark: "#0b0b0e", light: "#f6f4ef" },
      errorCorrectionLevel: "M",
    }).catch(() => setFailed(true));
  }, [value, size]);

  if (failed) {
    return (
      <p className="text-sm text-muted-foreground">
        Couldn't draw the QR code — use the link below instead.
      </p>
    );
  }

  return (
    <canvas
      ref={canvasRef}
      width={size}
      height={size}
      className="rounded-xl bg-[#f6f4ef] p-2"
      aria-label="QR code to open the phone camera page"
    />
  );
}
