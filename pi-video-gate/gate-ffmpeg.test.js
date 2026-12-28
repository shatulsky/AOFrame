/* server.js against the real ffmpeg and ffprobe, on small generated clips.
 * Immich and the frame stay fake (see gate-fixture.js). The whole file skips
 * only when ffmpeg is not installed; a missing ffprobe fails it.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ASSET, NEW_ASSET, fakeFetch, makeGate, listen, quiet } = require("./gate-fixture");

const missing = (cmd) => childProcess.spawnSync(cmd, ["-version"]).error?.code === "ENOENT";
const skip = missing("ffmpeg") && "ffmpeg is not installed";

// server.js starts the encode under nice. Windows has no nice: run ffmpeg directly there.
const hasNice = !missing("nice");
const realExec = {
	fn: (cmd, args, ...rest) => (cmd === "nice" && !hasNice
		? childProcess.execFile(args[2], args.slice(3), ...rest)
		: childProcess.execFile(cmd, args, ...rest)),
};

function ffmpeg(args) {
	childProcess.execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
}

// A flat 75 % grey clip encoded as HDR, with white at 203 nits as phones do.
function makeHdrGrey(file, transfer, { fps = 60, pixFmt = "yuv420p10le" } = {}) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	childProcess.execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=0xbfbfbf:s=96x64:r=${fps}:d=1`,
		"-vf", `format=gbrpf32le,setparams=color_primaries=bt709:color_trc=bt709:colorspace=gbr,zscale=t=linear,zscale=p=bt2020:t=${transfer}:m=bt2020nc:r=tv:npl=203,format=${pixFmt}`,
		"-c:v", "libx264", file]);
}

// The transfer tag of a clip and the luma of its first pixel.
function greyOf(file) {
	const probe = childProcess.execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer", "-of", "csv=p=0", file]);
	const luma = childProcess.execFileSync("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"])[0];
	return { transfer: String(probe).trim().replace(/,$/, ""), luma };
}

// A testsrc clip; the file extension picks the container.
function makeClip(file, { fps = 30, seconds = 1, audio = false, codec = "libx264", extra = [] } = {}) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	ffmpeg([
		"-f", "lavfi", "-i", `testsrc=size=96x64:rate=${fps}:duration=${seconds}`,
		...(audio ? ["-f", "lavfi", "-i", `sine=duration=${seconds}`, "-c:a", "aac"] : []),
		"-c:v", codec, "-pix_fmt", "yuv420p", ...extra, file,
	]);
}

// The streams of a file as ffprobe reports them, keyed by "video" / "audio".
function streams(file) {
	const out = childProcess.execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,avg_frame_rate,pix_fmt", "-of", "json", file]);
	return Object.fromEntries(JSON.parse(out).streams.map((s) => [s.codec_type, s]));
}

// An Immich that keeps the bytes of the uploaded replacement.
function immich() {
	const uploads = [];
	const fetch = fakeFetch({
		[`GET /api/assets/${ASSET}`]: () => ({ body: { type: "VIDEO", originalPath: "/data/upload/clip.mp4" } }),
		"POST /api/assets": async (init) => {
			uploads.push(Buffer.from(await init.body.get("assetData").arrayBuffer()));
			return { body: { id: NEW_ASSET } };
		},
		"DELETE /api/assets": () => ({}),
		"PUT /api/jobs/videoConversion": () => ({}),
	});
	return { fetch, uploads };
}

async function processClip(t, clipOptions) {
	const lines = quiet(t);
	const { fetch, uploads } = immich();
	const g = makeGate(t, { exec: realExec, fetch });
	const source = path.join(g.libraryDir, "upload", "clip.mp4");
	makeClip(source, clipOptions);
	g.gate.enqueue(ASSET);
	await g.gate.whenIdle();
	assert.deepEqual(lines.error, []);
	return { g, lines, uploads };
}

// The video and audio streams of the replacement the gate uploaded.
function uploadedStreams({ g, uploads }) {
	assert.equal(uploads.length, 1);
	const file = path.join(g.root, "uploaded.mp4");
	fs.writeFileSync(file, uploads[0]);
	return streams(file);
}

test("a 60 fps upload is replaced by a 30 fps H.264 copy that keeps its audio", { skip }, async (t) => {
	const run = await processClip(t, { fps: 60, audio: true });
	assert.ok(run.lines.log.some((line) => line.includes("is 60.00fps - normalizing")), "probed fps");
	const { video, audio } = uploadedStreams(run);
	assert.equal(video.avg_frame_rate, "30/1");
	assert.equal(video.codec_name, "h264");
	assert.equal(audio.codec_name, "aac");
});

// The frame shows no picture for 10-bit video. A 4:4:4 source can also have an
// odd size, which the 4:2:0 output cannot hold.
test("a 10-bit upload of an odd size is replaced by an 8-bit 4:2:0 copy", { skip }, async (t) => {
	const run = await processClip(t, { fps: 60, extra: ["-vf", "scale=97:65", "-pix_fmt", "yuv444p10le"] });
	assert.equal(uploadedStreams(run).video.pix_fmt, "yuv420p");
});

// Without tonemapping the frame shows HDR dull and dark.
for (const transfer of ["arib-std-b67", "smpte2084"]) {
	test(`a 60 fps HDR upload (${transfer}) is replaced by a tonemapped BT.709 copy`, { skip }, async (t) => {
		const lines = quiet(t);
		const { fetch, uploads } = immich();
		const g = makeGate(t, { exec: realExec, fetch });
		const source = path.join(g.libraryDir, "upload", "clip.mp4");
		makeHdrGrey(source, transfer);
		g.gate.enqueue(ASSET);
		await g.gate.whenIdle();
		assert.deepEqual(lines.error, []);
		const file = path.join(g.root, "uploaded.mp4");
		fs.writeFileSync(file, uploads[0]);
		const grey = greyOf(file);
		assert.equal(grey.transfer, "bt709");
		assert.ok(Math.abs(grey.luma - 180) <= 6, `luma ${grey.luma}`);
	});
}

// Immich does not transcode for the transfer alone, so the gate must not serve
// such an original. The frame rate is under the cap and stays.
for (const transfer of ["arib-std-b67", "smpte2084"]) {
	test(`a 25 fps 8-bit HDR upload (${transfer}) is replaced by a tonemapped BT.709 copy`, { skip }, async (t) => {
		const lines = quiet(t);
		const { fetch, uploads } = immich();
		const g = makeGate(t, { exec: realExec, fetch });
		const source = path.join(g.libraryDir, "upload", "clip.mp4");
		makeHdrGrey(source, transfer, { fps: 25, pixFmt: "yuv420p" });
		assert.equal(streams(source).video.pix_fmt, "yuv420p");
		assert.equal(greyOf(source).transfer, transfer);
		g.gate.enqueue(ASSET);
		await g.gate.whenIdle();
		assert.deepEqual(lines.error, []);
		assert.equal(fs.existsSync(path.join(g.stateDir, "confirmed.json")), false);
		assert.equal(uploadedStreams({ g, uploads }).video.avg_frame_rate, "25/1");
		const grey = greyOf(path.join(g.root, "uploaded.mp4"));
		assert.equal(grey.transfer, "bt709");
		assert.ok(Math.abs(grey.luma - 180) <= 6, `luma ${grey.luma}`);

		// The replacement's own webhook finds it safe: no second replacement.
		fs.writeFileSync(source, uploads[0]);
		g.gate.enqueue(ASSET);
		await g.gate.whenIdle();
		assert.equal(uploads.length, 1);
		assert.ok(fs.existsSync(path.join(g.stateDir, "confirmed.json")));
	});
}

// The real tag, as an iPhone writes it.
test("a 60 fps Live Photo clip is left for its still", { skip }, async (t) => {
	const extra = ["-movflags", "use_metadata_tags", "-metadata", "com.apple.quicktime.content.identifier=1B2C-CID"];
	const { lines, uploads } = await processClip(t, { fps: 60, extra });
	assert.ok(lines.log.some((line) => line.includes("is a Live Photo clip")), lines.log.join("\n"));
	assert.equal(uploads.length, 0);
});

test("an NTSC 29.97 fps upload is probed as such and left alone", { skip }, async (t) => {
	const { g, lines, uploads } = await processClip(t, { fps: "30000/1001" });
	assert.ok(lines.log.some((line) => line.includes("already 29.97fps")), "probed fps");
	assert.equal(uploads.length, 0);
	assert.ok(fs.existsSync(path.join(g.stateDir, "confirmed.json")));
});

test("a 10-bit 30 fps upload is left to Immich's transcode, not served raw", { skip }, async (t) => {
	const { g, lines, uploads } = await processClip(t, { extra: ["-pix_fmt", "yuv420p10le"] });
	assert.ok(lines.log.some((line) => line.includes("is yuv420p10le")), lines.log.join("\n"));
	assert.equal(uploads.length, 0);
	assert.equal(fs.existsSync(path.join(g.stateDir, "confirmed.json")), false);
});

// faststart puts the index first, so a cut file still has "moov" and only the
// box sizes show that the media is short.
for (const [layout, extra] of [["index at the end", []], ["index first", ["-movflags", "+faststart"]]]) {
	test(`the gate serves a whole transcode and refuses a truncated one (${layout})`, { skip }, async (t) => {
		quiet(t);
		const g = makeGate(t, { exec: realExec, now: Date.now() + 60_000 });
		const file = path.join(g.libraryDir, "encoded-video", "lib-1", ASSET.slice(0, 2), ASSET.slice(2, 4), `${ASSET}.mp4`);
		makeClip(file, { extra });
		const url = `${await listen(t, g.gate.app)}/video/${ASSET}`;
		const whole = fs.readFileSync(file);
		const served = await fetch(url);
		assert.equal(served.status, 200);
		assert.deepEqual(Buffer.from(await served.arrayBuffer()), whole);
		fs.truncateSync(file, whole.length - 100);
		assert.equal((await fetch(url)).status, 404);
	});
}

// A camera stream on a loopback server: the capture's reconnect options only
// exist for a network input. MPEG-4 video, so a re-encode to H.264 would show.
async function camera(t, dir) {
	const source = path.join(dir, "camera.ts");
	const film = (fps) => makeClip(source, { fps, seconds: 32, audio: true, codec: "mpeg4" });
	film(10);
	const url = await listen(t, (req, res) => res.end(fs.readFileSync(source)));
	return { url: `${url}/camera.ts`, film };
}

test("two captures of the same footage give identical bytes, so the second counts as frozen", { skip }, async (t) => {
	const lines = quiet(t);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "camera-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const cam = await camera(t, dir);
	const g = makeGate(t, { exec: realExec, config: { webcams: [{ id: "harbor", streamUrl: cam.url, label: "Harbor" }] } });
	const url = await listen(t, g.gate.app);
	const status = async () => (await (await fetch(`${url}/webcam/status`)).json()).cameras[0];
	const clip = path.join(g.stateDir, "webcam-cache", "harbor.mp4");

	await g.gate.captureWebcamCycle();
	const first = await status();
	assert.ok(first.available, lines.warn.join("\n"));
	assert.ok(Math.abs(first.durationSec - 30) < 1, `30 s of the 32 s stream, got ${first.durationSec}`);
	const { video, audio } = streams(clip);
	assert.equal(video.codec_name, "mpeg4", "stream copy");
	assert.equal(audio, undefined, "no sound");

	g.clock.ms += 60_000;
	await g.gate.captureWebcamCycle();
	assert.ok(lines.warn.some((line) => line.includes("looks frozen")), lines.warn.join("\n"));
	assert.equal((await status()).lastSuccessAt, first.lastSuccessAt);

	cam.film(12);
	g.clock.ms += 60_000;
	await g.gate.captureWebcamCycle();
	assert.equal((await status()).lastSuccessAt, g.clock.ms);
});

// The tonemap filter refuses an odd 4:2:0 size and unnamed primaries.
const HDR_ODD = "scale=97:65,format=yuv420p10le,setparams=color_primaries=unknown:color_trc=arib-std-b67:colorspace=bt2020nc";

test("a 60 fps HDR upload of an odd size with untagged primaries is tonemapped", { skip }, async (t) => {
	const run = await processClip(t, { fps: 60, codec: "libvpx-vp9", extra: ["-vf", HDR_ODD, "-pix_fmt", "yuv420p10le"] });
	assert.equal(run.uploads.length, 1);
	const file = path.join(run.g.root, "uploaded.mp4");
	fs.writeFileSync(file, run.uploads[0]);
	assert.equal(greyOf(file).transfer, "bt709");
});
