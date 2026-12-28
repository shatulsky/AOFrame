/* pi-video-gate - standalone sidecar service.
 * Solves two problems the frame's own code and Immich itself can't:
 *
 * 1. The frame's video fetch used to hit Immich's own
 *    /api/assets/{id}/video/playback directly, which never waits for
 *    Immich's async transcode job to finish - it silently falls back to
 *    serving the raw original if no transcoded file exists yet, and the
 *    frame's cache-once logic then never re-checks. This service gates
 *    that: it only ever serves a video once a real transcoded file
 *    exists on disk, otherwise a plain 404 (the frame's own retry-via-
 *    periodic-sync logic - see AssetCacheSync.kt - handles the rest).
 * 2. Immich hardcodes '-fps_mode passthrough' in its transcode command
 *    (confirmed via its compiled server code) - there is no fps cap
 *    anywhere in its config surface. This service normalizes any
 *    >30fps upload to 30fps itself, outside Immich, then replaces the
 *    asset via Immich's own public API (no source/internals patched).
 *    An 8-bit HDR upload is replaced the same way, because Immich does
 *    not transcode for colour transfer alone.
 *
 * Deliberately a single-worker FIFO queue, not per-request handling -
 * a guard against duplicate/concurrent webhook delivery (Immich's own
 * workflow-webhook retry semantics aren't documented), and it matches
 * Immich's own videoConversion job concurrency:1 setting.
 */
const express = require("express");
const childProcess = require("child_process");
const fs = require("fs");
const path = require("path");
const { isRepeatOfPrevious } = require("./frozen-stream");

// A file that ffmpeg still writes must not be served: the frame would cache
// the partial copy. The quiet period covers the faststart pass, which rewrites
// a finished file in place.
const QUIET_PERIOD_MS = 10_000;

// True when the top-level MP4 boxes fill the file exactly and include both
// "moov" (the index) and "mdat" (the media).
function isCompleteMp4(file, size) {
	const fd = fs.openSync(file, "r");
	try {
		const header = Buffer.alloc(16);
		const seen = new Set();
		let offset = 0;
		while (offset < size) {
			const read = fs.readSync(fd, header, 0, 16, offset);
			if (read < 8) return false;
			let length = header.readUInt32BE(0);
			if (length === 1) {
				if (read < 16) return false;
				length = Number(header.readBigUInt64BE(8));
			}
			// 0 means "to the end of the file": ffmpeg has not set the size yet.
			if (length < 8 || offset + length > size) return false;
			seen.add(header.toString("latin1", 4, 8));
			offset += length;
		}
		return seen.has("moov") && seen.has("mdat");
	} finally {
		fs.closeSync(fd);
	}
}

// The frame shows PQ and HLG (HDR) video dull and dark, so it is brought to
// BT.709. 203 nits is the reference white of HDR video (ITU-R BT.2408); mobius
// from 0.4 rolls off the highlights, so a lit object keeps its detail.
const HDR_TRANSFERS = ["smpte2084", "arib-std-b67"];
const toneMapFilter = (transfer) => (HDR_TRANSFERS.includes(transfer)
	? `,zscale=tin=${transfer}:min=bt2020nc:pin=bt2020:p=bt2020:t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:param=0.4:peak=5:desat=0,zscale=t=bt709:m=bt709:r=tv`
	: "");

// createGate(config, deps): the whole service without listening or timers.
// deps (all optional, production values by default) are the seams the tests use:
//   execFile  child_process.execFile (ffprobe, ffmpeg, nice)
//   fetch     global fetch (Immich API, the frame's /status)
//   stateDir  folder of tmp/, webcam-cache/, confirmed.json and the webcam state files
//   now       clock in ms;  sleep  retry delay function
//   maxAcceptableFps  a video above this frame rate is replaced
// Returns { app, captureWebcamCycle, enqueue, whenIdle, whenWebcamIdle, WEBCAM_CAPTURE_INTERVAL_MS }.
function createGate(config, deps = {}) {
	const execFile = deps.execFile || childProcess.execFile;
	const fetch = deps.fetch || globalThis.fetch;
	const STATE_DIR = deps.stateDir || __dirname;
	const clock = deps.now || Date.now;

	const IMMICH_BASE_URL = config.immichBaseUrl || "http://localhost:2283";
	const API_KEY = config.apiKey;
	const LIBRARY_DIR = config.libraryDir || "/home/pi/immich-app/library";
	const WEBCAMS = config.webcams || [];
	const FRAME_CONTROL_URL = config.frameControlUrl || "";

	const MAX_ATTEMPTS = 3;
	const RETRY_DELAY_MS = 8_000;
	// 29.97 (NTSC) rounds to this - anything genuinely above 30 needs
	// normalizing, anything at/under passes through untouched.
	// The live check lowers it (immich-live.test.js).
	const MAX_ACCEPTABLE_FPS = deps.maxAcceptableFps ?? 30.5;

	const TMP_DIR = path.join(STATE_DIR, "tmp");
	fs.mkdirSync(TMP_DIR, { recursive: true });

	const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
	const WEBCAM_ID_RE = /^[a-z0-9-]+$/i;

	const app = express();
	app.use(express.json());

	// --- A. Video-ready gate ---------------------------------------------

	function findLibraryId() {
		const base = path.join(LIBRARY_DIR, "encoded-video");
		const dirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory());
		if (dirs.length === 0) throw new Error("no library id directory found under encoded-video/");
		// Single-library personal instance - just take whichever one exists,
		// not hardcoded so this doesn't silently break if it's ever recreated.
		return dirs[0].name;
	}

	function encodedVideoPath(id) {
		const libraryId = findLibraryId();
		return path.join(LIBRARY_DIR, "encoded-video", libraryId, id.slice(0, 2), id.slice(2, 4), `${id}.mp4`);
	}

	// Confirmed-safe raw fallback: a
	// small enough upload (already under Immich's targetResolution) gets
	// skipped entirely by its "optimal" transcode policy - no encoded-video
	// file is ever created for it, transcoded or not. Checking only
	// encoded-video/ would 404 such a video forever, even though it's
	// already fps-safe (our own webhook processing already confirmed that -
	// see processAsset()'s "no normalization needed" branch). This map
	// records "this asset id's raw original is confirmed fps-safe, and
	// here's its host path" so the gate can serve it directly as a
	// fallback when Immich itself chose not to transcode it.
	const CONFIRMED_PATH = path.join(STATE_DIR, "confirmed.json");

	function loadConfirmed() {
		try {
			return JSON.parse(fs.readFileSync(CONFIRMED_PATH, "utf8"));
		} catch {
			return {};
		}
	}

	function recordConfirmedSafe(assetId, hostPath) {
		const map = loadConfirmed();
		map[assetId] = hostPath;
		fs.writeFileSync(CONFIRMED_PATH, JSON.stringify(map));
	}

	// Content-Length lets the frame reject a cut transfer, and a HEAD request
	// lets it see that its cached copy differs.
	function sendVideo(req, res, file, size) {
		res.setHeader("Content-Type", "video/mp4");
		res.setHeader("Content-Length", size);
		if (req.method === "HEAD") return res.end();
		return fs.createReadStream(file).pipe(res);
	}

	app.get("/video/:id", (req, res) => {
		const id = req.params.id;
		if (!UUID_RE.test(id)) return res.status(400).end();

		let encodedPath;
		try {
			encodedPath = encodedVideoPath(id);
		} catch (error) {
			console.error(`[gate] failed to resolve library id: ${error.message}`);
			encodedPath = null;
		}

		if (encodedPath && fs.existsSync(encodedPath)) {
			const { size, mtimeMs } = fs.statSync(encodedPath);
			// No fallback to the original here: a transcode is on its way.
			if (clock() - mtimeMs < QUIET_PERIOD_MS || !isCompleteMp4(encodedPath, size)) {
				return res.status(404).end();
			}
			return sendVideo(req, res, encodedPath, size);
		}

		const confirmedPath = loadConfirmed()[id];
		if (confirmedPath && fs.existsSync(confirmedPath)) {
			const { size } = fs.statSync(confirmedPath);
			if (!isCompleteMp4(confirmedPath, size)) {
				console.warn(`[gate] ${id} not served: its original is an incomplete MP4`);
				return res.status(404).end();
			}
			return sendVideo(req, res, confirmedPath, size);
		}

		res.status(404).end();
	});

	// --- B. fps-normalization webhook + queue -----------------------------

	const queue = [];
	const queuedIds = new Set();
	let processing = false;
	let idleWaiters = [];

	// The webhook has no auth and listens on the LAN, so its body is only a
	// hint: the gate takes the asset id from it ({data: {asset: {id, ...}}})
	// and asks Immich for everything else. A forged body cannot name another
	// source file or another type. The id goes into a URL path and a file name,
	// so it must be a UUID.
	app.post("/immich-webhook", (req, res) => {
		console.log(`[webhook] raw body: ${JSON.stringify(req.body)}`);
		const id = req.body?.data?.asset?.id;
		if (!id) {
			console.warn("[webhook] could not extract an asset from this payload shape - see raw body above");
			return res.json({ status: "queued" });
		}
		if (typeof id !== "string" || !UUID_RE.test(id)) {
			console.warn("[webhook] refused: the asset id is not a UUID");
			return res.status(400).json({ status: "refused" });
		}
		res.json({ status: "queued" });
		enqueue(id);
	});

	function enqueue(id) {
		if (queuedIds.has(id)) {
			console.log(`[queue] ${id} already queued/in-flight - ignoring duplicate webhook`);
			return;
		}
		queuedIds.add(id);
		queue.push(id);
		processNext();
	}

	async function processNext() {
		if (processing) return;
		const id = queue.shift();
		if (!id) {
			const waiters = idleWaiters;
			idleWaiters = [];
			waiters.forEach((resolve) => resolve());
			return;
		}

		processing = true;
		try {
			await withRetry(id, () => processAsset(id), "the original stays in Immich, not normalized and not tonemapped");
		} finally {
			queuedIds.delete(id);
			processing = false;
			processNext();
		}
	}

	function sleep(ms) {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	// Retry-then-fail-open - after
	// MAX_ATTEMPTS, log loudly and move on. No marker file, no gate-side
	// distinction: a permanently-failed asset just means Immich's own
	// already-independently-running transcode job eventually produces its
	// own (un-normalized) encoded-video file, which the gate above will
	// serve once it exists, same as anything else.
	async function withRetry(id, step, outcome) {
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			try {
				await step();
				return;
			} catch (error) {
				console.error(`[process] ${id} attempt ${attempt}/${MAX_ATTEMPTS} failed: ${error.message}`);
				if (attempt < MAX_ATTEMPTS) await (deps.sleep || sleep)(RETRY_DELAY_MS);
			}
		}
		console.error(`[process] ${id} FAILED after ${MAX_ATTEMPTS} attempts - ${outcome}`);
	}

	// The key needs asset.read.
	async function processAsset(id) {
		let asset = await immichGet(`/api/assets/${id}`);
		const isLivePhotoStill = asset.type === "IMAGE" && Boolean(asset.livePhotoVideoId);
		if (asset.type !== "VIDEO" && !isLivePhotoStill) return;

		// A Live Photo's motion clip is a separate, otherwise-hidden asset.
		let videoAssetId = id;
		if (isLivePhotoStill) {
			videoAssetId = asset.livePhotoVideoId;
			asset = await immichGet(`/api/assets/${videoAssetId}`);
		}
		const { originalPath: originalDataPath, originalFileName, fileCreatedAt, fileModifiedAt } = asset;
		if (!originalDataPath) throw new Error(`no originalPath found for ${videoAssetId}`);

		const hostPath = originalDataPath.replace(/^\/data\//, `${LIBRARY_DIR}/`);
		const fps = await probeFps(hostPath);
		const overCap = fps > MAX_ACCEPTABLE_FPS;
		if (!overCap) {
			// The frame shows no picture for a 10-bit original. Immich transcodes
			// every video whose pixel format does not end in "420p" (to 8-bit,
			// and it tonemaps HDR by default), so only /video's encoded-video
			// branch serves such a video.
			const pixFmt = await probePixelFormat(hostPath);
			if (!pixFmt.endsWith("420p")) {
				console.log(`[process] ${videoAssetId} is ${pixFmt} - not serving the original, waiting for Immich's transcode`);
				return;
			}
			// Immich does not transcode for colour transfer alone, so an 8-bit
			// HDR original is replaced by a tonemapped copy like a fast one.
			if (!HDR_TRANSFERS.includes(await probeColorTransfer(hostPath))) {
				console.log(`[process] ${videoAssetId} already ${fps.toFixed(2)}fps - no normalization needed`);
				recordConfirmedSafe(videoAssetId, hostPath);
				return;
			}
		}

		// An upload sends a Live Photo's clip before the still that names it, so
		// this webhook looks like a plain video. A replacement now makes Immich
		// refuse the still, or leaves it unpaired. The file's content identifier
		// marks such a clip: the still's own webhook replaces and pairs it.
		if (!isLivePhotoStill && (await probeContentIdentifier(hostPath))) {
			console.log(`[process] ${videoAssetId} is a Live Photo clip - waiting for its still's webhook`);
			return;
		}

		console.log(overCap
			? `[process] ${videoAssetId} is ${fps.toFixed(2)}fps - normalizing to 30fps`
			: `[process] ${videoAssetId} is 8-bit HDR - tonemapping to BT.709`);
		const normalizedPath = path.join(TMP_DIR, `${videoAssetId}-normalized.mp4`);
		// Upload BEFORE delete, and only delete once the upload is confirmed
		// - a failure at any point
		// here leaves either the original intact or (rarely) a harmless
		// duplicate, never a lost video. The normalized file is removed on
		// failure, too: a failed attempt must not leave a large file in tmp/.
		let newAssetId;
		try {
			// -fpsmax keeps a slower source at its own rate.
			await runFfmpeg(hostPath, normalizedPath, overCap ? ["-r", "30"] : ["-fpsmax", "30"]);
			newAssetId = await uploadReplacement(normalizedPath, { originalFileName, fileCreatedAt, fileModifiedAt });
			await deleteAsset(videoAssetId);
		} finally {
			fs.rmSync(normalizedPath, { force: true });
		}

		// Re-establish Live Photo pairing: a plain re-encode + upload strips
		// the embedded Apple Live Photo linking metadata, and there's no way
		// to declare a
		// pairing at upload time for a video meant to attach to an
		// *existing* still (AssetMediaCreateDto's livePhotoVideoId direction
		// only works the other way - uploading a still that references an
		// already-uploaded video). The fix is a separate call: PATCH
		// /api/assets/{stillId} with the new video's id in the body -
		// confirmed live to correctly restore the pairing.
		// The old clip is gone now, so a run from the start cannot redo what
		// follows: each step is retried alone.
		if (isLivePhotoStill) {
			await withRetry(id, async () => {
				await setLivePhotoPairing(id, newAssetId);
				console.log(`[process] ${videoAssetId} replaced with ${newAssetId} - re-paired as ${id}'s Live Photo clip`);
			}, `${newAssetId} is not paired with its still`);
		}

		await withRetry(id, async () => {
			await triggerVideoConversion();
			console.log(`[process] ${videoAssetId} replaced with ${newAssetId} - re-transcode triggered`);
		}, `no re-transcode triggered for ${newAssetId}`);
	}

	// Apple's tag that links a Live Photo's clip and still; "" when there is none.
	function probeContentIdentifier(filePath) {
		return new Promise((resolve, reject) => {
			execFile(
				"ffprobe",
				["-v", "error", "-show_entries", "format_tags=com.apple.quicktime.content.identifier", "-of", "csv=p=0", filePath],
				(error, stdout) => (error ? reject(error) : resolve(stdout.trim()))
			);
		});
	}

	// `csv=p=0` leaves a trailing
	// comma (e.g. "14400000/246637,\n") that .trim() doesn't strip (a comma
	// isn't whitespace) - Number("246637,") is NaN, which is falsy, so the
	// old code silently fell through to the bare numerator alone (14.4M
	// "fps"). Every real asset happened to still pass MAX_ACCEPTABLE_FPS's
	// check correctly by accident (a huge numerator is still > 30.5), so
	// this never produced a wrong *decision*, just wrong logged numbers -
	// but fixed properly via a regex that only takes the leading digits.
	function probeFps(filePath) {
		return new Promise((resolve, reject) => {
			execFile(
				"ffprobe",
				["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate", "-of", "csv=p=0", filePath],
				(error, stdout) => {
					if (error) return reject(error);
					const match = stdout.trim().match(/^(\d+)(?:\/(\d+))?/);
					if (!match) return reject(new Error(`unexpected ffprobe output: ${JSON.stringify(stdout)}`));
					const num = Number(match[1]);
					const den = match[2] ? Number(match[2]) : 1;
					resolve(num / den);
				}
			);
		});
	}

	// The same trailing comma can follow here: take the leading name only.
	function probePixelFormat(filePath) {
		return new Promise((resolve, reject) => {
			execFile(
				"ffprobe",
				["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt", "-of", "csv=p=0", filePath],
				(error, stdout) => {
					if (error) return reject(error);
					const match = stdout.trim().match(/^[a-z0-9]+/);
					if (!match) return reject(new Error(`unexpected ffprobe output: ${JSON.stringify(stdout)}`));
					resolve(match[0]);
				}
			);
		});
	}

	// An unthrottled ffmpeg encode on a small single-board computer can
	// starve Immich's own API long enough to time out the frame's sync (a
	// SocketTimeoutException on port 2283, nothing to do with the gate) -
	// the same host also has to keep Immich/Postgres responsive while a
	// background normalization runs. Two independent throttles, not one:
	// `nice` deprioritizes ffmpeg's *scheduling* (yields the CPU to anything
	// else that wants it, but would still take 100% of an otherwise-idle
	// system), and `-threads` caps how many cores libx264 can ever use *at
	// all* regardless of contention. Tuned for a 4-core host (leaves one
	// core permanently free) - adjust FFMPEG_MAX_THREADS down if running on
	// something smaller. Together, a reasonable stand-in for "never take
	// more than ~90% of the system," since an exact percentage cap would
	// need installing `cpulimit` separately for a hard guarantee.
	const FFMPEG_NICE_LEVEL = "15";
	const FFMPEG_MAX_THREADS = "3";

	// A failed probe must not count as SDR: the original would be served as safe.
	function probeColorTransfer(filePath) {
		return new Promise((resolve, reject) => {
			execFile(
				"ffprobe",
				["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=color_transfer", "-of", "csv=p=0", filePath],
				(error, stdout) => (error ? reject(error) : resolve(String(stdout).trim().replace(/,+$/, "")))
			);
		});
	}

	async function runFfmpeg(inputPath, outputPath, rateArgs) {
		const toneMap = toneMapFilter(await probeColorTransfer(inputPath));
		return new Promise((resolve, reject) => {
			execFile(
				"nice",
				["-n", FFMPEG_NICE_LEVEL, "ffmpeg", "-y", "-i", inputPath, "-threads", FFMPEG_MAX_THREADS,
					...rateArgs, "-vf", `scale=trunc((iw+1)/2)*2:trunc((ih+1)/2)*2${toneMap}`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "18", "-preset", "veryfast", "-c:a", "copy", outputPath],
				(error) => (error ? reject(error) : resolve())
			);
		});
	}

	async function immichGet(urlPath) {
		const response = await fetch(`${IMMICH_BASE_URL}${urlPath}`, { headers: { "x-api-key": API_KEY } });
		if (!response.ok) throw new Error(`GET ${urlPath} failed: ${response.status}`);
		return response.json();
	}

	async function uploadReplacement(filePath, originalMeta) {
		const now = new Date().toISOString();
		const form = new FormData();
		form.append("fileCreatedAt", originalMeta.fileCreatedAt || now);
		form.append("fileModifiedAt", originalMeta.fileModifiedAt || now);
		form.append("filename", originalMeta.originalFileName || path.basename(filePath));
		form.append("assetData", new Blob([fs.readFileSync(filePath)]), path.basename(filePath));

		const response = await fetch(`${IMMICH_BASE_URL}/api/assets`, {
			method: "POST",
			headers: { "x-api-key": API_KEY },
			body: form,
		});
		if (!response.ok) throw new Error(`upload failed: ${response.status} ${await response.text()}`);
		const json = await response.json();
		return json.id;
	}

	// PATCH /api/assets/:id accepts
	// livePhotoVideoId in its body (UpdateAssetDto) - this is the only way
	// to (re-)establish a Live Photo pairing after the fact; the upload-time
	// field only works in the opposite direction (a still referencing an
	// already-uploaded video, not attaching a video to an existing still).
	async function setLivePhotoPairing(stillAssetId, videoAssetId) {
		const response = await fetch(`${IMMICH_BASE_URL}/api/assets/${stillAssetId}`, {
			method: "PATCH",
			headers: { "x-api-key": API_KEY, "Content-Type": "application/json" },
			body: JSON.stringify({ livePhotoVideoId: videoAssetId }),
		});
		if (!response.ok) throw new Error(`live photo re-pairing failed: ${response.status} ${await response.text()}`);
	}

	async function deleteAsset(assetId) {
		const response = await fetch(`${IMMICH_BASE_URL}/api/assets`, {
			method: "DELETE",
			headers: { "x-api-key": API_KEY, "Content-Type": "application/json" },
			body: JSON.stringify({ ids: [assetId], force: true }),
		});
		if (!response.ok) throw new Error(`delete failed: ${response.status} ${await response.text()}`);
	}

	async function triggerVideoConversion() {
		const response = await fetch(`${IMMICH_BASE_URL}/api/jobs/videoConversion`, {
			method: "PUT",
			headers: { "x-api-key": API_KEY, "Content-Type": "application/json" },
			body: JSON.stringify({ command: "start", force: true }),
		});
		if (!response.ok) throw new Error(`job trigger failed: ${response.status}`);
	}

	// --- C. Webcam clip capture --------------------------------------------
	//
	// Mixes short clips from public live webcams into the frame's own
	// slideshow. Deliberately `-c:v copy` (stream-copy, no
	// re-encode) - this workload is network-bound, not
	// CPU-bound (near-0% CPU, flat loadavg), unlike section B's real
	// libx264 encode above, which is why this needs none of that section's
	// nice/-threads throttling. Audio is dropped entirely (`-an`) - some
	// cameras carry live sound, which has no use on a silent picture frame
	// and would otherwise play through the frame's speaker. Cropping to the
	// frame's portrait aspect has a real, measurable multi-core CPU cost, so
	// it's deliberately deferred - ships uncropped for now.

	const WEBCAM_DIR = path.join(STATE_DIR, "webcam-cache");
	fs.mkdirSync(WEBCAM_DIR, { recursive: true });

	const WEBCAM_CAPTURE_INTERVAL_MS = 30 * 60 * 1_000;
	const WEBCAM_CLIP_DURATION_S = 30;
	// A camera down this long stops being served at all (via the manifest
	// below) rather than looping an increasingly-stale frozen clip forever.
	const WEBCAM_MAX_STALE_MS = 3 * 60 * 60 * 1_000;
	// Hard per-camera kill so one genuinely hung stream can never block the
	// rest of a cycle's cameras or delay the next 30-min tick (Node's own
	// execFile timeout, not just ffmpeg's -reconnect flags below, which only
	// cover transient reconnects, not a fully-stuck connection).
	const WEBCAM_CAPTURE_TIMEOUT_MS = 60_000;

	const WEBCAM_STATE_PATH = path.join(STATE_DIR, "webcam-state.json");

	// Master on/off switch for the whole feature (an admin panel's
	// /frameo/webcam toggle). Deliberately the single source of truth this
	// whole feature checks - the scheduled AND forced capture cycles, and the manifest/clip
	// endpoints the frame reads - all gate on this one flag, rather than each
	// having their own on/off state, so "disabled" actually means nothing
	// webcam-related runs anywhere, not just "the Pi stops capturing but old
	// clips still serve" or some other partial state. Defaults to enabled
	// (`true`) so an upgrade with no webcam-enabled.json yet preserves today's
	// live behavior rather than silently going dark.
	const WEBCAM_ENABLED_PATH = path.join(STATE_DIR, "webcam-enabled.json");

	function isWebcamFeatureEnabled() {
		try {
			return JSON.parse(fs.readFileSync(WEBCAM_ENABLED_PATH, "utf8")).enabled !== false;
		} catch {
			return true;
		}
	}

	function setWebcamFeatureEnabled(enabled) {
		fs.writeFileSync(WEBCAM_ENABLED_PATH, JSON.stringify({ enabled }));
	}

	function loadWebcamState() {
		try {
			return JSON.parse(fs.readFileSync(WEBCAM_STATE_PATH, "utf8"));
		} catch {
			return {};
		}
	}

	// Each entry is `{at, durationSec}` - durationSec lets /webcam/status
	// show each clip's actual captured length, not just assume it's always
	// the requested WEBCAM_CLIP_DURATION_S (a stream that dropped
	// mid-capture would produce a shorter file, which this surfaces rather
	// than hides). Tolerates an older flat-timestamp format (`state[camId]`
	// as a bare number) via lastSuccessEntry()
	// below, so an in-place upgrade doesn't need a migration step - stale
	// entries just show no duration until their next capture overwrites them.
	function recordWebcamSuccess(camId, durationSec) {
		const state = loadWebcamState();
		state[camId] = { at: clock(), durationSec };
		fs.writeFileSync(WEBCAM_STATE_PATH, JSON.stringify(state));
	}

	function lastSuccessEntry(state, camId) {
		const entry = state[camId];
		if (entry == null) return null;
		// Legacy shape: a bare timestamp number.
		if (typeof entry === "number") return { at: entry, durationSec: null };
		return entry;
	}

	function probeDurationSeconds(filePath) {
		return new Promise((resolve, reject) => {
			execFile(
				"ffprobe",
				["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", filePath],
				(error, stdout) => {
					if (error) return reject(error);
					const value = Number(stdout.trim());
					if (!Number.isFinite(value)) return reject(new Error(`unexpected ffprobe output: ${JSON.stringify(stdout)}`));
					resolve(value);
				}
			);
		});
	}

	// Reads the frame's LocalControlServer /status
	// (MainActivity.buildStatusJson()'s screenAwake field), read-only,
	// never posts. Fails OPEN (assume "not asleep") on any error, including
	// frameControlUrl not being configured at all - a transient
	// control-server hiccup, or the feature simply not being set up, must
	// never silently stop clip refreshing.
	//
	// Checks the frame's real screen-power state directly, not the
	// night-mode *schedule* window (GET /action/night-mode's
	// sleepTime/wakeTime, a plain range check against the current clock
	// time). A schedule-only check misses anything that puts the screen to
	// sleep outside the configured window - a presence-based
	// home-automation trigger, a manual sleep-now action - and would keep
	// capturing webcam clips into a screen that wasn't going to show them
	// until it woke back up. Real screenAwake is the actual signal this
	// function has always wanted ("is anyone going to see this clip
	// soon"), regardless of *why* the screen is off.
	async function isFrameAsleep() {
		if (!FRAME_CONTROL_URL) return false;
		try {
			const response = await fetch(`${FRAME_CONTROL_URL}/status`);
			if (!response.ok) return false;
			const status = await response.json();
			return status.screenAwake === false;
		} catch (error) {
			console.warn(`[webcam] could not reach frame's status - assuming awake: ${error.message}`);
			return false;
		}
	}

	function captureWebcam(streamUrl, destPath) {
		return new Promise((resolve, reject) => {
			execFile(
				"ffmpeg",
				[
					"-y",
					"-reconnect", "1",
					"-reconnect_streamed", "1",
					"-reconnect_delay_max", "2",
					"-i", streamUrl,
					"-t", String(WEBCAM_CLIP_DURATION_S),
					"-c:v", "copy",
					"-an",
					destPath,
				],
				{ timeout: WEBCAM_CAPTURE_TIMEOUT_MS, killSignal: "SIGKILL" },
				(error) => (error ? reject(error) : resolve())
			);
		});
	}

	// Public streams drop out for a cycle now and then and recover on their
	// own, so a single failed grab only logs one short warning line (no
	// ffmpeg output, none of the words a log-based error alert would match).
	// Only the WEBCAM_FAILURE_ALERT_AFTER-th consecutive failure of the same
	// camera logs at error level - every line of ffmpeg's output, each
	// prefixed with "ERROR", so a line-count alert (e.g. "5+ error lines in
	// 5 minutes") reliably fires even when ffmpeg was killed by the timeout
	// and printed no error of its own. Later consecutive failures go back to
	// one warning line, so a permanently dead stream alerts once, not every
	// cycle. Counts are in memory only - a restart starts them from zero.
	const WEBCAM_FAILURE_ALERT_AFTER = 3;
	const webcamConsecutiveFailures = new Map();
	const WEBCAM_ERROR_TAIL_LINES = 4;

	// A source that plays audio only makes ffmpeg exit at once with this
	// message. The cause is at the source and it comes and goes, so it never
	// raises the error burst: one warning line per cycle, with the reason.
	const NO_VIDEO_MESSAGE = "does not contain any stream";

	function logWebcamFailure(camId, error) {
		const failures = (webcamConsecutiveFailures.get(camId) || 0) + 1;
		webcamConsecutiveFailures.set(camId, failures);
		if (String(error.message).includes(NO_VIDEO_MESSAGE)) {
			console.warn(`[webcam] ${camId} grab failed (${failures} in a row): the stream has no video - keeping previous clip if any`);
		} else if (failures === WEBCAM_FAILURE_ALERT_AFTER) {
			console.error(`[webcam] ERROR ${camId} grab failed ${failures} cycles in a row - keeping previous clip if any. ffmpeg output:`);
			// ffmpeg prints a long banner and normal progress (Opening m3u8,
			// Stream mapping...) to stderr. Only the last lines hold the
			// failure; the rest is info, so one failed grab stays a small burst.
			const lines = String(error.message).split(/\r\n|\r|\n/).filter((line) => line.trim());
			const tail = lines.splice(-WEBCAM_ERROR_TAIL_LINES);
			for (const line of lines) console.log(`[webcam] ${camId} ffmpeg: ${line}`);
			for (const line of tail) console.error(`[webcam] ERROR ${camId}: ${line}`);
		} else {
			const reason = error.frozenStream ? ": stream looks frozen, the clip repeats the previous one" : "";
			console.warn(`[webcam] ${camId} grab failed (${failures} in a row)${reason} - keeping previous clip if any`);
		}
	}

	async function captureOneWebcam(cam) {
		const tmpPath = path.join(WEBCAM_DIR, `${cam.id}.tmp.mp4`);
		const finalPath = path.join(WEBCAM_DIR, `${cam.id}.mp4`);
		try {
			await captureWebcam(cam.streamUrl, tmpPath);
			// A frozen stream (the camera or its relay stopped moving) still
			// copies without an error, and the same old footage would count as
			// a fresh clip. Treat it as a failed capture: the previous clip
			// stays, the success time is not renewed, and the camera drops out
			// of the manifest after WEBCAM_MAX_STALE_MS.
			if (isRepeatOfPrevious(tmpPath, finalPath)) {
				const frozen = new Error("stream looks frozen: the new clip is identical to the previous one");
				frozen.frozenStream = true;
				throw frozen;
			}
			// Probed before the rename (still at tmpPath) - a probe failure here
			// is unexpected for a file ffmpeg itself just finished writing
			// successfully, but if it happens, still commit the clip with a
			// null duration rather than discarding an otherwise-good capture.
			let durationSec = null;
			try {
				durationSec = await probeDurationSeconds(tmpPath);
			} catch (error) {
				console.warn(`[webcam] ${cam.id} captured but duration probe failed: ${error.message}`);
			}
			fs.renameSync(tmpPath, finalPath);
			recordWebcamSuccess(cam.id, durationSec);
			const priorFailures = webcamConsecutiveFailures.get(cam.id) || 0;
			webcamConsecutiveFailures.delete(cam.id);
			console.log(`[webcam] ${cam.id} refreshed${durationSec ? ` (${durationSec.toFixed(1)}s)` : ""}${priorFailures ? ` after ${priorFailures} failed cycle(s)` : ""}`);
		} catch (error) {
			logWebcamFailure(cam.id, error);
			try { fs.unlinkSync(tmpPath); } catch {}
		}
	}

	// Guards against a forced refresh (POST /webcam/refresh, below) overlapping
	// with the scheduled interval's own cycle - two concurrent passes would
	// both be writing/renaming the same per-camera files.
	let webcamCycleInProgress = false;

	// Independently try/caught per camera (see captureOneWebcam()) - one
	// camera being down must never stop the others from refreshing.
	// `force` (the admin panel's "Force update" button) deliberately
	// bypasses the night-mode skip below - an explicit manual action means
	// the caller already knows what they're asking for, same reasoning as the
	// frame's own refresh-cache/reset-faces actions being disruptive-on-purpose.
	let currentWebcamCycle = Promise.resolve();
	function captureWebcamCycle(force = false) {
		const cycle = runWebcamCycle(force);
		// A trigger that is skipped settles at once; whenWebcamIdle() still waits for the running cycle.
		currentWebcamCycle = Promise.all([currentWebcamCycle, cycle.catch(() => {})]).then(() => {});
		return cycle;
	}

	async function runWebcamCycle(force) {
		if (WEBCAMS.length === 0) return;
		if (!isWebcamFeatureEnabled()) {
			console.log("[webcam] feature disabled - skipping capture cycle entirely");
			return;
		}
		if (webcamCycleInProgress) {
			console.log("[webcam] a cycle is already running - ignoring this trigger");
			return;
		}
		// Claimed before the asleep check: that check waits on the network,
		// and a forced refresh in that window must see a running cycle, not
		// start a second one on the same files.
		webcamCycleInProgress = true;
		try {
			if (!force && (await isFrameAsleep())) {
				console.log("[webcam] frame is asleep - skipping this cycle entirely");
				return;
			}
			// Sequential, not parallel - a handful of 30s captures adds up to a
			// small fraction of the WEBCAM_CAPTURE_INTERVAL_MS period even run
			// one at a time, and sequential naturally staggers bandwidth/socket
			// load instead of bursting every camera at once.
			for (const cam of WEBCAMS) {
				await captureOneWebcam(cam);
			}
		} finally {
			webcamCycleInProgress = false;
		}
	}

	function clipIsAvailable(cam, state, now) {
		const entry = lastSuccessEntry(state, cam.id);
		if (!entry || now - entry.at > WEBCAM_MAX_STALE_MS) return false;
		return fs.existsSync(path.join(WEBCAM_DIR, `${cam.id}.mp4`));
	}

	// Empty manifest when disabled - regardless of what's still sitting in
	// webcam-cache/ from before - is the one mechanism that removes webcam
	// clips from the frame's shuffled rotation without any frame-side special
	// case: WebcamClipSync.sync() (the frame) already treats "manifest says no
	// clips" as "nothing to add this round", the exact same path it already
	// takes for a Pi that's simply unreachable. See WEBCAM_ENABLED_PATH's own
	// comment for why this one flag is the single gate the whole feature uses.
	app.get("/webcam/clips", (req, res) => {
		if (!isWebcamFeatureEnabled()) return res.json({ clips: [] });
		const state = loadWebcamState();
		const now = clock();
		const clips = WEBCAMS.filter((cam) => clipIsAvailable(cam, state, now)).map((cam) => cam.id);
		res.json({ clips });
	});

	app.get("/webcam/clip/:id", (req, res) => {
		if (!isWebcamFeatureEnabled()) return res.status(404).end();
		const id = req.params.id;
		if (!WEBCAM_ID_RE.test(id) || !WEBCAMS.some((cam) => cam.id === id)) return res.status(400).end();

		const clipPath = path.join(WEBCAM_DIR, `${id}.mp4`);
		if (!fs.existsSync(clipPath)) return res.status(404).end();

		res.setHeader("Content-Type", "video/mp4");
		fs.createReadStream(clipPath).pipe(res);
	});

	// Admin-panel stats (an admin panel's /frameo/webcam page) - per-camera
	// label/last-update/availability, plus whether a cycle is running right
	// now. Local-only (not proxied over the internet), so no auth needed
	// beyond whatever LAN-only access control the admin panel itself uses.
	app.get("/webcam/status", (req, res) => {
		const state = loadWebcamState();
		const now = clock();
		res.json({
			enabled: isWebcamFeatureEnabled(),
			cycleInProgress: webcamCycleInProgress,
			cameras: WEBCAMS.map((cam) => {
				const entry = lastSuccessEntry(state, cam.id);
				return {
					id: cam.id,
					label: cam.label,
					lastSuccessAt: entry ? entry.at : null,
					ageMs: entry ? now - entry.at : null,
					durationSec: entry ? entry.durationSec : null,
					available: clipIsAvailable(cam, state, now),
				};
			}),
		});
	});

	// Admin panel's "Force update" button, and the frame's own post-wake
	// refresh (WebcamClipSync.forceRefreshOnPi()) - triggers an immediate
	// capture cycle instead of waiting for the next 30-min tick, bypassing
	// the asleep skip (see captureWebcamCycle()'s own comment on `force`).
	// Fire-and-forget: a full cycle can take a minute or more with several
	// cameras, so this acks immediately rather than making the caller's HTTP client block.
	app.post("/webcam/refresh", (req, res) => {
		// A forced refresh while the feature is disabled must actually do
		// nothing, not just get skipped silently deep inside captureWebcamCycle()
		// (which would still happen on its own via the isWebcamFeatureEnabled()
		// check in there) - checked here too so the caller gets an honest
		// "disabled" status back instead of the misleading "started".
		if (!isWebcamFeatureEnabled()) {
			res.json({ status: "disabled" });
			return;
		}
		if (webcamCycleInProgress) {
			res.json({ status: "already-running" });
			return;
		}
		res.json({ status: "started" });
		captureWebcamCycle(true).catch((error) => console.error(`[webcam] forced capture cycle failed: ${error.message}`));
	});

	// Master on/off switch (an admin panel's /frameo/webcam toggle) - see
	// WEBCAM_ENABLED_PATH's own comment for why this one flag
	// is the single gate the whole feature checks.
	app.get("/webcam/enabled", (req, res) => {
		res.json({ enabled: isWebcamFeatureEnabled() });
	});

	app.post("/webcam/enabled", (req, res) => {
		const enabled = req.body.enabled === true;
		setWebcamFeatureEnabled(enabled);
		res.json({ enabled });
	});
	// Promises for tests: settle when the webhook queue is empty / the current webcam cycle ended.
	function whenIdle() {
		if (!processing && queue.length === 0) return Promise.resolve();
		return new Promise((resolve) => idleWaiters.push(resolve));
	}
	function whenWebcamIdle() {
		return currentWebcamCycle;
	}

	return { app, captureWebcamCycle, enqueue, whenIdle, whenWebcamIdle, WEBCAM_CAPTURE_INTERVAL_MS };
}

if (require.main === module) {
	// Mask URL secrets (stream tokens, user:password) in every log line, before anything logs.
	require("./redact").installConsoleRedaction();
	const config = require("./config.json");
	const PORT = config.port || 8090;
	const gate = createGate(config);
	gate.app.listen(PORT, "0.0.0.0", () => {
		console.log(`pi-video-gate listening on :${PORT}`);
		if ((config.webcams || []).length > 0) {
			gate.captureWebcamCycle().catch((error) => console.error(`[webcam] initial capture cycle failed: ${error.message}`));
			setInterval(() => {
				gate.captureWebcamCycle().catch((error) => console.error(`[webcam] capture cycle failed: ${error.message}`));
			}, gate.WEBCAM_CAPTURE_INTERVAL_MS);
		}
	});
}

module.exports = { createGate };
