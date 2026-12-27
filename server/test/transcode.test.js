/* transcodeVideo() of routes/photos.js against the real ffmpeg and ffprobe.
 * Skips only when ffmpeg is not installed; a missing ffprobe fails it.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { transcodeVideo } = require("../routes/photos");

const skip = spawnSync("ffmpeg", ["-version"]).error?.code === "ENOENT" && "ffmpeg is not installed";

// Transcodes a 1 s, 60 fps testsrc clip with a sine track and returns the
// video and audio streams of the result.
async function transcoded(t, { size = "96x64", pixFmt }) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcode-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const input = path.join(dir, "in.mp4");
	const output = path.join(dir, "out.mp4");
	execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `testsrc=size=${size}:rate=60:duration=1`,
		"-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac", "-c:v", "libx264", "-pix_fmt", pixFmt, input]);
	await transcodeVideo(input, output);
	const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,avg_frame_rate,pix_fmt,width,height", "-of", "json", output]);
	return JSON.parse(probe).streams;
}

test("an uploaded 10-bit 60 fps video becomes 8-bit H.264 at 30 fps with its audio", { skip }, async (t) => {
	const [video, audio] = await transcoded(t, { pixFmt: "yuv420p10le" });
	assert.equal(video.codec_name, "h264");
	assert.equal(video.pix_fmt, "yuv420p");
	assert.equal(video.avg_frame_rate, "30/1");
	assert.equal(audio.codec_name, "aac");
});

// A flat 75 % grey clip encoded as HDR, with white at 203 nits as phones do.
function makeHdrGrey(file, transfer) {
	execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0xbfbfbf:s=96x64:r=60:d=1",
		"-vf", `format=gbrpf32le,setparams=color_primaries=bt709:color_trc=bt709:colorspace=gbr,zscale=t=linear,zscale=p=bt2020:t=${transfer}:m=bt2020nc:r=tv:npl=203,format=yuv420p10le`,
		"-c:v", "libx264", file]);
}

// The transfer tag of a clip and the luma of its first pixel.
function greyOf(file) {
	const probe = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer", "-of", "csv=p=0", file]);
	const luma = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"])[0];
	return { transfer: String(probe).trim().replace(/,$/, ""), luma };
}

// Without tonemapping the frame shows HDR dull and dark.
for (const transfer of ["arib-std-b67", "smpte2084"]) {
	test(`an uploaded HDR video (${transfer}) is tonemapped to BT.709`, { skip }, async (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcode-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const input = path.join(dir, "in.mp4");
		const output = path.join(dir, "out.mp4");
		makeHdrGrey(input, transfer);
		await transcodeVideo(input, output);
		const grey = greyOf(output);
		assert.equal(grey.transfer, "bt709");
		assert.ok(Math.abs(grey.luma - 180) <= 6, `luma ${grey.luma}`);
	});
}

// A 4:4:4 source can have an odd size, which the 4:2:0 output cannot hold.
test("an uploaded video of an odd size is rounded up to an even size", { skip }, async (t) => {
	const [video] = await transcoded(t, { size: "97x65", pixFmt: "yuv444p10le" });
	assert.deepEqual([video.width, video.height, video.pix_fmt], [98, 66, "yuv420p"]);
});

// Rounding down would give 0, which the scale filter reads as "keep the size".
test("an uploaded video 1 pixel wide is widened to 2", { skip }, async (t) => {
	const [video] = await transcoded(t, { size: "1x64", pixFmt: "yuv444p" });
	assert.deepEqual([video.width, video.height, video.pix_fmt], [2, 64, "yuv420p"]);
});

// The tonemap filter refuses an odd 4:2:0 size and unnamed primaries.
const HDR_ODD = "scale=97:65,format=yuv420p10le,setparams=color_primaries=unknown:color_trc=arib-std-b67:colorspace=bt2020nc";

test("an HDR video of an odd size with untagged primaries is tonemapped", { skip }, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcode-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	// H.264 cannot hold an odd 4:2:0 size; FFV1 can.
	const input = path.join(dir, "in.mkv");
	const output = path.join(dir, "out.mp4");
	execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=96x64:rate=60:duration=1", "-vf", HDR_ODD, "-c:v", "ffv1", input]);
	await transcodeVideo(input, output);
	assert.equal(greyOf(output).transfer, "bt709");
});
