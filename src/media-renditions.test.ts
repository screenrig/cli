import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { uploadCompatibleVideo, type MediaFileUploadInput, type MediaFileUploadResult } from "./media-upload.js";
import { CliError, usageError } from "./problems.js";
import { testTemp } from "./test-temp.js";

async function fixture(t: TestContext) {
  const dir = await testTemp("media-renditions-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourcePath = path.join(dir, "menu.mp4");
  await writeFile(sourcePath, "input for the deterministic encoder");
  return { sourcePath, idempotencyKey: "video-encode-request", transcodeOptions: { codec: "h264" } } as MediaFileUploadInput;
}

function ready(input: MediaFileUploadInput, width = 1920): MediaFileUploadResult {
  const id = `med_${input.transcodeOptions.codec}`;
  return { mediaId: id, media: { id, width, height: 1080, duration_ms: 15000, primitive: "video",
    codecs: input.transcodeOptions.codec === "h264" ? "avc1.64,mp4a.40" : "hvc1.1.6" } } as unknown as MediaFileUploadResult;
}

test("mixed fleet upload derives two stable, independent keys and a playable pair", async t => {
  const input = await fixture(t);
  const calls: MediaFileUploadInput[] = [];
  const upload = async (next: MediaFileUploadInput) => { calls.push(next); return ready(next); };
  const result = await uploadCompatibleVideo(input, upload);
  assert.deepEqual(result.selector, { by: "ids", media_ids: ["med_h264", "med_hevc"], one_at_a_time: true, renditions: true });
  await uploadCompatibleVideo(input, upload);
  assert.notEqual(calls[0]!.idempotencyKey, calls[1]!.idempotencyKey);
  assert.equal(calls[0]!.idempotencyKey, calls[2]!.idempotencyKey);
  assert.equal(calls[1]!.idempotencyKey, calls[3]!.idempotencyKey);
  assert.ok(calls.every(call => call.requireMedia));
});

test("a failed second upload reports the first asset and refuses mismatched frames", async t => {
  const input = await fixture(t);
  await assert.rejects(uploadCompatibleVideo(input, async next => {
    if (next.transcodeOptions.codec === "hevc") throw usageError("Unavailable");
    return ready(next);
  }), (err: unknown) => err instanceof CliError && err.warnings.some(item => item.message.includes("med_h264")));
  await assert.rejects(uploadCompatibleVideo(input, async next => ready(next, next.transcodeOptions.codec === "hevc" ? 640 : 1920)), /do not form/);
  await assert.rejects(uploadCompatibleVideo({ ...input, noWait: true }), /processing enabled/);
  await assert.rejects(uploadCompatibleVideo({ ...input, sourcePath: "image.png" }), /one video/);
  await assert.rejects(uploadCompatibleVideo(input, async next => {
    await writeFile(input.sourcePath, "mutated");
    return ready(next);
  }), /changed after hashing/);
});
