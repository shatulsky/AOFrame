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

test("an uploaded 10-bit 60 fps video becomes H.264 at 30 fps with its audio", { skip }, async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcode-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const input = path.join(dir, "in.mp4");
	const output = path.join(dir, "out.mp4");
	execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=96x64:rate=60:duration=1",
		"-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac", "-c:v", "libx264", "-pix_fmt", "yuv420p10le", input]);
	await transcodeVideo(input, output);
	const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,avg_frame_rate", "-of", "json", output]);
	const [video, audio] = JSON.parse(probe).streams;
	assert.equal(video.codec_name, "h264");
	assert.equal(video.avg_frame_rate, "30/1");
	assert.equal(audio.codec_name, "aac");
});
