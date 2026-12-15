import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type { Exec, ExecOptions } from "./media.ts";
import { EXIT, runCli } from "./run.ts";

// Stands in for ffmpeg and ffprobe on a Mac with two cameras, two screens and a
// microphone. Recording writes a placeholder MP4; probing describes it.
const LISTING = `[AVFoundation indev @ 0x1] AVFoundation video devices:
[AVFoundation indev @ 0x1] [0] FaceTime HD Camera
[AVFoundation indev @ 0x1] [1] Capture screen 0
[AVFoundation indev @ 0x1] AVFoundation audio devices:
[AVFoundation indev @ 0x1] [0] MacBook Pro Microphone`;

const PROBE = JSON.stringify({
  format: { duration: "3.000000", size: "11" },
  streams: [
    { codec_type: "video", codec_name: "h264", width: 1280, height: 720, avg_frame_rate: "30/1" },
    { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 1 },
  ],
});

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: ExecOptions | undefined;
}

let dir: string;
let calls: Call[];
let listing: string;
let captureBehaviour: "ok" | "fail" | "abort-mid" | "no-audio";
let controller: AbortController;
let errLines: string[];

const exec: Exec = async (command, args, options) => {
  calls.push({ command, args, options });
  const output = args.at(-1) ?? "";
  if (args.includes("-list_devices")) return { code: 1, stdout: "", stderr: listing };
  if (command.endsWith("ffprobe")) return { code: 0, stdout: captureBehaviour === "no-audio" ? PROBE.replace("audio", "unknown") : PROBE, stderr: "" };
  if (args.includes("-frames:v")) {
    if (captureBehaviour === "fail") return { code: 1, stdout: "", stderr: "Could not decode" };
    await fs.writeFile(output, "jpeg");
    return { code: 0, stdout: "", stderr: "" };
  }
  // A capture.
  if (captureBehaviour === "fail") return { code: 1, stdout: "", stderr: "[avfoundation] Selected framerate is not supported" };
  await fs.writeFile(output, "video-bytes");
  if (captureBehaviour === "abort-mid") controller.abort();
  return { code: 0, stdout: "", stderr: "" };
};

async function cli(argv: string[], env: Record<string, string> = {}) {
  let out = "";
  const code = await runCli({
    argv,
    env: { HOME: dir, PUDU_FFMPEG: "/fake/ffmpeg", PUDU_FFPROBE: "/fake/ffprobe", PUDU_LIBRARY_DIR: path.join(dir, "lib"), ...env },
    platform: "darwin",
    exec,
    stdout: (text) => (out += text),
    stderr: (text) => errLines.push(text.trim()),
    signal: controller.signal,
    sleep: async () => {},
  });
  const trimmed = out.trim();
  return { code, out, json: trimmed.startsWith("{") ? JSON.parse(trimmed) : null };
}

const record = (...extra: string[]) => cli(["record", "--camera", "0", "--mic", "0", "--duration", "3", ...extra]);

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pudu-cli-"));
  calls = [];
  listing = LISTING;
  captureBehaviour = "ok";
  controller = new AbortController();
  errLines = [];
});

afterEach(() => fs.rm(dir, { recursive: true, force: true }));

const libraryFiles = async () => (await fs.readdir(path.join(dir, "lib"))).sort();

describe("help", () => {
  test("lists every command", async () => {
    const { code, out } = await cli([]);
    expect(code).toBe(EXIT.ok);
    for (const command of ["devices", "record", "list", "inspect", "frame"]) expect(out).toContain(command);
  });

  test("each command has its own help", async () => {
    expect((await cli(["record", "--help"])).out).toContain("--camera <index|name>");
    expect((await cli(["help", "frame"])).out).toContain("--at <time>");
  });

  test("an unknown command or flag is a usage error in JSON", async () => {
    const unknown = await cli(["film"]);
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.json.error.code).toBe("unknown_command");
    const flag = await cli(["list", "--bogus"]);
    expect(flag.code).toBe(EXIT.usage);
    expect(flag.json.error).toMatchObject({ code: "bad_arguments", hint: "Run `pudu list --help`." });
  });
});

describe("devices", () => {
  test("lists cameras and microphones, keeping screens apart", async () => {
    const { code, json } = await cli(["devices"]);
    expect(code).toBe(EXIT.ok);
    expect(json.cameras).toEqual([{ index: 0, name: "FaceTime HD Camera" }]);
    expect(json.microphones).toEqual([{ index: 0, name: "MacBook Pro Microphone" }]);
    expect(json.screens).toEqual([{ index: 1, name: "Capture screen 0" }]);
  });

  test("explains that capture needs macOS", async () => {
    let out = "";
    const code = await runCli({
      argv: ["devices"],
      env: { HOME: dir },
      platform: "linux",
      exec,
      stdout: (text) => (out += text),
      stderr: () => {},
      signal: controller.signal,
      sleep: async () => {},
    });
    expect(code).toBe(EXIT.failed);
    expect(JSON.parse(out).error).toMatchObject({ code: "unsupported_platform", hint: expect.stringContaining("PUDU_CLI_SYNTHETIC") });
  });

  test("says how to install ffmpeg when it's missing", async () => {
    const { json } = await cli(["devices"], { PUDU_FFMPEG: "", PATH: path.join(dir, "empty") });
    // Homebrew's folders are searched too; on a machine without them, the error explains.
    if (json.ok) return;
    expect(json.error).toMatchObject({ code: "ffmpeg_not_found", hint: expect.stringContaining("brew install ffmpeg") });
  });
});

describe("record", () => {
  test("requires an explicit camera, mic and duration, and records nothing without them", async () => {
    expect((await cli(["record", "--mic", "0", "--duration", "3"])).json.error.code).toBe("missing_camera");
    expect((await cli(["record", "--camera", "0", "--duration", "3"])).json.error.code).toBe("missing_mic");
    expect((await cli(["record", "--camera", "0", "--mic", "0"])).json.error.code).toBe("missing_duration");
    expect(calls).toEqual([]);
  });

  test("bounds the duration and countdown", async () => {
    expect((await record("--duration", "601")).json.error.code).toBe("bad_duration");
    expect((await record("--countdown", "11")).json.error.code).toBe("bad_countdown");
    expect((await record("--countdown", "1.5")).json.error.code).toBe("bad_countdown");
    expect((await record("--size", "big")).json.error.code).toBe("bad_size");
    expect(calls).toEqual([]);
  });

  test("never records a screen as the camera", async () => {
    for (const camera of ["1", "Capture screen 0", "capture screen 7"]) {
      const { code, json } = await cli(["record", "--camera", camera, "--mic", "0", "--duration", "3"]);
      expect(code).toBe(EXIT.usage);
      expect(json.error.code).toBe("screen_not_allowed");
    }
    expect(calls.every((call) => call.args.includes("-list_devices"))).toBe(true);
  });

  test("refuses names ffmpeg could interpret as an index or a different device", async () => {
    for (const name of ["4K camera", "Capture"]) {
      listing = LISTING.replace("FaceTime HD Camera", name);
      expect((await record()).json.error.code).toBe("unsafe_device_name");
    }
    listing = LISTING.replace("AVFoundation audio devices:", "[2] FaceTime HD Camera 2\n[AVFoundation indev @ 0x1] AVFoundation audio devices:");
    expect((await record()).json.error.code).toBe("unsafe_device_name");
    expect(calls.every((call) => call.args.includes("-list_devices"))).toBe(true);
  });

  test("names the devices it knows when one doesn't match", async () => {
    const camera = await cli(["record", "--camera", "Webcam", "--mic", "0", "--duration", "3"]);
    expect(camera.json.error).toMatchObject({ code: "camera_not_found", details: { cameras: [{ index: 0, name: "FaceTime HD Camera" }] } });
    const mic = await cli(["record", "--camera", "0", "--mic", "9", "--duration", "3"]);
    expect(mic.json.error.code).toBe("mic_not_found");
  });

  test("counts down, records into the library and lists the take", async () => {
    const { code, json } = await record("--title", "Agent demo", "--countdown", "2");
    expect(code).toBe(EXIT.ok);
    expect(json.recording).toMatchObject({ title: "Agent demo", durationMs: 3000, width: 1280, height: 720 });
    expect(json.media.audio).toMatchObject({ codec: "aac" });

    const capture = calls.find((call) => call.args.includes("avfoundation") && !call.args.includes("-list_devices"));
    expect(capture?.args.join(" ")).toContain("-i FaceTime HD Camera:MacBook Pro Microphone");
    expect(capture?.args.join(" ")).toContain("-t 3");
    expect(errLines.map((line) => JSON.parse(line).event)).toEqual(["countdown", "countdown", "recording", "saving"]);

    const id = json.recording.id;
    expect(await libraryFiles()).toEqual([`${id}.jpg`, `${id}.json`, `${id}.mp4`]);
    const listed = await cli(["list"]);
    expect(listed.json).toMatchObject({ total: 1, recordings: [{ id, title: "Agent demo", path: json.recording.path }] });
  });

  test("reports missing mic audio but keeps the camera take", async () => {
    captureBehaviour = "no-audio";
    const { json } = await record();
    expect(json.error.code).toBe("no_audio");
    const saved = (await cli(["list"])).json.recordings;
    expect(saved[0].mimeType).toBe("video/mp4;codecs=avc1");
    expect(json.error.details.path).toBe(saved[0].path);
  });

  test("records without sound with --mic none", async () => {
    const { json } = await cli(["record", "--camera", "FaceTime HD Camera", "--mic", "none", "--duration", "2", "--countdown", "0"]);
    expect(json.ok).toBe(true);
    expect(json.microphone).toBeNull();
    expect(json.recording.mimeType).toBe("video/mp4;codecs=avc1");
    expect(errLines.map((line) => JSON.parse(line).event)).toEqual(["recording", "saving"]);
  });

  test("--dry-run prints the command and records nothing", async () => {
    const { json } = await record("--dry-run");
    expect(json).toMatchObject({ ok: true, dryRun: true, camera: { name: "FaceTime HD Camera" } });
    expect(json.command[0]).toBe("/fake/ffmpeg");
    expect(calls.map((call) => call.args.includes("-list_devices"))).toEqual([true]);
    expect(await fs.stat(path.join(dir, "lib")).catch(() => null)).toBeNull();
  });

  test("a PUDU_FFMPEG that doesn't exist is explained", async () => {
    const missing: Exec = async () => {
      throw Object.assign(new Error("spawn /nope/ffmpeg ENOENT"), { code: "ENOENT" });
    };
    let out = "";
    await runCli({
      argv: ["devices"],
      env: { HOME: dir, PUDU_FFMPEG: "/nope/ffmpeg" },
      platform: "darwin",
      exec: missing,
      stdout: (text) => (out += text),
      stderr: () => {},
      signal: controller.signal,
      sleep: async () => {},
    });
    expect(JSON.parse(out).error).toMatchObject({ code: "tool_not_runnable", hint: expect.stringContaining("PUDU_FFMPEG") });
  });

  test("cancelling during the countdown records nothing", async () => {
    controller.abort();
    const { code, json } = await record();
    expect(code).toBe(EXIT.cancelled);
    expect(json.error.code).toBe("cancelled");
    expect(calls.some((call) => call.args.includes("-t"))).toBe(false);
    expect(await libraryFiles()).toEqual([]);
  });

  test("cancelling while recording deletes the partial file", async () => {
    captureBehaviour = "abort-mid";
    const { code, json } = await record();
    expect(code).toBe(EXIT.cancelled);
    expect(json.error.message).toContain("partial file was deleted");
    expect(await libraryFiles()).toEqual([]);
  });

  test("a capture error explains permissions and keeps ffmpeg's log", async () => {
    captureBehaviour = "fail";
    const { code, json } = await record();
    expect(code).toBe(EXIT.failed);
    expect(json.error).toMatchObject({
      code: "record_failed",
      hint: expect.stringContaining("Privacy & Security"),
      details: expect.stringContaining("framerate is not supported"),
    });
    expect(await libraryFiles()).toEqual([]);
  });

  test("synthetic mode needs no devices and no macOS", async () => {
    let out = "";
    const code = await runCli({
      argv: ["record", "--camera", "0", "--mic", "0", "--duration", "1", "--countdown", "0"],
      env: { HOME: dir, PUDU_CLI_SYNTHETIC: "1", PUDU_FFMPEG: "/fake/ffmpeg", PUDU_FFPROBE: "/fake/ffprobe", PUDU_LIBRARY_DIR: path.join(dir, "lib") },
      platform: "linux",
      exec,
      stdout: (text) => (out += text),
      stderr: () => {},
      signal: controller.signal,
      sleep: async () => {},
    });
    const json = JSON.parse(out);
    expect(code).toBe(EXIT.ok);
    expect(json).toMatchObject({ synthetic: true, camera: { name: "Synthetic Camera" }, recording: { title: "Synthetic test recording" } });
    expect(calls.some((call) => call.args.includes("-list_devices"))).toBe(false);
    expect(calls.some((call) => call.args.includes("lavfi"))).toBe(true);
  });
});

describe("inspect and frame", () => {
  let id: string;
  beforeEach(async () => {
    id = (await record("--countdown", "0")).json.recording.id;
    calls = [];
  });

  test("inspect shows metadata and streams", async () => {
    const { json } = await cli(["inspect", id]);
    expect(json.recording.id).toBe(id);
    expect(json.media).toMatchObject({ durationMs: 3000, video: { codec: "h264", fps: 30 } });
  });

  test("an unknown id points at pudu list", async () => {
    const { code, json } = await cli(["inspect", "nope"]);
    expect(code).toBe(EXIT.failed);
    expect(json.error).toMatchObject({ code: "recording_not_found", hint: "Run `pudu list` for ids." });
  });

  test("saves a frame at a timestamp to a temp folder by default", async () => {
    const { json } = await cli(["frame", id, "--at", "1.5", "--width", "640"]);
    expect(json).toMatchObject({ ok: true, id, atMs: 1500 });
    expect(json.path).toStartWith(path.join(os.tmpdir(), "pudu-frame-"));
    expect(await fs.readFile(json.path, "utf8")).toBe("jpeg");
    expect(calls.at(-1)?.args).toContain("scale=640:-2");
    await fs.rm(path.dirname(json.path), { recursive: true });
  });

  test("refuses a time past the end", async () => {
    const { json } = await cli(["frame", id, "--at", "0:03"]);
    expect(json.error).toMatchObject({ code: "at_out_of_range", details: { durationMs: 3000 } });
  });

  test("a failed replacement leaves the previous frame intact", async () => {
    const out = path.join(dir, "keep.jpg");
    await fs.writeFile(out, "mine");
    captureBehaviour = "fail";
    const { json } = await cli(["frame", id, "--at", "1", "--out", out, "--force"]);
    expect(json.error.code).toBe("frame_failed");
    expect(await fs.readFile(out, "utf8")).toBe("mine");
  });

  test("never overwrites without --force, and never writes into the library", async () => {
    const out = path.join(dir, "frames", "f.png");
    await fs.mkdir(path.dirname(out));
    await fs.writeFile(out, "mine");
    const refused = await cli(["frame", id, "--at", "1", "--out", out]);
    expect(refused.json.error.code).toBe("file_exists");
    expect(await fs.readFile(out, "utf8")).toBe("mine");

    expect((await cli(["frame", id, "--at", "1", "--out", out, "--force"])).json.path).toBe(out);
    expect(await fs.readFile(out, "utf8")).toBe("jpeg");

    const intoLibrary = await cli(["frame", id, "--at", "1", "--out", path.join(dir, "lib", `${id}.jpg`)]);
    expect(intoLibrary.json.error.code).toBe("bad_out");
    const alias = path.join(dir, "alias");
    await fs.symlink(path.join(dir, "lib"), alias);
    const viaAlias = await cli(["frame", id, "--at", "1", "--out", path.join(alias, `${id}.jpg`), "--force"]);
    expect(viaAlias.json.error.code).toBe("bad_out");
  });
});
