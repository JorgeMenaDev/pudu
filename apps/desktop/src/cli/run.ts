import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";

import type { Recording } from "@pudu/contracts";

import { Library, newRecordingId } from "../library.ts";
import {
  SYNTHETIC_DEVICE_OUTPUT,
  captureArgs,
  findTool,
  frameArgs,
  isScreen,
  listDevicesArgs,
  logTail,
  parseDeviceList,
  parseProbe,
  parseTimestamp,
  pickDevice,
  probeArgs,
  type Device,
  type DeviceList,
  type Exec,
  type Probe,
} from "./media.ts";

// `pudu`: a small CLI for agents. It records the camera and microphone into the
// same local library the app uses, and lets an agent list, inspect and look at
// frames of recordings. Every command prints one JSON object on stdout; record
// also prints progress events, one JSON object per line, on stderr.

export interface CliDeps {
  readonly argv: readonly string[];
  readonly env: Record<string, string | undefined>;
  readonly platform: string;
  readonly exec: Exec;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  // Aborted on Ctrl+C or SIGTERM: cancels a countdown or a recording.
  readonly signal: AbortSignal;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

export const EXIT = { ok: 0, failed: 1, usage: 2, cancelled: 130 } as const;

export const LIMITS = {
  durationSeconds: { min: 1, max: 600 },
  countdownSeconds: { min: 0, max: 10, default: 3 },
  fps: { min: 1, max: 60, default: 30 },
} as const;

const RECORDED_MIME = { withAudio: "video/mp4;codecs=avc1,mp4a.40.2", silent: "video/mp4;codecs=avc1" };

class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint: string | null = null,
    readonly details: unknown = null,
    readonly exitCode: number = EXIT.failed,
  ) {
    super(message);
  }
}

const usage = (code: string, message: string, hint: string | null = null, details: unknown = null) =>
  new CliError(code, message, hint, details, EXIT.usage);

const HELP: Record<string, string> = {
  main: `pudu — record your camera and microphone, and review recordings, from the command line.

Usage: pudu <command> [options]

Commands:
  devices                       List cameras and microphones (macOS, through ffmpeg)
  record                        Record the camera and microphone for a fixed time
  list                          List recordings in the library, newest first
  inspect <id>                  Show a recording's metadata and media streams
  frame <id> --at <time>        Save one frame of a recording as an image
  help [command]                Show help for a command

Global options:
  --library <dir>               The library folder (default: $PUDU_LIBRARY_DIR or ~/Movies/Pudu,
                                the same folder the app uses)
  -h, --help                    Show help

Output: one JSON object on stdout, {"ok": true, ...} or
{"ok": false, "error": {"code", "message", "hint", "details"}}.
Exit codes: 0 ok, 1 failed, 2 bad usage, 130 cancelled.

Pudu records only when you run \`pudu record\`. Nothing leaves your Mac.

Environment:
  PUDU_FFMPEG, PUDU_FFPROBE     Paths to ffmpeg and ffprobe (default: PATH, then Homebrew)
  PUDU_CLI_SYNTHETIC=1          Use a test pattern and a tone instead of real devices`,

  devices: `Usage: pudu devices

Lists the cameras and microphones ffmpeg can open through AVFoundation, with the
index and name to pass to \`pudu record\`. Displays ("Capture screen N") are listed
under "screens" for reference only: pudu never records a screen as the camera.`,

  record: `Usage: pudu record --camera <index|name> --mic <index|name|none> --duration <seconds> [options]

Records the camera and the microphone into a new MP4 (H.264 + AAC) in the
library, after a countdown. Ctrl+C cancels and deletes the partial file.

Required:
  --camera <index|name>         A camera from \`pudu devices\`. Screens are refused.
  --mic <index|name|none>       A microphone from \`pudu devices\`, or none for no sound
  --duration <seconds>          ${LIMITS.durationSeconds.min}–${LIMITS.durationSeconds.max}

Options:
  --countdown <seconds>         ${LIMITS.countdownSeconds.min}–${LIMITS.countdownSeconds.max} (default ${LIMITS.countdownSeconds.default})
  --title <text>                The title shown in the library
  --fps <n>                     Camera frame rate, ${LIMITS.fps.min}–${LIMITS.fps.max} (default ${LIMITS.fps.default})
  --size <WxH>                  Camera resolution, e.g. 1280x720 (default: the camera's own)
  --dry-run                     Check the devices and print the ffmpeg command without recording

Progress events go to stderr, one JSON object per line:
  {"event":"countdown","remaining":3} … {"event":"recording",...} {"event":"saving"}`,

  list: `Usage: pudu list [--limit <n>]

Lists recordings in the library, newest first, with the path of each video
file and thumbnail. --limit defaults to 20.`,

  inspect: `Usage: pudu inspect <id>

Shows a recording's metadata and what ffprobe reads from the file: duration,
video codec, size and frame rate, and audio codec, sample rate and channels.`,

  frame: `Usage: pudu frame <id> --at <time> [--out <file.jpg|file.png>] [--width <px>] [--force]

Saves the frame at <time> as an image, for reviewing a recording.

  --at <time>                   Seconds (12.5) or minutes:seconds (1:05.5)
  --out <file>                  Where to save it, .jpg or .png, outside the library
                                (default: a new temporary folder)
  --width <px>                  Scale the frame to this width, keeping its shape
  --force                       Replace --out if it exists`,
};

const COMMANDS = ["devices", "record", "list", "inspect", "frame"] as const;
type Command = (typeof COMMANDS)[number];

const GLOBAL_OPTIONS = {
  library: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

const OPTIONS = {
  devices: {},
  record: {
    camera: { type: "string" },
    mic: { type: "string" },
    duration: { type: "string" },
    countdown: { type: "string" },
    title: { type: "string" },
    fps: { type: "string" },
    size: { type: "string" },
    "dry-run": { type: "boolean" },
  },
  list: { limit: { type: "string" } },
  inspect: {},
  frame: {
    at: { type: "string" },
    out: { type: "string" },
    width: { type: "string" },
    force: { type: "boolean" },
  },
} as const;

type Values = Record<string, string | boolean | undefined>;

export async function runCli(deps: CliDeps): Promise<number> {
  try {
    const [first, ...rest] = deps.argv;
    if (first === undefined || first === "help" || first === "--help" || first === "-h") {
      const topic = first === "help" ? rest[0] : undefined;
      deps.stdout(`${HELP[topic && topic in HELP ? topic : "main"]}\n`);
      return EXIT.ok;
    }
    if (!(COMMANDS as readonly string[]).includes(first)) {
      throw usage("unknown_command", `Unknown command "${first}".`, `Commands: ${COMMANDS.join(", ")}. Run \`pudu help\`.`);
    }
    const command = first as Command;
    const { values, positionals } = parse(command, rest);
    if (values.help) {
      deps.stdout(`${HELP[command]}\n`);
      return EXIT.ok;
    }
    const cli = new Cli(deps, libraryDir(values, deps.env));
    const result = await cli.run(command, values, positionals);
    deps.stdout(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    return EXIT.ok;
  } catch (error) {
    const failure =
      error instanceof CliError
        ? error
        : new CliError("unexpected", error instanceof Error ? error.message : String(error));
    deps.stdout(
      `${JSON.stringify(
        { ok: false, error: { code: failure.code, message: failure.message, hint: failure.hint, details: failure.details } },
        null,
        2,
      )}\n`,
    );
    return failure.exitCode;
  }
}

function parse(command: Command, args: string[]): { values: Values; positionals: string[] } {
  try {
    const { values, positionals } = parseArgs({
      args,
      options: { ...GLOBAL_OPTIONS, ...OPTIONS[command] },
      allowPositionals: true,
      strict: true,
    });
    return { values: values as Values, positionals };
  } catch (error) {
    throw usage("bad_arguments", error instanceof Error ? error.message : String(error), `Run \`pudu ${command} --help\`.`);
  }
}

function libraryDir(values: Values, env: Record<string, string | undefined>): string {
  const chosen = typeof values.library === "string" ? values.library : env.PUDU_LIBRARY_DIR;
  const home = env.HOME ?? os.homedir();
  if (!chosen) return path.join(home, "Movies", "Pudu");
  return path.resolve(chosen.startsWith("~/") ? path.join(home, chosen.slice(2)) : chosen);
}

class Cli {
  private readonly library: Library;
  private readonly synthetic: boolean;

  constructor(
    private readonly deps: CliDeps,
    private readonly dir: string,
  ) {
    this.library = new Library(dir);
    this.synthetic = deps.env.PUDU_CLI_SYNTHETIC === "1";
  }

  run(command: Command, values: Values, positionals: string[]): Promise<object> {
    const expected = command === "inspect" || command === "frame" ? 1 : 0;
    if (positionals.length !== expected) {
      throw usage(
        "bad_arguments",
        expected ? `\`pudu ${command}\` takes one recording id.` : `\`pudu ${command}\` takes no positional arguments.`,
        expected ? "Run `pudu list` for ids." : `Run \`pudu ${command} --help\`.`,
      );
    }
    switch (command) {
      case "devices":
        return this.devices();
      case "record":
        return this.record(values);
      case "list":
        return this.list(values);
      case "inspect":
        return this.inspect(positionals[0] ?? "");
      case "frame":
        return this.frame(positionals[0] ?? "", values);
    }
  }

  // ── devices ───────────────────────────────────────────────────────────

  private async devices(): Promise<object> {
    const list = await this.listDevices();
    return {
      synthetic: this.synthetic,
      cameras: list.cameras,
      microphones: list.microphones,
      screens: list.screens,
      note: "Pass a camera and a microphone, by index or name, to `pudu record`. Screens are never recorded as the camera.",
    };
  }

  private async listDevices(): Promise<DeviceList> {
    if (this.synthetic) return parseDeviceList(SYNTHETIC_DEVICE_OUTPUT);
    if (this.deps.platform !== "darwin") {
      throw new CliError(
        "unsupported_platform",
        "Camera and microphone capture needs macOS (AVFoundation).",
        "Set PUDU_CLI_SYNTHETIC=1 to try the CLI with a test pattern instead.",
      );
    }
    const result = await this.exec(this.tool("ffmpeg"), listDevicesArgs(), { timeoutMs: 15_000 });
    const list = parseDeviceList(result.stderr);
    if (list.cameras.length + list.microphones.length + list.screens.length === 0) {
      throw new CliError(
        "device_list_failed",
        "ffmpeg listed no AVFoundation devices.",
        "Check that your ffmpeg build includes AVFoundation (`ffmpeg -hide_banner -devices`).",
        logTail(result.stderr),
      );
    }
    return list;
  }

  // Runs ffmpeg or ffprobe, turning a path that doesn't exist into advice.
  private async exec(...[command, args, options]: Parameters<Exec>) {
    try {
      return await this.deps.exec(command, args, options);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new CliError(
        "tool_not_runnable",
        `Couldn't run ${command}.`,
        "Check PUDU_FFMPEG and PUDU_FFPROBE, or install ffmpeg with `brew install ffmpeg`.",
      );
    }
  }

  private tool(name: "ffmpeg" | "ffprobe"): string {
    const found = findTool(name, this.deps.env);
    if (!found) {
      throw new CliError(
        `${name}_not_found`,
        `${name} isn't installed or isn't on PATH.`,
        `Install it with \`brew install ffmpeg\`, or set ${name === "ffmpeg" ? "PUDU_FFMPEG" : "PUDU_FFPROBE"} to its path.`,
      );
    }
    return found;
  }

  // ── record ────────────────────────────────────────────────────────────

  private async record(values: Values): Promise<object> {
    const cameraChoice = stringOption(values, "camera");
    const micChoice = stringOption(values, "mic");
    if (!cameraChoice) {
      throw usage("missing_camera", "Choose a camera with --camera <index|name>.", "Run `pudu devices` to see them.");
    }
    if (!micChoice) {
      throw usage(
        "missing_mic",
        "Choose a microphone with --mic <index|name>, or --mic none to record without sound.",
        "Run `pudu devices` to see them.",
      );
    }
    const durationSeconds = numberOption(values, "duration", LIMITS.durationSeconds, null);
    const countdownSeconds = numberOption(values, "countdown", LIMITS.countdownSeconds, LIMITS.countdownSeconds.default, true);
    const fps = numberOption(values, "fps", LIMITS.fps, LIMITS.fps.default);
    const size = stringOption(values, "size") ?? null;
    if (size !== null && !/^\d{2,5}x\d{2,5}$/.test(size)) {
      throw usage("bad_size", `--size must look like 1280x720, not "${size}".`);
    }
    const title = stringOption(values, "title")?.trim() || (this.synthetic ? "Synthetic test recording" : null);
    const dryRun = values["dry-run"] === true;

    // A synthetic dry run needs no ffmpeg; anything else checks for it now,
    // before the countdown.
    const ffmpeg = dryRun && this.synthetic ? (findTool("ffmpeg", this.deps.env) ?? "ffmpeg") : this.tool("ffmpeg");

    const devices = await this.listDevices();
    const camera = this.resolveCamera(devices, cameraChoice);
    const microphone = micChoice.toLowerCase() === "none" ? null : this.resolveMicrophone(devices, micChoice);

    checkDeviceName(camera, devices.cameras);
    if (microphone) checkDeviceName(microphone, devices.microphones);
    const createdAt = new Date();
    const id = newRecordingId(createdAt);
    const mimeType = microphone ? RECORDED_MIME.withAudio : RECORDED_MIME.silent;
    const finalPath = this.library.videoPath(id, mimeType);
    const tempPath = path.join(this.dir, `.${id}.part.mp4`);
    const args = captureArgs({
      camera,
      microphone,
      durationSeconds,
      fps,
      size,
      output: tempPath,
      synthetic: this.synthetic,
      platform: this.deps.platform,
    });
    const plan = { synthetic: this.synthetic, camera, microphone, durationSeconds, countdownSeconds, fps, size };

    if (dryRun) return { dryRun: true, ...plan, library: this.dir, command: [ffmpeg, ...args] };
    const ffprobe = this.tool("ffprobe");
    await this.library.ensureDir();
    if (await exists(finalPath)) {
      throw new CliError("file_exists", `${finalPath} already exists; not overwriting it.`, "Run the command again.");
    }

    for (let remaining = countdownSeconds; remaining > 0; remaining--) {
      this.event({ event: "countdown", remaining });
      await this.deps.sleep(1000, this.deps.signal);
      if (this.deps.signal.aborted) throw cancelled("during the countdown; nothing was recorded");
    }
    if (this.deps.signal.aborted) throw cancelled("before recording started; nothing was recorded");

    this.event({ event: "recording", id, durationSeconds, camera: camera.name, microphone: microphone?.name ?? null });
    let probe: Probe;
    try {
      const result = await this.exec(ffmpeg, args, {
        signal: this.deps.signal,
        // ffmpeg stops itself after --duration; this only catches a hung device.
        timeoutMs: (durationSeconds + 20) * 1000,
      });
      if (this.deps.signal.aborted) throw cancelled("while recording; the partial file was deleted");
      if (result.code !== 0 || !(await exists(tempPath))) {
        throw new CliError(
          "record_failed",
          `ffmpeg couldn't record (exit code ${result.code}).`,
          "Allow Camera and Microphone for the app running this command (System Settings › Privacy & Security), " +
            "check the device with `pudu devices`, or try another --fps or --size the camera supports.",
          logTail(result.stderr),
        );
      }
      this.event({ event: "saving", id });
      probe = await this.probe(ffprobe, tempPath);
      if (!probe.video) throw new CliError("record_failed", "The recording has no video stream.", null);
    } catch (error) {
      await fs.rm(tempPath, { force: true });
      throw error;
    }

    const thumbnailJpeg = await this.thumbnail(ffmpeg, tempPath, probe.durationMs, id);
    await this.library.save({
      id,
      createdAt,
      tempVideoPath: tempPath,
      durationMs: probe.durationMs,
      width: probe.video.width,
      height: probe.video.height,
      mimeType: probe.audio ? mimeType : RECORDED_MIME.silent,
      thumbnailJpeg,
    });
    if (title) await this.library.rename(id, title);
    const recording = await this.find(id);
    if (microphone && !probe.audio) {
      throw new CliError("no_audio", "Saved the video without sound. The microphone produced no audio track.",
        "Check microphone access and the selected input before trying again.", recording);
    }
    return { ...plan, recording, media: probe };
  }

  private resolveCamera(devices: DeviceList, choice: string): Device {
    if (isScreen(choice) || pickDevice(devices.screens, choice)) {
      throw usage(
        "screen_not_allowed",
        `"${choice}" is a screen, not a camera. pudu records the camera only.`,
        "Pick one of the cameras from `pudu devices`.",
        { cameras: devices.cameras },
      );
    }
    const camera = pickDevice(devices.cameras, choice);
    if (!camera) {
      throw usage("camera_not_found", `No camera matches "${choice}".`, "Pass an index or the exact name from `pudu devices`.", {
        cameras: devices.cameras,
      });
    }
    return camera;
  }

  private resolveMicrophone(devices: DeviceList, choice: string): Device {
    const microphone = pickDevice(devices.microphones, choice);
    if (!microphone) {
      throw usage(
        "mic_not_found",
        `No microphone matches "${choice}".`,
        "Pass an index or the exact name from `pudu devices`, or --mic none.",
        { microphones: devices.microphones },
      );
    }
    return microphone;
  }

  // A small JPEG for the library, a second in so the camera has adjusted to the
  // light. Without one the library shows a placeholder, so failure is fine.
  private async thumbnail(ffmpeg: string, video: string, durationMs: number, id: string): Promise<ArrayBuffer | null> {
    const file = path.join(this.dir, `.${id}.thumb.jpg`);
    try {
      const result = await this.exec(ffmpeg, frameArgs(video, Math.min(1000, durationMs / 2), file, 640), {
        timeoutMs: 15_000,
      });
      if (result.code !== 0) return null;
      const bytes = await fs.readFile(file);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    } catch {
      return null;
    } finally {
      await fs.rm(file, { force: true });
    }
  }

  private event(event: object): void {
    this.deps.stderr(`${JSON.stringify(event)}\n`);
  }

  // ── list, inspect, frame ──────────────────────────────────────────────

  private async list(values: Values): Promise<object> {
    const limit = numberOption(values, "limit", { min: 1, max: 1000 }, 20, true);
    const recordings = await this.library.list();
    return {
      library: this.dir,
      total: recordings.length,
      recordings: recordings.slice(0, limit).map((recording) => this.describe(recording)),
    };
  }

  private async inspect(id: string): Promise<object> {
    const recording = await this.find(id);
    return { recording, media: await this.probe(this.tool("ffprobe"), recording.path) };
  }

  private async frame(id: string, values: Values): Promise<object> {
    const atText = stringOption(values, "at");
    if (!atText) throw usage("missing_at", "Choose a time with --at <seconds|m:ss>.", "For example --at 2.5 or --at 1:05.");
    const atMs = parseTimestamp(atText);
    if (atMs === null) throw usage("bad_at", `--at must be seconds (2.5) or minutes:seconds (1:05), not "${atText}".`);
    const width = values.width === undefined ? null : numberOption(values, "width", { min: 16, max: 7680 }, null, true);

    const recording = await this.find(id);
    const media = await this.probe(this.tool("ffprobe"), recording.path);
    if (atMs >= media.durationMs) {
      throw usage("at_out_of_range", `--at ${atText} is past the end of the recording.`, `Pick a time before ${media.durationMs / 1000} s.`, {
        durationMs: media.durationMs,
      });
    }

    const out = await this.frameOutput(values, id, atMs);
    const staging = await fs.mkdtemp(path.join(path.dirname(out), ".pudu-frame-"));
    const file = path.join(staging, "frame" + path.extname(out).toLowerCase());
    try {
      const result = await this.exec(this.tool("ffmpeg"), frameArgs(recording.path, atMs, file, width), { timeoutMs: 30_000 });
      if (result.code !== 0 || !(await fs.stat(file).catch(() => null))?.size) {
        throw new CliError("frame_failed", `ffmpeg couldn't save the frame at ${atText}.`, "Try a slightly earlier --at.", logTail(result.stderr));
      }
      if (values.force === true) await fs.rename(file, out);
      else {
        try {
          await fs.copyFile(file, out, fs.constants.COPYFILE_EXCL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          throw usage("file_exists", `${out} already exists.`, "Pick another --out, or pass --force to replace it.");
        }
      }
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
    return { id, atMs, path: out };
  }

  private async frameOutput(values: Values, id: string, atMs: number): Promise<string> {
    const outText = stringOption(values, "out");
    if (!outText) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pudu-frame-"));
      return path.join(dir, `${id}-${atMs}ms.jpg`);
    }
    const out = path.resolve(outText);
    if (!/\.(jpe?g|png)$/i.test(out)) throw usage("bad_out", "--out must end in .jpg, .jpeg or .png.");
    const parent = path.dirname(out);
    await fs.mkdir(parent, { recursive: true });
    const [target, library] = await Promise.all([fs.stat(parent), fs.stat(this.dir)]);
    if (target.dev === library.dev && target.ino === library.ino) {
      throw usage("bad_out", "Save frames outside the library folder, so they can't replace a recording's files.");
    }
    return out;
  }

  private async find(id: string) {
    const recording = (await this.library.list()).find((candidate) => candidate.id === id);
    if (!recording) {
      throw new CliError("recording_not_found", `No recording with id "${id}" in ${this.dir}.`, "Run `pudu list` for ids.");
    }
    return this.describe(recording);
  }

  private describe(recording: Recording) {
    return {
      id: recording.id,
      title: recording.title,
      createdAt: recording.createdAt,
      durationMs: recording.durationMs,
      width: recording.width,
      height: recording.height,
      mimeType: recording.mimeType,
      sizeBytes: recording.sizeBytes,
      path: this.library.videoPath(recording.id, recording.mimeType),
      thumbnailPath: recording.thumbnailUrl ? path.join(this.dir, `${recording.id}.jpg`) : null,
    };
  }

  private async probe(ffprobe: string, file: string): Promise<Probe> {
    const result = await this.exec(ffprobe, probeArgs(file), { timeoutMs: 15_000 });
    try {
      if (result.code !== 0) throw new Error("ffprobe failed");
      return parseProbe(result.stdout);
    } catch {
      throw new CliError("probe_failed", `ffprobe couldn't read ${file}.`, "The file may be damaged or still being written.", logTail(result.stderr));
    }
  }
}

// AVFoundation parses leading numbers as indexes and matches names by prefix.
// Refuse ambiguous inputs rather than record a different device after a hotplug.
function checkDeviceName({ name }: Device, choices: Device[]) {
  if (/^(?:[+-]?\d|default|none|capture\s*screen)|:/i.test(name) ||
      "capturescreen".startsWith(name.toLowerCase().replace(/\s/g, "")) ||
      choices.filter((d) => d.name.startsWith(name)).length !== 1) {
    throw usage("unsafe_device_name", `ffmpeg cannot safely select "${name}" by name.`,
      "Choose a device with a unique, nonnumeric name.");
  }
}

function cancelled(when: string): CliError {
  return new CliError("cancelled", `Cancelled ${when}.`, null, null, EXIT.cancelled);
}

function stringOption(values: Values, name: string): string | undefined {
  const value = values[name];
  return typeof value === "string" ? value : undefined;
}

function numberOption(
  values: Values,
  name: string,
  range: { min: number; max: number },
  fallback: number | null,
  integer = false,
): number {
  const text = stringOption(values, name);
  if (text === undefined) {
    if (fallback !== null) return fallback;
    throw usage(`missing_${name}`, `--${name} is required (${range.min}–${range.max}).`, `Run \`pudu help\` for the options.`);
  }
  const value = Number(text);
  if (!text.trim() || !Number.isFinite(value) || value < range.min || value > range.max || (integer && !Number.isInteger(value))) {
    throw usage(`bad_${name}`, `--${name} must be ${integer ? "a whole number " : ""}from ${range.min} to ${range.max}, not "${text}".`);
  }
  return value;
}

async function exists(file: string): Promise<boolean> {
  return fs.stat(file).then(
    () => true,
    () => false,
  );
}
