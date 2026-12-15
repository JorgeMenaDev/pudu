import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
  SYNTHETIC_DEVICE_OUTPUT,
  captureArgs,
  findTool,
  frameArgs,
  parseDeviceList,
  parseProbe,
  parseTimestamp,
  pickDevice,
} from "./media.ts";

const LISTING = `[AVFoundation indev @ 0x7f8] AVFoundation video devices:
[AVFoundation indev @ 0x7f8] [0] FaceTime HD Camera
[AVFoundation indev @ 0x7f8] [1] Studio Display Camera
[AVFoundation indev @ 0x7f8] [2] Capture screen 0
[AVFoundation indev @ 0x7f8] [3] Capture screen 1
[AVFoundation indev @ 0x7f8] AVFoundation audio devices:
[AVFoundation indev @ 0x7f8] [0] MacBook Pro Microphone
[AVFoundation indev @ 0x7f8] [1] Studio Display Microphone
[in#0 @ 0x600] Error opening input: Input/output error
Error opening input file .`;

describe("parseDeviceList", () => {
  test("splits cameras, screens and microphones", () => {
    expect(parseDeviceList(LISTING)).toEqual({
      cameras: [
        { index: 0, name: "FaceTime HD Camera" },
        { index: 1, name: "Studio Display Camera" },
      ],
      screens: [
        { index: 2, name: "Capture screen 0" },
        { index: 3, name: "Capture screen 1" },
      ],
      microphones: [
        { index: 0, name: "MacBook Pro Microphone" },
        { index: 1, name: "Studio Display Microphone" },
      ],
    });
  });

  test("parses the synthetic listing the same way", () => {
    const list = parseDeviceList(SYNTHETIC_DEVICE_OUTPUT);
    expect(list.cameras.map((device) => device.name)).toEqual(["Synthetic Camera"]);
    expect(list.screens).toHaveLength(1);
  });
});

test("pickDevice matches an index or an exact name, nothing looser", () => {
  const { cameras, screens } = parseDeviceList(LISTING);
  expect(pickDevice(cameras, "1")?.name).toBe("Studio Display Camera");
  expect(pickDevice(cameras, "facetime hd camera")?.index).toBe(0);
  expect(pickDevice(cameras, "FaceTime")).toBeNull();
  expect(pickDevice(cameras, "2")).toBeNull();
  expect(pickDevice(screens, "2")?.name).toBe("Capture screen 0");
});

describe("captureArgs", () => {
  const base = {
    camera: { index: 1, name: "Studio Display Camera" },
    microphone: { index: 0, name: "MacBook Pro Microphone" },
    durationSeconds: 5,
    fps: 30,
    size: null,
    output: "/lib/.x.part.mp4",
    synthetic: false,
    platform: "darwin",
  };

  test("records the chosen camera and mic for a fixed time, never overwriting", () => {
    const args = captureArgs(base);
    expect(args.join(" ")).toContain("-f avfoundation -framerate 30 -thread_queue_size 1024 -i Studio Display Camera:MacBook Pro Microphone");
    expect(args.join(" ")).toContain("-t 5 -c:v h264_videotoolbox");
    expect(args.join(" ")).toContain("-c:a aac");
    expect(args.slice(-2)).toEqual(["-n", "/lib/.x.part.mp4"]);
    expect(args).not.toContain("-y");
  });

  test("leaves out the audio without a mic", () => {
    const args = captureArgs({ ...base, microphone: null, size: "1280x720" });
    expect(args.join(" ")).toContain("-video_size 1280x720 -thread_queue_size 1024 -i Studio Display Camera:none");
    expect(args).toContain("-an");
  });

  test("synthetic mode uses lavfi sources, not devices", () => {
    const args = captureArgs({ ...base, synthetic: true, platform: "linux" }).join(" ");
    expect(args).toContain("-f lavfi -i testsrc2=size=1280x720:rate=30 -f lavfi -i sine=");
    expect(args).not.toContain("avfoundation");
    expect(args).toContain("-c:v libx264");
  });
});

test("parseProbe reads duration, video and audio", () => {
  const probe = parseProbe(
    JSON.stringify({
      format: { duration: "4.233000", size: "123456" },
      streams: [
        { codec_type: "video", codec_name: "h264", width: 1280, height: 720, avg_frame_rate: "30000/1001" },
        { codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 1 },
      ],
    }),
  );
  expect(probe).toEqual({
    durationMs: 4233,
    sizeBytes: 123456,
    video: { codec: "h264", width: 1280, height: 720, fps: 29.97 },
    audio: { codec: "aac", sampleRate: 48000, channels: 1 },
  });
  expect(parseProbe(JSON.stringify({ format: {}, streams: [] }))).toMatchObject({ durationMs: 0, video: null, audio: null });
});

test("parseTimestamp takes seconds or minutes:seconds", () => {
  expect(parseTimestamp("2.5")).toBe(2500);
  expect(parseTimestamp("1:05.5")).toBe(65_500);
  expect(parseTimestamp("0")).toBe(0);
  expect(parseTimestamp("1:75")).toBeNull();
  expect(parseTimestamp("-1")).toBeNull();
  expect(parseTimestamp("abc")).toBeNull();
});

test("frameArgs seeks, grabs one frame and refuses to overwrite", () => {
  expect(frameArgs("/v.mp4", 1500, "/out/f.png", 640)).toEqual([
    "-hide_banner", "-loglevel", "error", "-ss", "1.500", "-i", "/v.mp4", "-frames:v", "1", "-vf", "scale=640:-2", "-n", "/out/f.png",
  ]);
  expect(frameArgs("/v.mp4", 0, "/out/f.jpg", null)).toContain("-q:v");
});

test("findTool prefers the env override, then PATH and the extra folders", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pudu-tool-"));
  try {
    const bin = path.join(dir, "ffprobe");
    await fs.writeFile(bin, "#!/bin/sh\n", { mode: 0o755 });
    expect(findTool("ffprobe", { PUDU_FFPROBE: "/custom/ffprobe", PATH: dir }, [])).toBe("/custom/ffprobe");
    expect(findTool("ffprobe", { PATH: `/nowhere:${dir}` }, [])).toBe(bin);
    expect(findTool("ffprobe", { PATH: "/nowhere" }, [dir])).toBe(bin);
    expect(findTool("ffmpeg", { PATH: dir }, [])).toBeNull();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
