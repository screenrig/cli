import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArgv } from "../argv.js";
import { transcodeOptionsFromArgs } from "../commands.js";
import { parseProbePayload } from "./ffmpeg.js";
import { boundedVideoSize, planVideoDelivery, validateVideoOutput, videoLevel, type VideoOptions } from "./video-profile.js";

const defaults: VideoOptions = { codec: "h264" };
function probe(video: Record<string, unknown> = {}, audio: Record<string, unknown> | false = {}) {
  return parseProbePayload(JSON.stringify({
    streams: [{ codec_type: "video", codec_name: "h264", codec_tag_string: "avc1", profile: "High", level: 42,
      width: 1920, height: 1080, avg_frame_rate: "30/1", pix_fmt: "yuv420p", field_order: "progressive",
      color_range: "tv", color_space: "bt709", color_transfer: "bt709", color_primaries: "bt709", ...video },
      ...(audio === false ? [] : [{ codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2, ...audio }])],
    format: { format_name: "mov,mp4,m4a", duration: "1" },
  }));
}

for (const [name, width, height, preset, expected] of [
  ["landscape", 3840, 2160, "signage-1080p30", [1920, 1080]],
  ["portrait", 2160, 3840, "signage-1080p30", [1080, 1920]],
  ["square 1080", 5000, 5000, "signage-1080p30", [1080, 1080]],
  ["square 4K", 5000, 5000, "signage-4k30", [2160, 2160]],
  ["ultrawide", 6000, 1000, "signage-4k30", [3840, 640]],
  ["odd aspect", 3841, 2160, "signage-4k30", [3840, 2158]],
  ["no upscale", 641, 481, "signage-1080p30", [640, 480]],
] as const) {
  test(`signage dimensions: ${name}`, () => {
    assert.deepEqual(boundedVideoSize(width, height, { ...defaults, preset }), { width: expected[0], height: expected[1] });
  });
}

for (const [name, width, height, expected] of [
  ["4K landscape", 3840, 2160, [1920, 1080]],
  ["4K portrait", 2160, 3840, [1080, 1920]],
  ["square", 4000, 4000, [1080, 1080]],
  ["ultrawide", 6000, 1000, [1920, 320]],
  ["1080p unchanged", 1920, 1080, [1920, 1080]],
  ["no upscale", 1280, 720, [1280, 720]],
] as const) {
  test(`default video fits 1920x1080: ${name}`, () => {
    assert.deepEqual(boundedVideoSize(width, height, defaults), { width: expected[0], height: expected[1] });
  });
}

test("the default delivers a 4K60 source as 1080p at the one 30 fps rate, level 4.2", () => {
  const result = planVideoDelivery(probe({ width: 3840, height: 2160, avg_frame_rate: "60/1" }), defaults);
  assert.deepEqual([result.width, result.height, result.fps, result.level], [1920, 1080, 30, "4.2"]);
});

test("--max-edge 3840 keeps 4K, within a 3840x2160 pixel budget that prevents a 3840-square decode surface", () => {
  assert.deepEqual(boundedVideoSize(3840, 2160, { ...defaults, maxEdge: 3840 }), { width: 3840, height: 2160 });
  const size = boundedVideoSize(3840, 3840, { ...defaults, maxEdge: 3840 });
  assert.equal(size.width, 2880);
  assert.equal(size.height, 2880);
  assert.ok(size.width * size.height <= 3840 * 2160);
});

test("explicit limits can tighten but never enlarge a preset", () => {
  const result = planVideoDelivery(probe({ width: 3840, height: 2160, avg_frame_rate: "60/1" }),
    { ...defaults, preset: "signage-1080p30", maxFps: 60, maxEdge: 1280 });
  assert.equal(result.width, 1280);
  assert.equal(result.height, 720);
  assert.equal(result.fps, 30);
  assert.equal(planVideoDelivery(probe(), { ...defaults, preset: "signage-4k30", maxFps: 24 }).fps, 24);
});

test("each preset is one size and one constant rate, in H.264 and in HEVC", () => {
  for (const [preset, width, height, fps, h264, hevc] of [
    ["signage-1080p30", 1920, 1080, 30, "4.2", "4.1"],
    ["signage-1080p60", 1920, 1080, 60, "4.2", "4.1"],
    ["signage-4k30", 3840, 2160, 30, "5.1", "5.1"],
  ] as const) {
    for (const source of ["24000/1001", "30/1", "50/1", "60/1"]) {
      for (const [codec, level] of [["h264", h264], ["hevc", hevc]] as const) {
        const result = planVideoDelivery(probe({ width: 3840, height: 2160, avg_frame_rate: source }), { ...defaults, codec, preset });
        assert.deepEqual([result.width, result.height, result.fps, result.level], [width, height, fps, level], `${preset} ${codec} ${source}`);
      }
    }
  }
  // --max-fps tightens 1080p60 but never lifts a 30 fps preset.
  assert.equal(planVideoDelivery(probe(), { ...defaults, preset: "signage-1080p60", maxFps: 30 }).fps, 30);
  assert.equal(planVideoDelivery(probe(), { ...defaults, preset: "signage-4k30", maxFps: 60 }).fps, 30);
});

test("every source frame rate is delivered at the one preset rate", () => {
  for (const source of ["24000/1001", "25/1", "30000/1001", "30/1", "50/1", "60/1"]) {
    const result = planVideoDelivery(probe({ width: 1920, height: 1080, avg_frame_rate: source }),
      { ...defaults, preset: "signage-1080p30" });
    assert.equal(result.fps, 30, source);
  }
  // A clip that already ran at 30 fps still passes; one that did not no longer validates as delivered.
  const delivery = planVideoDelivery(probe({ width: 1920, height: 1080, avg_frame_rate: "30000/1001" }), defaults);
  assert.equal(delivery.fps, 30);
});

test("H.264 level fits macroblocks, throughput and four DPB frames", () => {
  assert.equal(videoLevel("h264", 1920, 1080, 30).level, "4.2");
  assert.equal(videoLevel("h264", 3840, 2160, 30).level, "5.1");
  assert.equal(videoLevel("h264", 2160, 3840, 30).level, "5.1");
  assert.equal(videoLevel("h264", 3840, 2160, 60).level, "5.2");
  assert.equal(videoLevel("h264", 1920, 1080, 120).level, "5.1");
  assert.throws(() => videoLevel("h264", 3840, 2160, 120), /supported codec levels/);
  assert.throws(() => videoLevel("h264", 10000, 2, 1), /supported codec levels/);
});

test("HEVC levels start at the VBV-compatible 4.1 floor and reject excess throughput", () => {
  assert.equal(videoLevel("hevc", 1920, 1080, 30).level, "4.1");
  assert.equal(videoLevel("hevc", 1920, 1080, 60).level, "4.1");
  assert.equal(videoLevel("hevc", 1080, 1920, 60).level, "4.1");
  assert.equal(videoLevel("hevc", 3840, 2160, 30).level, "5.1");
  assert.equal(videoLevel("hevc", 3840, 2160, 120).level, "5.2");
  assert.throws(() => videoLevel("hevc", 3840, 2160, 240), /supported codec levels/);
});

test("unusable geometry and rates fail before an encode", () => {
  for (const size of [[0, 1080], [1, 1080], [Infinity, 1080], [999999, 2]]) {
    assert.throws(() => boundedVideoSize(size[0]!, size[1]!, defaults));
  }
  for (const fps of [0, -1, Infinity, NaN]) assert.throws(() => videoLevel("h264", 1920, 1080, fps));
});

test("output read-back rejects stale levels and invalid delivery fields", () => {
  const delivery = planVideoDelivery(probe(), defaults);
  validateVideoOutput(probe(), delivery, defaults);
  for (const bad of [
    { level: 31 }, { profile: "High 10" }, { codec_name: "hevc" }, { codec_tag_string: "other" },
    { pix_fmt: "yuv420p10le" }, { field_order: "tt" }, { width: 1918 }, { width: 1921 },
    { width: 3840, height: 3840 }, { avg_frame_rate: "60/1" }, { color_transfer: "smpte2084" },
    { side_data_list: [{ rotation: 90 }] },
  ]) assert.throws(() => validateVideoOutput(probe(bad), delivery, defaults), /delivery validation/);
  assert.throws(() => validateVideoOutput(probe({}, { channels: 6 }), delivery, defaults), /audio/);
  assert.throws(() => validateVideoOutput(probe({}, false), delivery, defaults), /audio/);
});

test("silent delivery rejects unexpected audio; absent HEVC scan metadata stays unknown", () => {
  const options = { ...defaults, codec: "hevc" as const, noAudio: true };
  const source = probe({ codec_name: "hevc", codec_tag_string: "hvc1", profile: "Main", level: 123, field_order: "unknown" }, false);
  const delivery = planVideoDelivery(source, options);
  validateVideoOutput(source, delivery, options);
  assert.equal(source.fieldOrder, "", "the probe normalizes unavailable fields; the envelope reports unknown");
  assert.throws(() => validateVideoOutput({ ...source, hasAudio: true }, delivery, options), /audio/);
  assert.throws(() => validateVideoOutput({ ...source, fieldOrder: "tt" }, delivery, options), /progressive/);
});

test("signage flags parse without consuming positional files", () => {
  const args = parseArgv(["media", "upload", "--context", "Test context.", "clip.mov", "--preset", "signage-1080p30", "--no-audio"]);
  assert.equal(args.positionals.at(-1), "clip.mov");
  const options = transcodeOptionsFromArgs(args);
  assert.equal(options.preset, "signage-1080p30");
  assert.equal(options.noAudio, true);
  assert.equal(options.codec, "h264");
  assert.equal(options.maxEdge, undefined, "no --max-edge leaves the 1920x1080 default to the video profile");
  assert.equal(options.maxFps, undefined, "no --max-fps leaves 30 fps, or the preset's rate, to the video profile");
  assert.equal(transcodeOptionsFromArgs(parseArgv(["media", "upload", "--context", "Test context.", "clip.mov", "--preset", "signage-1080p60", "--codec", "hevc"])).preset, "signage-1080p60");
  assert.equal(transcodeOptionsFromArgs(parseArgv(["media", "upload", "--context", "Test context.", "clip.mov", "--max-edge", "3840"])).maxEdge, 3840);
});
