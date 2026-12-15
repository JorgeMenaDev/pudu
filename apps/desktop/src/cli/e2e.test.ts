import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { findTool } from "./media.ts";

// The whole CLI against the real ffmpeg, with a test pattern and a tone instead
// of a camera and a microphone. Opt-in, so `bun test` never depends on ffmpeg:
//   PUDU_E2E=1 bun test apps/desktop/src/cli/e2e.test.ts
const enabled = process.env.PUDU_E2E === "1" && findTool("ffmpeg", process.env) !== null && findTool("ffprobe", process.env) !== null;

let dir: string;
const cliPath = path.join(import.meta.dir, "pudu.ts");

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pudu-e2e-"));
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

async function pudu(...argv: string[]) {
  const child = Bun.spawn([process.execPath, cliPath, ...argv], {
    env: { ...process.env, PUDU_CLI_SYNTHETIC: "1", PUDU_LIBRARY_DIR: path.join(dir, "lib") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, json: JSON.parse(out), err };
}

test.skipIf(!enabled)(
  "records a synthetic take, lists it, inspects it and grabs a frame",
  async () => {
    const recorded = await pudu("record", "--camera", "0", "--mic", "0", "--duration", "2", "--countdown", "1", "--size", "640x360");
    expect(recorded.code).toBe(0);
    expect(recorded.err).toContain('"event":"countdown"');
    const id = recorded.json.recording.id;
    expect(recorded.json.media).toMatchObject({ video: { codec: "h264", width: 640, height: 360 }, audio: { codec: "aac" } });
    expect(recorded.json.recording.durationMs).toBeGreaterThan(1500);
    expect(recorded.json.recording.thumbnailPath).not.toBeNull();

    const listed = await pudu("list");
    expect(listed.json.recordings.map((recording: { id: string }) => recording.id)).toEqual([id]);

    const inspected = await pudu("inspect", id);
    expect(inspected.json.media.audio.channels).toBe(1);

    const out = path.join(dir, "frames", "one.png");
    const frame = await pudu("frame", id, "--at", "1", "--out", out);
    expect(frame.json).toMatchObject({ ok: true, path: out });
    expect((await fs.readFile(out)).subarray(1, 4).toString()).toBe("PNG");
    expect((await pudu("frame", id, "--at", "1", "--out", out)).json.error.code).toBe("file_exists");
  },
  60_000,
);
