import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

// ffmpeg and ffprobe for the agent CLI: device discovery through AVFoundation,
// camera + microphone capture, probing and frame grabs. Every process goes
// through an `Exec`, so tests swap in a fake one.

export interface ExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ExecOptions {
  // Aborting asks the process to finish: "q" on stdin, which makes ffmpeg close
  // the file properly, then SIGTERM and SIGKILL if it doesn't exit.
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export type Exec = (command: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

export const spawnExec: Exec = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => (stdout += data.toString()));
    // Keeps the tail: ffmpeg logs a lot, and errors come last.
    child.stderr.on("data", (data: Buffer) => (stderr = (stderr + data.toString()).slice(-20_000)));
    child.stdin.on("error", () => {});

    const timers: ReturnType<typeof setTimeout>[] = [];
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      child.stdin.write("q\n");
      timers.push(setTimeout(() => child.kill("SIGTERM"), 3000));
      timers.push(setTimeout(() => child.kill("SIGKILL"), 6000));
    };
    if (options.signal?.aborted) stop();
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.timeoutMs !== undefined) timers.push(setTimeout(stop, options.timeoutMs));

    child.on("error", (error) => {
      timers.forEach(clearTimeout);
      reject(error);
    });
    child.on("close", (code) => {
      timers.forEach(clearTimeout);
      options.signal?.removeEventListener("abort", stop);
      resolve({ code: stopping ? null : code, stdout, stderr: stopping ? stderr + "\nProcess stopped before completion." : stderr });
    });
  });

// ── Finding the tools ───────────────────────────────────────────────────

// Agents often run without a login shell, so Homebrew's folders may be
// missing from PATH. Look there too.
const EXTRA_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

export function findTool(
  name: "ffmpeg" | "ffprobe",
  env: Record<string, string | undefined>,
  extraDirs: readonly string[] = EXTRA_DIRS,
): string | null {
  const override = env[name === "ffmpeg" ? "PUDU_FFMPEG" : "PUDU_FFPROBE"];
  if (override) return override;
  const dirs = [...(env.PATH ?? "").split(path.delimiter).filter(Boolean), ...extraDirs];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

// ── Devices ─────────────────────────────────────────────────────────────

export interface Device {
  readonly index: number;
  readonly name: string;
}

export interface DeviceList {
  readonly cameras: Device[];
  readonly microphones: Device[];
  // AVFoundation lists each display as a video device ("Capture screen 0").
  // Pudu never records one of those as the camera.
  readonly screens: Device[];
}

// Parses `ffmpeg -f avfoundation -list_devices true -i ""`, which prints:
//   [AVFoundation indev @ 0x…] AVFoundation video devices:
//   [AVFoundation indev @ 0x…] [0] FaceTime HD Camera
//   [AVFoundation indev @ 0x…] [1] Capture screen 0
//   [AVFoundation indev @ 0x…] AVFoundation audio devices:
//   [AVFoundation indev @ 0x…] [0] MacBook Pro Microphone
export function parseDeviceList(output: string): DeviceList {
  const list: DeviceList = { cameras: [], microphones: [], screens: [] };
  let section: "video" | "audio" | null = null;
  for (const line of output.split(/\r?\n/)) {
    if (/AVFoundation video devices:/.test(line)) section = "video";
    else if (/AVFoundation audio devices:/.test(line)) section = "audio";
    else {
      const match = /\]\s*\[(\d+)\]\s+(.+?)\s*$/.exec(line);
      if (!match || !section) continue;
      const device = { index: Number(match[1]), name: match[2] ?? "" };
      if (section === "audio") list.microphones.push(device);
      else if (isScreen(device.name)) list.screens.push(device);
      else list.cameras.push(device);
    }
  }
  return list;
}

export function isScreen(name: string): boolean {
  return /^Capture screen\b/i.test(name);
}

// A device the user named, by index or by its exact name (case-insensitive).
// Screens never resolve: they are not cameras.
export function pickDevice(devices: readonly Device[], choice: string): Device | null {
  const trimmed = choice.trim();
  if (/^\d+$/.test(trimmed)) return devices.find((device) => device.index === Number(trimmed)) ?? null;
  return devices.find((device) => device.name.toLowerCase() === trimmed.toLowerCase()) ?? null;
}

export function listDevicesArgs(): string[] {
  return ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""];
}

// What `pudu devices` returns in synthetic mode, in ffmpeg's own format, so the
// parser runs on it too.
export const SYNTHETIC_DEVICE_OUTPUT = [
  "[AVFoundation indev @ 0x0] AVFoundation video devices:",
  "[AVFoundation indev @ 0x0] [0] Synthetic Camera",
  "[AVFoundation indev @ 0x0] [1] Capture screen 0",
  "[AVFoundation indev @ 0x0] AVFoundation audio devices:",
  "[AVFoundation indev @ 0x0] [0] Synthetic Microphone",
].join("\n");

// ── Recording ───────────────────────────────────────────────────────────

export interface CaptureOptions {
  readonly camera: Device;
  readonly microphone: Device | null;
  readonly durationSeconds: number;
  readonly fps: number;
  readonly size: string | null; // "1280x720"
  readonly output: string;
  // Test pattern and tone through lavfi instead of real devices.
  readonly synthetic: boolean;
  readonly platform: string;
}

export function captureArgs(options: CaptureOptions): string[] {
  const input = options.synthetic
    ? [
        "-f", "lavfi", "-i", `testsrc2=size=${options.size ?? "1280x720"}:rate=${options.fps}`,
        ...(options.microphone ? ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"] : []),
      ]
    : [
        "-f", "avfoundation",
        "-framerate", String(options.fps),
        ...(options.size ? ["-video_size", options.size] : []),
        "-thread_queue_size", "1024",
        // A disconnected camera can leave its index pointing at the screen.
        "-i", `${options.camera.name}:${options.microphone?.name ?? "none"}`,
      ];
  // VideoToolbox is the hardware encoder every macOS ffmpeg build has;
  // allow_sw falls back to software where there's no hardware (VMs).
  const video =
    options.platform === "darwin"
      ? ["-c:v", "h264_videotoolbox", "-allow_sw", "1", "-b:v", "6M"]
      : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23"];
  return [
    "-hide_banner", "-loglevel", "error", "-nostats",
    ...input,
    // Synthetic inputs are endless; -t bounds both.
    "-t", String(options.durationSeconds),
    ...video,
    "-pix_fmt", "yuv420p",
    ...(options.microphone ? ["-c:a", "aac", "-b:a", "128k"] : ["-an"]),
    "-movflags", "+faststart",
    // -n: never overwrite an existing file.
    "-n", options.output,
  ];
}

// ── Probing and frames ──────────────────────────────────────────────────

export interface Probe {
  readonly durationMs: number;
  readonly sizeBytes: number | null;
  readonly video: { codec: string; width: number; height: number; fps: number | null } | null;
  readonly audio: { codec: string; sampleRate: number | null; channels: number | null } | null;
}

export function probeArgs(file: string): string[] {
  return ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file];
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
}

export function parseProbe(json: string): Probe {
  const data = JSON.parse(json) as { format?: { duration?: string; size?: string }; streams?: FfprobeStream[] };
  const streams = data.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.find((stream) => stream.codec_type === "audio");
  const number = (value: string | undefined) => {
    const parsed = Number(value);
    return value !== undefined && Number.isFinite(parsed) ? parsed : null;
  };
  return {
    durationMs: Math.round((number(data.format?.duration) ?? 0) * 1000),
    sizeBytes: number(data.format?.size),
    video: video
      ? { codec: video.codec_name ?? "unknown", width: video.width ?? 0, height: video.height ?? 0, fps: frameRate(video.avg_frame_rate) }
      : null,
    audio: audio
      ? { codec: audio.codec_name ?? "unknown", sampleRate: number(audio.sample_rate), channels: audio.channels ?? null }
      : null,
  };
}

// "30000/1001" → 29.97
function frameRate(value: string | undefined): number | null {
  const [num, den] = (value ?? "").split("/").map(Number);
  if (!num || !den) return null;
  return Math.round((num / den) * 100) / 100;
}

export function frameArgs(file: string, atMs: number, output: string, width: number | null): string[] {
  return [
    "-hide_banner", "-loglevel", "error",
    // -ss before -i seeks fast, then decodes to the exact frame.
    "-ss", (atMs / 1000).toFixed(3),
    "-i", file,
    "-frames:v", "1",
    ...(width ? ["-vf", `scale=${width}:-2`] : []),
    ...(output.endsWith(".png") ? [] : ["-q:v", "2"]),
    "-n", output,
  ];
}

// "12", "12.5", "1:05", "1:05.5" → milliseconds; null when it isn't a time.
export function parseTimestamp(value: string): number | null {
  const match = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!match) return null;
  const minutes = Number(match[1] ?? 0);
  const seconds = Number(match[2]);
  if (match[1] !== undefined && seconds >= 60) return null;
  return Math.round((minutes * 60 + seconds) * 1000);
}

// The last lines of ffmpeg's log, which say what went wrong.
export function logTail(stderr: string, lines = 8): string {
  return stderr.trim().split(/\r?\n/).slice(-lines).join("\n");
}
