/* Section A (video-ready gate) and section B (fps normalization webhook and
 * queue) of server.js, in-process with fakes (see gate-fixture.js).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ASSET, STILL, NEW_ASSET, fakeExec, fakeFetch, makeGate, listen, quiet } = require("./gate-fixture");

// The frame rate, the pixel format, the colour transfer and the Live Photo tag
// are separate ffprobe runs; `value` also answers the transfer one (SDR).
const CID_ENTRY = "format_tags=com.apple.quicktime.content.identifier";
const fps = (value, pixFmt = "yuv420p\n", contentId = "") => ({
	ffprobe: (args) => ({ stdout: args.includes(CID_ENTRY) ? contentId : args.includes("stream=pix_fmt") ? pixFmt : value }),
});

function encodedFile(libraryDir, id) {
	const p = path.join(libraryDir, "encoded-video", "lib-1", id.slice(0, 2), id.slice(2, 4), `${id}.mp4`);
	fs.mkdirSync(path.dirname(p), { recursive: true });
	return p;
}

function box(type, payload = "") {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(8 + payload.length, 0);
	header.write(type, 4, "latin1");
	return Buffer.concat([header, Buffer.from(payload)]);
}

const mp4 = (media) => Buffer.concat([box("ftyp", "isom"), box("moov", "index"), box("mdat", media)]);

// Writes an encoded file last changed `ageMs` before the gate's fake clock.
function writeEncoded({ libraryDir, clock }, content = mp4("ENCODED"), ageMs = 60_000) {
	const file = encodedFile(libraryDir, ASSET);
	fs.writeFileSync(file, content);
	const when = new Date(clock.ms - ageMs);
	fs.utimesSync(file, when, when);
}

async function webhook(url, body) {
	return fetch(`${url}/immich-webhook`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

const videoEvent = (extra = {}) => ({ data: { asset: { id: ASSET, type: "VIDEO", originalPath: "/data/upload/a/clip.mov", originalFileName: "clip.mov", fileCreatedAt: "c", fileModifiedAt: "m", ...extra } } });

// What GET /api/assets/{id} answers.
const VIDEO = { type: "VIDEO", originalPath: "/data/upload/a/clip.mov", originalFileName: "clip.mov", fileCreatedAt: "c", fileModifiedAt: "m" };
const STILL_ASSET = { type: "IMAGE", livePhotoVideoId: ASSET };
const assetRoute = (id, body) => ({ [`GET /api/assets/${id}`]: () => ({ body }) });
const methods = (f) => f.calls.map((c) => c.method);

// Immich with ASSET as a plain video.
const immich = (extra = {}) => fakeFetch({ ...assetRoute(ASSET, VIDEO), ...extra });

// Immich routes for a full normalization of ASSET.
function immichOk(extra = {}) {
	return immich({
		"POST /api/assets": () => ({ body: { id: NEW_ASSET } }),
		"DELETE /api/assets": () => ({ body: "" }),
		"PUT /api/jobs/videoConversion": () => ({ body: {} }),
		...extra,
	});
}

// --- A. gate ------------------------------------------------------------

test("gate: a bad id is 400, an unknown one 404", async (t) => {
	const { gate } = makeGate(t);
	const url = await listen(t, gate.app);
	assert.equal((await fetch(`${url}/video/not-a-uuid`)).status, 400);
	assert.equal((await fetch(`${url}/video/${ASSET}`)).status, 404);
});

test("gate: an encoded file is served as video/mp4", async (t) => {
	const g = makeGate(t);
	writeEncoded(g);
	const url = await listen(t, g.gate.app);
	const res = await fetch(`${url}/video/${ASSET}`);
	assert.equal(res.headers.get("content-type"), "video/mp4");
	assert.equal(res.headers.get("content-length"), String(mp4("ENCODED").length));
	assert.deepEqual(Buffer.from(await res.arrayBuffer()), mp4("ENCODED"));
});

test("gate: HEAD gives the size without a body", async (t) => {
	const g = makeGate(t);
	writeEncoded(g);
	const url = await listen(t, g.gate.app);
	const res = await fetch(`${url}/video/${ASSET}`, { method: "HEAD" });
	assert.equal(res.headers.get("content-length"), String(mp4("ENCODED").length));
	assert.equal(await res.text(), "");
});

test("gate: a file changed within the quiet period is 404", async (t) => {
	const g = makeGate(t);
	writeEncoded(g, mp4("ENCODED"), 2_000);
	const url = await listen(t, g.gate.app);
	assert.equal((await fetch(`${url}/video/${ASSET}`)).status, 404);
});

const openEnded = Buffer.concat([box("ftyp"), box("moov"), Buffer.from([0, 0, 0, 0]), Buffer.from("mdatDATA")]);
for (const [name, content] of [
	["a cut box", mp4("ENCODED").subarray(0, -3)],
	["a cut box header", Buffer.concat([mp4("x"), Buffer.from("abc")])],
	["no moov yet", Buffer.concat([box("ftyp"), box("mdat", "DATA")])],
	["no mdat", Buffer.concat([box("ftyp"), box("moov")])],
	["a box size not set yet", openEnded],
	["a cut 64-bit box header", Buffer.concat([mp4("x"), Buffer.from([0, 0, 0, 1]), Buffer.from("mdat")])],
]) {
	test(`gate: an encoded file with ${name} is 404`, async (t) => {
		const g = makeGate(t);
		writeEncoded(g, content);
		const url = await listen(t, g.gate.app);
		assert.equal((await fetch(`${url}/video/${ASSET}`)).status, 404);
	});
}

test("gate: a 64-bit box size is read", async (t) => {
	const large = Buffer.alloc(20);
	large.writeUInt32BE(1, 0);
	large.write("mdat", 4, "latin1");
	large.writeBigUInt64BE(20n, 8);
	const g = makeGate(t);
	writeEncoded(g, Buffer.concat([box("moov"), large]));
	const url = await listen(t, g.gate.app);
	assert.equal((await fetch(`${url}/video/${ASSET}`)).status, 200);
});

test("gate: a confirmed-safe original is served when Immich made no encoded file", async (t) => {
	const { gate, stateDir, root } = makeGate(t);
	const original = path.join(root, "orig.mp4");
	fs.writeFileSync(original, mp4("ORIGINAL"));
	fs.writeFileSync(path.join(stateDir, "confirmed.json"), JSON.stringify({ [ASSET]: original }));
	const url = await listen(t, gate.app);
	assert.equal(await (await fetch(`${url}/video/${ASSET}`)).text(), String(mp4("ORIGINAL")));
});

test("gate: the encoded file wins over the confirmed original", async (t) => {
	const g = makeGate(t);
	const { gate, stateDir, root } = g;
	writeEncoded(g);
	fs.writeFileSync(path.join(root, "orig.mp4"), mp4("ORIGINAL"));
	fs.writeFileSync(path.join(stateDir, "confirmed.json"), JSON.stringify({ [ASSET]: path.join(root, "orig.mp4") }));
	const url = await listen(t, gate.app);
	assert.deepEqual(Buffer.from(await (await fetch(`${url}/video/${ASSET}`)).arrayBuffer()), mp4("ENCODED"));
});

test("gate: a confirmed path whose file is gone is 404", async (t) => {
	const { gate, stateDir, root } = makeGate(t);
	fs.writeFileSync(path.join(stateDir, "confirmed.json"), JSON.stringify({ [ASSET]: path.join(root, "gone.mp4") }));
	const url = await listen(t, gate.app);
	assert.equal((await fetch(`${url}/video/${ASSET}`)).status, 404);
});

test("gate: no library id folder still serves a confirmed original, and logs the error", async (t) => {
	const log = quiet(t);
	const { gate, stateDir, root, libraryDir } = makeGate(t);
	fs.rmSync(path.join(libraryDir, "encoded-video", "lib-1"), { recursive: true });
	fs.writeFileSync(path.join(root, "orig.mp4"), mp4("ORIGINAL"));
	fs.writeFileSync(path.join(stateDir, "confirmed.json"), JSON.stringify({ [ASSET]: path.join(root, "orig.mp4") }));
	const url = await listen(t, gate.app);
	assert.equal(await (await fetch(`${url}/video/${ASSET}`)).text(), String(mp4("ORIGINAL")));
	assert.match(log.error.join("\n"), /no library id directory/);
});

test("gate: a broken confirmed.json reads as empty", async (t) => {
	const { gate, stateDir } = makeGate(t);
	fs.writeFileSync(path.join(stateDir, "confirmed.json"), "{oops");
	const url = await listen(t, gate.app);
	assert.equal((await fetch(`${url}/video/${ASSET}`)).status, 404);
});

test("gate: a confirmed original without moov is 404, and the log names it", async (t) => {
	const log = quiet(t);
	const { gate, stateDir, root } = makeGate(t);
	const original = path.join(root, "orig.mp4");
	fs.writeFileSync(original, Buffer.concat([box("ftyp", "isom"), box("mdat", "MEDIA")]));
	fs.writeFileSync(path.join(stateDir, "confirmed.json"), JSON.stringify({ [ASSET]: original }));
	const url = await listen(t, gate.app);
	assert.equal((await fetch(`${url}/video/${ASSET}`)).status, 404);
	assert.equal((await fetch(`${url}/video/${ASSET}`, { method: "HEAD" })).status, 404);
	assert.match(log.warn.join("\n"), new RegExp(`${ASSET}.*incomplete`));
});

// --- B. webhook and queue -------------------------------------------------

test("webhook: answers queued at once, even for a payload without an asset", async (t) => {
	const log = quiet(t);
	const { gate, exec } = makeGate(t);
	const url = await listen(t, gate.app);
	assert.deepEqual(await (await webhook(url, { foo: 1 })).json(), { status: "queued" });
	await gate.whenIdle();
	assert.equal(exec.calls.length, 0);
	assert.match(log.warn.join("\n"), /could not extract an asset/);
});

test("webhook: an image without a live photo clip is ignored, with no error", async (t) => {
	const log = quiet(t);
	const { gate, exec } = makeGate(t, { fetch: immich(assetRoute(ASSET, { type: "IMAGE", originalPath: "/data/a.jpg" })) });
	const url = await listen(t, gate.app);
	await webhook(url, videoEvent());
	await gate.whenIdle();
	assert.equal(exec.calls.length, 0);
	assert.deepEqual(log.error, []);
});

test("webhook: an id that is not a UUID is refused and never reaches Immich", async (t) => {
	const log = quiet(t);
	const { gate, exec, fetch: f } = makeGate(t);
	const url = await listen(t, gate.app);
	for (const id of ["../x", `${ASSET}/../x`, `x${ASSET}`, 7, [ASSET], { id: ASSET }]) {
		const res = await webhook(url, videoEvent({ id }));
		assert.equal(res.status, 400, JSON.stringify(id));
		assert.deepEqual(await res.json(), { status: "refused" });
	}
	await gate.whenIdle();
	assert.equal(f.calls.length, 0);
	assert.equal(exec.calls.length, 0);
	assert.match(log.warn.join("\n"), /not a UUID/);
});

// The webhook has no auth: a forged body must not choose the source file.
test("webhook: the type, the path and the Live Photo clip come from Immich, not from the body", async (t) => {
	quiet(t);
	const forged = { originalPath: "http://attacker.test/fast.mp4", originalFileName: "evil.mov", fileCreatedAt: "x", livePhotoVideoId: STILL };
	const { gate, exec, fetch: f, libraryDir } = makeGate(t, { exec: fakeExec(fps("60")), fetch: immichOk() });
	const url = await listen(t, gate.app);
	assert.equal((await webhook(url, videoEvent({ type: "IMAGE", ...forged }))).status, 200);
	await gate.whenIdle();
	const source = `${libraryDir}/upload/a/clip.mov`;
	assert.ok(exec.calls.every((c) => !c[1].includes(forged.originalPath)));
	const ffmpeg = exec.calls.find((c) => c[0] === "nice")[1];
	assert.equal(ffmpeg[ffmpeg.indexOf("-i") + 1], source);
	assert.equal(f.calls.find((c) => c.method === "POST").init.body.get("filename"), "clip.mov");
	assert.deepEqual(f.calls.map((c) => `${c.method} ${c.path}`), [`GET /api/assets/${ASSET}`, "POST /api/assets", "DELETE /api/assets", "PUT /api/jobs/videoConversion"]);
});

test("webhook: a body that calls an image a video changes nothing", async (t) => {
	quiet(t);
	const { gate, exec, fetch: f } = makeGate(t, { fetch: immich(assetRoute(ASSET, { type: "IMAGE", originalPath: "/data/a.jpg" })) });
	const url = await listen(t, gate.app);
	await webhook(url, videoEvent());
	await gate.whenIdle();
	assert.equal(exec.calls.length, 0);
	assert.deepEqual(methods(f), ["GET"]);
});

// The frame shows no picture for a 10-bit original. Immich transcodes every
// video whose pixel format does not end in "420p", so the gate waits for that.
test("a 30 fps video that is not 8-bit 4:2:0 is not offered as a raw original", async (t) => {
	const log = quiet(t);
	for (const [pixFmt, confirmed] of [["yuv420p10le\n", false], ["yuv444p,\n", false], ["yuvj420p\n", true]]) {
		log.log.length = 0;
		const { gate, stateDir } = makeGate(t, { exec: fakeExec(fps("30/1", pixFmt)), fetch: immich() });
		gate.enqueue(ASSET);
		await gate.whenIdle();
		assert.equal(fs.existsSync(path.join(stateDir, "confirmed.json")), confirmed, pixFmt);
		assert.equal(log.log.some((line) => line.includes("waiting for Immich's transcode")), !confirmed, pixFmt);
		assert.deepEqual(log.error, [], pixFmt);
	}
});

test("a failed colour transfer probe does not mark the original safe", async (t) => {
	const log = quiet(t);
	const script = { ffprobe: (args) => (args.includes("stream=color_transfer") ? { error: new Error("probe died") } : fps("30").ffprobe(args)) };
	const { gate, stateDir } = makeGate(t, { exec: fakeExec(script), fetch: immich() });
	gate.enqueue(ASSET);
	await gate.whenIdle();
	assert.equal(fs.existsSync(path.join(stateDir, "confirmed.json")), false);
	assert.match(log.error.join("\n"), /probe died/);
});

test("a 30 fps (or 29.97) 8-bit video is only probed and recorded as confirmed safe", async (t) => {
	quiet(t);
	for (const [out, label] of [["30/1\n", "30"], ["30000/1001,\n", "29.97 with csv comma"], ["25\n", "bare number"]]) {
		const { gate, exec, fetch: f, stateDir, libraryDir } = makeGate(t, { exec: fakeExec(fps(out)), fetch: immich() });
		gate.enqueue(ASSET);
		await gate.whenIdle();
		assert.deepEqual(exec.calls.map((c) => c[0]), ["ffprobe", "ffprobe", "ffprobe"], label);
		assert.equal(exec.calls[0][1].at(-1), `${libraryDir}/upload/a/clip.mov`, label);
		assert.deepEqual(methods(f), ["GET"], label);
		const confirmed = JSON.parse(fs.readFileSync(path.join(stateDir, "confirmed.json"), "utf8"));
		assert.deepEqual(confirmed, { [ASSET]: `${libraryDir}/upload/a/clip.mov` }, label);
	}
});

test("a 60 fps video is normalized: ffmpeg under nice, upload, then delete, then re-transcode", async (t) => {
	quiet(t);
	const { gate, exec, fetch: f, stateDir } = makeGate(t, { exec: fakeExec(fps("60/1,\n")), fetch: immichOk() });
	gate.enqueue(ASSET);
	await gate.whenIdle();
	const ffmpeg = exec.calls.find((c) => c[0] === "nice")[1];
	assert.deepEqual(ffmpeg.slice(0, 4), ["-n", "15", "ffmpeg", "-y"]);
	assert.ok(ffmpeg.includes("-threads") && ffmpeg.includes("30"));
	assert.deepEqual(f.calls.map((c) => `${c.method} ${c.path}`), [`GET /api/assets/${ASSET}`, "POST /api/assets", "DELETE /api/assets", "PUT /api/jobs/videoConversion"]);
	const form = f.calls[1].init.body;
	assert.equal(form.get("filename"), "clip.mov");
	assert.equal(form.get("fileCreatedAt"), "c");
	assert.equal(form.get("fileModifiedAt"), "m");
	assert.equal(f.calls[1].init.headers["x-api-key"], "test-key");
	assert.deepEqual(JSON.parse(f.calls[2].init.body), { ids: [ASSET], force: true });
	assert.deepEqual(fs.readdirSync(path.join(stateDir, "tmp")), []);
});

// An upload sends the clip first: its webhook comes before anything names it.
test("a Live Photo clip above 30 fps is left alone until its still's webhook, then replaced and paired", async (t) => {
	const log = quiet(t);
	const f = immichOk({
		...assetRoute(STILL, STILL_ASSET),
		[`PATCH /api/assets/${STILL}`]: () => ({ body: {} }),
	});
	const { gate, stateDir } = makeGate(t, { exec: fakeExec(fps("60", "yuv420p", "1B2C-CID\n")), fetch: f });
	gate.enqueue(ASSET);
	await gate.whenIdle();
	assert.deepEqual(methods(f), ["GET"]);
	assert.equal(fs.existsSync(path.join(stateDir, "confirmed.json")), false);
	assert.match(log.log.join("\n"), /waiting for its still/);

	gate.enqueue(STILL);
	await gate.whenIdle();
	assert.deepEqual(methods(f), ["GET", "GET", "GET", "POST", "DELETE", "PATCH", "PUT"]);
	assert.deepEqual(log.error, []);
});

test("upload metadata falls back to now and the file name when Immich gives none", async (t) => {
	quiet(t);
	const { gate, fetch: f, clock } = makeGate(t, { exec: fakeExec(fps("60")), fetch: immichOk(assetRoute(ASSET, { type: "VIDEO", originalPath: "/data/x.mp4" })) });
	gate.enqueue(ASSET);
	await gate.whenIdle();
	const form = f.calls[1].init.body;
	assert.equal(form.get("filename"), `${ASSET}-normalized.mp4`);
	assert.equal(form.get("fileCreatedAt"), new Date(form.get("fileCreatedAt")).toISOString());
	assert.ok(clock.ms > 0);
});

test("the original is never deleted when the upload fails", async (t) => {
	const log = quiet(t);
	const { gate, fetch: f, sleeps } = makeGate(t, {
		exec: fakeExec(fps("60")),
		fetch: immichOk({ "POST /api/assets": () => ({ status: 500, body: "disk full" }) }),
	});
	gate.enqueue(ASSET);
	await gate.whenIdle();
	assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 0);
	assert.equal(f.calls.filter((c) => c.method === "POST").length, 3);
	assert.deepEqual(sleeps, [8000, 8000]);
	assert.match(log.error.join("\n"), /upload failed: 500 disk full/);
	assert.match(log.error.join("\n"), /FAILED after 3 attempts/);
});

test("a failed attempt leaves no normalized file in tmp/", async (t) => {
	quiet(t);
	const { gate, stateDir } = makeGate(t, {
		exec: fakeExec(fps("60")),
		fetch: immichOk({ "POST /api/assets": () => ({ status: 500, body: "x" }) }),
	});
	gate.enqueue(ASSET);
	await gate.whenIdle();
	assert.deepEqual(fs.readdirSync(path.join(stateDir, "tmp")), []);
});

test("an ffprobe error or odd output is retried three times, then the asset is left to Immich", async (t) => {
	for (const [script, why] of [[{ ffprobe: () => ({ error: new Error("probe died") }) }, /failed: probe died/], [fps("N/A\n"), /unexpected ffprobe output/]]) {
		const log = quiet(t);
		const { gate, exec, fetch: f } = makeGate(t, { exec: fakeExec(script), fetch: immich() });
		gate.enqueue(ASSET);
		await gate.whenIdle();
		assert.equal(exec.calls.length, 3);
		assert.deepEqual(methods(f), ["GET", "GET", "GET"]);
		assert.match(log.error.join("\n"), why);
		t.mock.restoreAll();
	}
});

test("a delete or job trigger failure is retried and logged", async (t) => {
	for (const [route, text] of [["DELETE /api/assets", /delete failed: 403/], ["PUT /api/jobs/videoConversion", /job trigger failed: 403/]]) {
		const log = quiet(t);
		const { gate } = makeGate(t, { exec: fakeExec(fps("60")), fetch: immichOk({ [route]: () => ({ status: 403, body: "no" }) }) });
		gate.enqueue(ASSET);
		await gate.whenIdle();
		assert.match(log.error.join("\n"), text);
		t.mock.restoreAll();
	}
});

test("a duplicate webhook for a queued asset is ignored; after it finished, a new one runs again", async (t) => {
	const log = quiet(t);
	const { gate, exec } = makeGate(t, { exec: fakeExec(fps("30")), fetch: immich() });
	gate.enqueue(ASSET);
	gate.enqueue(ASSET);
	await gate.whenIdle();
	assert.equal(exec.calls.length, 3);
	assert.match(log.log.join("\n"), /already queued\/in-flight/);
	gate.enqueue(ASSET);
	await gate.whenIdle();
	assert.equal(exec.calls.length, 6);
});

test("assets are processed one at a time, in order", async (t) => {
	quiet(t);
	let running = 0;
	let most = 0;
	const order = [];
	const exec = fakeExec();
	const slowProbe = (cmd, args, cb) => {
		const format = args.includes("stream=pix_fmt");
		running++; most = Math.max(most, running); if (args.includes("stream=avg_frame_rate")) order.push(args.at(-1));
		setTimeout(() => { running--; cb(null, format ? "yuv420p" : "30", ""); }, 5);
	};
	const ids = ["1", "2", "3"].map((n) => `${ASSET.slice(0, -1)}${n}`);
	const routes = Object.assign({}, ...ids.map((id) => assetRoute(id, { type: "VIDEO", originalPath: `/data/${id.slice(-1)}` })));
	const { gate } = makeGate(t, { exec: { fn: slowProbe, calls: exec.calls }, fetch: fakeFetch(routes) });
	for (const id of ids) gate.enqueue(id);
	await gate.whenIdle();
	assert.equal(most, 1);
	assert.deepEqual(order.map((p) => p.slice(-1)), ["1", "2", "3"]);
});

test("a live photo still: the clip is found via Immich, normalized and re-paired", async (t) => {
	quiet(t);
	const exec = fakeExec(fps("60"));
	const f = immichOk({
		...assetRoute(STILL, STILL_ASSET),
		...assetRoute(ASSET, { originalPath: "/data/upload/x/clip.mov", originalFileName: "IMG_1.MOV", fileCreatedAt: "c2", fileModifiedAt: "m2" }),
		[`PATCH /api/assets/${STILL}`]: () => ({ body: {} }),
	});
	const { gate, libraryDir } = makeGate(t, { exec, fetch: f });
	gate.enqueue(STILL);
	await gate.whenIdle();
	assert.ok(exec.calls.every((c) => c[0] === "ffprobe" || c[0] === "nice"), "only ffprobe, and ffmpeg under nice, run");
	assert.equal(exec.calls.find((c) => c[0] === "ffprobe")[1].at(-1), `${libraryDir}/upload/x/clip.mov`);
	assert.equal(f.calls.find((c) => c.method === "POST").init.body.get("filename"), "IMG_1.MOV");
	assert.deepEqual(JSON.parse(f.calls.find((c) => c.method === "DELETE").init.body).ids, [ASSET]);
	const patch = f.calls.find((c) => c.method === "PATCH");
	assert.deepEqual(JSON.parse(patch.init.body), { livePhotoVideoId: NEW_ASSET });
});

test("a live photo clip with no originalPath is retried and logged, and nothing is changed", async (t) => {
	const log = quiet(t);
	const f = fakeFetch({ ...assetRoute(STILL, STILL_ASSET), ...assetRoute(ASSET, {}) });
	const { gate, exec } = makeGate(t, { fetch: f });
	gate.enqueue(STILL);
	await gate.whenIdle();
	assert.match(log.error.join("\n"), /attempt 3\/3 failed: no originalPath found/);
	assert.equal(exec.calls.length, 0);
	assert.ok(f.calls.every((c) => c.method === "GET"));
});

test("a live photo whose asset lookup fails is retried and logged", async (t) => {
	const log = quiet(t);
	const f = fakeFetch({ ...assetRoute(STILL, STILL_ASSET), [`GET /api/assets/${ASSET}`]: () => ({ status: 404, body: "" }) });
	const { gate } = makeGate(t, { fetch: f });
	gate.enqueue(STILL);
	await gate.whenIdle();
	assert.match(log.error.join("\n"), new RegExp(`GET /api/assets/${ASSET} failed: 404`));
});

test("a failed re-pairing is retried and logged", async (t) => {
	const log = quiet(t);
	const f = immichOk({
		...assetRoute(STILL, STILL_ASSET),
		...assetRoute(ASSET, { originalPath: "/data/v.mov" }),
		[`PATCH /api/assets/${STILL}`]: () => ({ status: 400, body: "bad" }),
	});
	const { gate } = makeGate(t, { exec: fakeExec(fps("60")), fetch: f });
	gate.enqueue(STILL);
	await gate.whenIdle();
	assert.match(log.error.join("\n"), /live photo re-pairing failed: 400 bad/);
});

// The forced delete of the old clip clears the still's pairing in Immich, so a
// run from the start would find a plain image and end as a success.
test("after the old clip is deleted, a failed pairing or job trigger is retried alone", async (t) => {
	for (const failing of [`PATCH /api/assets/${STILL}`, "PUT /api/jobs/videoConversion"]) {
		const log = quiet(t);
		let deleted = false;
		let failures = 1;
		const routes = {
			[`GET /api/assets/${STILL}`]: () => ({ body: deleted ? { type: "IMAGE", livePhotoVideoId: null } : STILL_ASSET }),
			...assetRoute(ASSET, VIDEO),
			"DELETE /api/assets": () => { deleted = true; return { body: "" }; },
			[`PATCH /api/assets/${STILL}`]: () => ({ body: {} }),
		};
		const f = immichOk(routes);
		const answer = f.fn;
		f.fn = async (url, init = {}) => {
			const response = await answer(url, init);
			return `${init.method} ${new URL(url).pathname}` === failing && failures-- > 0 ? new Response("busy", { status: 500 }) : response;
		};
		const { gate } = makeGate(t, { exec: fakeExec(fps("60")), fetch: f });
		gate.enqueue(STILL);
		await gate.whenIdle();
		const done = f.calls.map((c) => `${c.method} ${c.path}`);
		assert.equal(done.filter((c) => c === failing).length, 2, failing);
		assert.equal(done.filter((c) => c === "POST /api/assets").length, 1, failing);
		assert.ok(done.includes("PUT /api/jobs/videoConversion"), failing);
		assert.match(log.error.join("\n"), /attempt 1\/3 failed/);
		assert.doesNotMatch(log.error.join("\n"), /FAILED after/);
		t.mock.restoreAll();
	}
});

test("whenIdle settles at once when nothing is queued", async (t) => {
	const { gate } = makeGate(t);
	await gate.whenIdle();
});
