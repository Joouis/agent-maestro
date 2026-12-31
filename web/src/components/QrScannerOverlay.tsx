import { AlertCircle, Camera, Loader2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { parsePairingQrPayload } from "../utils/qrPayload";

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorConstructorLike {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

type WindowWithBarcodeDetector = Window & {
  BarcodeDetector?: BarcodeDetectorConstructorLike;
};

const SCAN_INTERVAL_MS = 180;
const MAX_DECODE_DIMENSION = 960;
const PLAYBACK_STALL_TIMEOUT_MS = 5_000;

export function isCameraQrScanSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function"
  );
}

function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) {
    return;
  }
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped tracks.
    }
  }
}

async function createNativeQrDetector(): Promise<BarcodeDetectorLike | null> {
  if (typeof window === "undefined") {
    return null;
  }
  const Ctor = (window as WindowWithBarcodeDetector).BarcodeDetector;
  if (!Ctor || typeof Ctor.getSupportedFormats !== "function") {
    return null;
  }
  try {
    const formats = await Ctor.getSupportedFormats();
    if (!Array.isArray(formats) || !formats.includes("qr_code")) {
      return null;
    }
    return new Ctor({ formats: ["qr_code"] });
  } catch {
    return null;
  }
}

function describeCameraError(err: unknown): string {
  const name =
    err && typeof err === "object" && "name" in err
      ? String((err as { name?: unknown }).name)
      : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Camera permission was denied. Allow camera access in your browser settings or paste the Endpoint URL manually.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No camera was found on this device. Paste the Endpoint URL manually.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Camera is currently in use by another application.";
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return "Could not start the camera. Paste the Endpoint URL manually.";
}

export interface QrScannerOverlayProps {
  onScan: (url: string) => void;
  onClose: () => void;
}

export function QrScannerOverlay({ onScan, onClose }: QrScannerOverlayProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const closeNowRef = useRef<() => void>(() => onClose());
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [status, setStatus] = useState<"starting" | "scanning" | "error">(
    "starting",
  );
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [payloadError, setPayloadError] = useState<string | null>(null);

  useEffect(() => {
    closeButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    let active = true;
    let closed = false;
    let scanTimer: number | undefined;
    let inFlight = false;
    let lastRejectedPayload: string | null = null;
    let canvas: HTMLCanvasElement | null = null;
    let ctx: CanvasRenderingContext2D | null = null;
    let trackCleanup: (() => void) | null = null;
    let playbackWatchdog: number | undefined;
    let playbackSettled = false;
    let playbackBlocked = false;

    const clearPlaybackWatchdog = () => {
      if (playbackWatchdog !== undefined) {
        window.clearTimeout(playbackWatchdog);
        playbackWatchdog = undefined;
      }
    };

    const releaseCamera = () => {
      clearPlaybackWatchdog();
      if (scanTimer !== undefined) {
        window.clearTimeout(scanTimer);
        scanTimer = undefined;
      }
      if (trackCleanup) {
        trackCleanup();
        trackCleanup = null;
      }
      const video = videoRef.current;
      if (video) {
        try {
          video.pause();
        } catch {
          // Ignore pause errors during teardown.
        }
        video.srcObject = null;
      }
      stopMediaStream(streamRef.current);
      streamRef.current = null;
    };

    const closeImmediately = () => {
      if (closed) {
        return;
      }
      closed = true;
      active = false;
      releaseCamera();
      onCloseRef.current();
    };
    closeNowRef.current = closeImmediately;

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        closeImmediately();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeImmediately();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    // Capture phase ensures Escape closes the QR overlay without dismissing the parent modal.
    window.addEventListener("keydown", handleKeyDown, true);

    const failCamera = (message: string) => {
      active = false;
      releaseCamera();
      setCameraError(message);
      setStatus("error");
    };

    const start = async () => {
      if (!isCameraQrScanSupported()) {
        failCamera("Camera scanning is not available in this browser.");
        return;
      }
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
      } catch (err) {
        if (!active) {
          return;
        }
        failCamera(describeCameraError(err));
        return;
      }

      if (!active) {
        stopMediaStream(stream);
        return;
      }
      streamRef.current = stream;

      // Detect unexpected OS/hardware camera interruptions (iOS call, permission revoke, unplug).
      const tracks =
        typeof stream.getVideoTracks === "function"
          ? stream.getVideoTracks()
          : stream.getTracks();
      const onTrackEnded = () => {
        if (!active) {
          return;
        }
        failCamera(
          "Camera stream ended unexpectedly. Close and tap Scan QR to try again.",
        );
      };
      for (const track of tracks) {
        track.addEventListener?.("ended", onTrackEnded);
      }
      trackCleanup = () => {
        for (const track of tracks) {
          track.removeEventListener?.("ended", onTrackEnded);
        }
      };

      const video = videoRef.current;
      if (video) {
        try {
          video.srcObject = stream;
        } catch (err) {
          if (active) {
            failCamera(describeCameraError(err));
          } else {
            releaseCamera();
          }
          return;
        }
        // Start a cleanup-bound watchdog BEFORE awaiting `video.play()` so a
        // stalled/never-settling playback promise cannot keep the camera live.
        playbackWatchdog = window.setTimeout(() => {
          playbackWatchdog = undefined;
          const v = videoRef.current;
          if (
            active &&
            (!playbackSettled ||
              !v ||
              v.readyState < 2 ||
              v.videoWidth <= 0 ||
              v.videoHeight <= 0)
          ) {
            failCamera(
              "Camera preview could not start. Check browser camera permissions or paste the Endpoint URL manually.",
            );
          }
        }, PLAYBACK_STALL_TIMEOUT_MS);
        try {
          await video.play();
          playbackSettled = true;
          playbackBlocked = false;
        } catch {
          playbackSettled = true;
          playbackBlocked = true;
        }
      }

      if (!active) {
        releaseCamera();
        return;
      }

      let nativeDetector = await createNativeQrDetector();
      let jsqrDecode: (typeof import("jsqr"))["default"] | null = null;

      if (!nativeDetector) {
        try {
          const mod = await import("jsqr");
          jsqrDecode = mod.default;
        } catch {
          if (active) {
            failCamera("QR decoder could not be loaded.");
          } else {
            releaseCamera();
          }
          return;
        }
      }

      if (!active) {
        releaseCamera();
        return;
      }

      setStatus("scanning");

      const handleDecodedText = (rawValue: string) => {
        const parsed = parsePairingQrPayload(rawValue);
        if (parsed.ok) {
          closed = true;
          active = false;
          releaseCamera();
          onScanRef.current(parsed.url);
          return true;
        }
        if (rawValue !== lastRejectedPayload) {
          lastRejectedPayload = rawValue;
          setPayloadError(parsed.message);
        }
        return false;
      };

      const ensureJsqrDecoder = async () => {
        if (jsqrDecode) {
          return jsqrDecode;
        }
        const mod = await import("jsqr");
        jsqrDecode = mod.default;
        return jsqrDecode;
      };

      const scheduleNext = () => {
        if (!active) {
          return;
        }
        scanTimer = window.setTimeout(() => {
          void tick();
        }, SCAN_INTERVAL_MS);
      };

      const tick = async () => {
        if (!active || inFlight) {
          return;
        }
        const vid = videoRef.current;
        if (
          !vid ||
          vid.readyState < 2 ||
          vid.videoWidth <= 0 ||
          vid.videoHeight <= 0
        ) {
          if (playbackBlocked && playbackWatchdog === undefined) {
            failCamera(
              "Camera preview could not start. Check browser camera permissions or paste the Endpoint URL manually.",
            );
            return;
          }
          scheduleNext();
          return;
        }
        clearPlaybackWatchdog();
        playbackBlocked = false;
        inFlight = true;
        try {
          if (nativeDetector) {
            try {
              const results = await nativeDetector.detect(vid);
              if (!active) {
                return;
              }
              for (const item of results) {
                if (typeof item.rawValue === "string" && item.rawValue.trim()) {
                  if (handleDecodedText(item.rawValue)) {
                    return;
                  }
                }
              }
              scheduleNext();
              return;
            } catch {
              // Fall back to jsQR if native BarcodeDetector fails at runtime.
              nativeDetector = null;
              try {
                await ensureJsqrDecoder();
              } catch {
                if (active) {
                  failCamera("QR decoder could not be loaded.");
                } else {
                  releaseCamera();
                }
                return;
              }
            }
          }

          if (!active || !jsqrDecode) {
            return;
          }

          if (!canvas) {
            canvas = document.createElement("canvas");
            ctx = canvas.getContext("2d", { willReadFrequently: true });
          }
          if (!ctx) {
            if (active) {
              failCamera("Could not initialize camera frame canvas.");
            } else {
              releaseCamera();
            }
            return;
          }

          const scale = Math.min(
            1,
            MAX_DECODE_DIMENSION / Math.max(vid.videoWidth, vid.videoHeight),
          );
          const width = Math.max(1, Math.round(vid.videoWidth * scale));
          const height = Math.max(1, Math.round(vid.videoHeight * scale));
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
          }
          ctx.drawImage(vid, 0, 0, width, height);
          const imageData = ctx.getImageData(0, 0, width, height);
          const decoded = jsqrDecode(
            imageData.data,
            imageData.width,
            imageData.height,
            { inversionAttempts: "attemptBoth" },
          );
          if (!active) {
            return;
          }
          if (decoded?.data) {
            if (handleDecodedText(decoded.data)) {
              return;
            }
          }
        } catch {
          // Ignore transient frame read glitches and keep scanning.
        } finally {
          inFlight = false;
        }
        scheduleNext();
      };

      scheduleNext();
    };

    void start();

    return () => {
      closed = true;
      active = false;
      closeNowRef.current = () => onCloseRef.current();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("keydown", handleKeyDown, true);
      releaseCamera();
    };
  }, []);

  return (
    <div
      role="region"
      aria-label="Scan Endpoint QR Code"
      data-testid="qr-scanner-overlay"
      className="mt-2 space-y-2 rounded-xl border border-indigo-200/90 bg-slate-950 p-3 text-xs text-slate-100 dark:border-indigo-800/70"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-white">
          <Camera className="h-3.5 w-3.5 text-indigo-400" aria-hidden="true" />
          <span>Scan Endpoint QR Code</span>
        </div>
        <button
          ref={closeButtonRef}
          type="button"
          onClick={() => closeNowRef.current()}
          data-testid="close-qr-scanner-button"
          aria-label="Close QR scanner"
          className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:bg-slate-800"
        >
          <X className="h-3 w-3" aria-hidden="true" />
          <span>Close</span>
        </button>
      </div>

      {status === "error" && cameraError ? (
        <div
          role="alert"
          data-testid="qr-scanner-error"
          className="flex items-start gap-2 rounded-lg border border-red-900/70 bg-red-950/70 px-2.5 py-2 text-xs text-red-200"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{cameraError}</span>
        </div>
      ) : (
        <div className="relative overflow-hidden rounded-lg bg-black">
          <video
            ref={videoRef}
            data-testid="qr-scanner-video"
            playsInline
            muted
            autoPlay
            className="aspect-video max-h-56 w-full object-cover"
          />
          {status === "starting" && (
            <div
              role="status"
              className="absolute inset-0 flex items-center justify-center gap-2 bg-slate-950/75 text-xs text-slate-200"
            >
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>Starting camera…</span>
            </div>
          )}
        </div>
      )}

      {payloadError && (
        <div
          role="alert"
          data-testid="qr-scanner-payload-error"
          className="flex items-start gap-2 rounded-lg border border-amber-800/80 bg-amber-950/70 px-2.5 py-1.5 text-[11px] text-amber-200"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{payloadError}</span>
        </div>
      )}

      <p className="text-[11px] leading-relaxed text-slate-400">
        Point your camera at the QR code from{" "}
        <strong className="text-slate-200">Podium Setup</strong> on the remote
        computer. Scanning fills the Endpoint URL only; verify it and enter the
        remote Admin API Key before saving.
      </p>
    </div>
  );
}
