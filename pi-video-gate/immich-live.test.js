/* Opt-in live check of the Immich contract: server.js against a real Immich,
 * and its library. It finds a renamed API field after an Immich upgrade, which
 * the fakes cannot.
 *
 *   IMMICH_LIVE=1 node --test immich-live.test.js
 *
 * Run it on the Immich host (needs ffmpeg and ffprobe there). It reads
 * config.json, or the file that IMMICH_LIVE_CONFIG names. Without IMMICH_LIVE=1
 * it skips.
 *
 * It uploads a small still and clip of its own, lets the gate replace the clip
 * as a Live Photo clip, and deletes by id only the assets it created.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createGate } = require("./server");

const skip = process.env.IMMICH_LIVE !== "1" && "set IMMICH_LIVE=1 to run against a real Immich";
// The deployed gate also gets the upload webhook. It must be done with an
// asset before this check deletes it.
const SETTLE_MS = Number(process.env.IMMICH_LIVE_SETTLE_MS ?? 15_000);
const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

test("the gate replaces a Live Photo clip in a real Immich", { skip, timeout: 180_000 }, async (t) => {
	const config = JSON.parse(fs.readFileSync(process.env.IMMICH_LIVE_CONFIG || path.join(__dirname, "config.json"), "utf8"));
	const base = config.immichBaseUrl || "http://localhost:2283";
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "immich-live-"));
	t.after(() => fs.rmSync(work, { recursive: true, force: true }));

	const api = (method, urlPath, body) => fetch(`${base}${urlPath}`, {
		method,
		headers: { "x-api-key": config.apiKey, ...(body && !(body instanceof FormData) && { "Content-Type": "application/json" }) },
		body: body && (body instanceof FormData ? body : JSON.stringify(body)),
	});
	const getAsset = async (id) => {
		const response = await api("GET", `/api/assets/${id}`);
		assert.ok(response.ok, `GET /api/assets/${id} failed: ${response.status}`);
		return response.json();
	};
	// True when Immich no longer has the asset. A forced delete ends in a job.
	const isGone = async (id) => {
		for (const end = Date.now() + 30_000; ; await new Promise((resolve) => setTimeout(resolve, 500))) {
			// Immich answers 400 for an id that it does not have. Another
			// error says nothing about the asset.
			if ([400, 404].includes((await api("GET", `/api/assets/${id}`)).status)) return true;
			if (Date.now() > end) return false;
		}
	};

	// Every id that this run created, the gate's replacement included.
	const created = [];
	t.after(async () => {
		if (created.length === 0) return;
		await settle();
		for (const id of created) {
			// Fails for the clip that the gate already deleted.
			await api("DELETE", "/api/assets", { ids: [id], force: true });
		}
		for (const id of created) assert.ok(await isGone(id), `the test asset ${id} is still in Immich: delete it by hand`);
	});

	// The gate's own calls, recorded. The one change: its forced video
	// conversion transcodes the whole library again, so here it takes only
	// the missing ones.
	const jobCalls = [];
	const gateFetch = async (url, init = {}) => {
		const isJob = url.endsWith("/api/jobs/videoConversion");
		const response = await fetch(url, isJob ? { ...init, body: JSON.stringify({ ...JSON.parse(init.body), force: false }) } : init);
		if (isJob) jobCalls.push(response.status);
		if (init.method === "POST" && url === `${base}/api/assets` && response.ok) {
			const upload = await response.clone().json();
			if (upload.status === "created") created.push(upload.id);
		}
		return response;
	};
	const execFile = (cmd, args, ...rest) => {
		// Windows has no nice: run ffmpeg directly there.
		if (cmd === "nice" && process.platform === "win32") return childProcess.execFile(args[2], args.slice(3), ...rest);
		return childProcess.execFile(cmd, args, ...rest);
	};

	const upload = async (file, type, takenAt) => {
		const form = new FormData();
		form.append("fileCreatedAt", takenAt);
		form.append("fileModifiedAt", takenAt);
		form.append("filename", path.basename(file));
		form.append("assetData", new Blob([fs.readFileSync(file)], { type }), path.basename(file));
		const response = await api("POST", "/api/assets", form);
		assert.ok(response.ok, `upload failed: ${response.status} ${await response.clone().text()}`);
		const json = await response.json();
		assert.equal(json.status, "created", "Immich did not create a new asset");
		created.push(json.id);
		return json.id;
	};

	// Unique content: Immich answers a known checksum with the existing asset.
	const unique = crypto.randomUUID();
	const takenAt = "2000-01-01T12:00:00.000Z";
	const stillFile = path.join(work, `live-check-${unique}.jpg`);
	const clipFile = path.join(work, `live-check-${unique}.mp4`);
	const ffmpeg = (...args) => childProcess.execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
	ffmpeg("-f", "lavfi", "-i", "testsrc=size=96x64", "-frames:v", "1", stillFile);
	fs.appendFileSync(stillFile, unique);
	// 24 fps: the deployed gate leaves it alone, the gate under test replaces it.
	ffmpeg("-f", "lavfi", "-i", "testsrc=size=96x64:rate=24:duration=1", "-pix_fmt", "yuv420p",
		"-movflags", "use_metadata_tags", "-metadata", "com.apple.quicktime.content.identifier=" + unique, clipFile);

	const stillId = await upload(stillFile, "image/jpeg", takenAt);
	const clipId = await upload(clipFile, "video/mp4", takenAt);
	const paired = await api("PATCH", `/api/assets/${stillId}`, { livePhotoVideoId: clipId });
	assert.ok(paired.ok, `pairing failed: ${paired.status}`);
	await settle();

	const errors = [];
	const lines = [];
	t.mock.method(console, "log", (line) => lines.push(line));
	t.mock.method(console, "warn", () => {});
	t.mock.method(console, "error", (line) => errors.push(line));
	const gate = createGate(config, { execFile, fetch: gateFetch, stateDir: work, maxAcceptableFps: 10, sleep: async () => {} });
	// The webhooks of an upload, in order: the clip as a plain video, then the still.
	const clip = await getAsset(clipId);
	gate.enqueue({ id: clipId, type: "VIDEO", originalPath: clip.originalPath, originalFileName: clip.originalFileName });
	await gate.whenIdle();
	assert.ok(lines.some((line) => line.includes("is a Live Photo clip")), "the clip was not left for its still");
	gate.enqueue({ id: stillId, type: "IMAGE", livePhotoVideoId: clipId });
	await gate.whenIdle();

	assert.deepEqual(errors, [], "the gate failed");
	assert.equal(created.length, 3, "the gate did not upload a replacement");
	const newClipId = created[2];
	const newClip = await getAsset(newClipId);
	assert.equal(newClip.originalFileName, path.basename(clipFile), "the replacement lost the file name");
	assert.equal(new Date(newClip.fileCreatedAt).toISOString(), takenAt, "the replacement lost the capture date");
	assert.equal((await getAsset(stillId)).livePhotoVideoId, newClipId, "the still is not paired with the replacement");
	assert.ok(await isGone(clipId), "the replaced clip is still in Immich");
	assert.ok(jobCalls.length === 1 && jobCalls[0] < 300, `video conversion job: ${jobCalls}`);
});
