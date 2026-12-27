/* Stub tests for app/release.sh's adb relay (ADB_SSH_HOST).
 * The script is copied into a temp folder with a fake gradlew.bat, a fake APK
 * and an immich-secrets.json. adb, ssh and scp are stub programs on PATH that
 * log every call to $SB/calls. ssh runs its remote command locally with
 * VIA_RELAY=1, so the stub adb can answer as the relay machine would.
 * $SB/direct says whether the frame answers adb from "this PC".
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const RELEASE = path.join(__dirname, "..", "..", "app", "release.sh");

function findBash() {
	for (const p of ["C:/Program Files/Git/bin/bash.exe", "bash"]) {
		const r = spawnSync(p, ["-c", "echo ok"], { encoding: "utf8" });
		if (r.status === 0 && r.stdout.trim() === "ok") return p;
	}
	return null;
}
const BASH = findBash();
const opts = { skip: BASH ? false : "no working bash" };
const unix = (p) => p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d) => "/" + d.toLowerCase());

const ADB = `#!/usr/bin/env bash
echo "adb\${VIA_RELAY:+ (relay)} $*" >> "$SB/calls"
reach() { [ -n "\${VIA_RELAY:-}" ] && [ "$(cat "$SB/relay")" = up ] || { [ -z "\${VIA_RELAY:-}" ] && [ "$(cat "$SB/direct")" = up ]; }; }
case "$*" in
	*get-state*) reach && echo device || { echo "error: device not found" >&2; exit 1; } ;;
	*"ls -Zd"*) echo "u:object_r:app_data_file:s0:c512,c768 /data/data/dev.aoframe" ;;
	*"stat -c"*) echo u0_a41 ;;
	*"ls -Zd"*) echo "u:object_r:app_data_file:s0:c512,c768 /data/data/dev.aoframe" ;;
esac
exit 0
`;
const SSH = `#!/usr/bin/env bash
echo "ssh $*" >> "$SB/calls"
VIA_RELAY=1 bash -c "\${@: -1}"
`;
const SCP = `#!/usr/bin/env bash
echo "scp $*" >> "$SB/calls"
`;

function sandbox({ direct, relay = "up" }) {
	const sb = fs.mkdtempSync(path.join(os.tmpdir(), "aoframe-release-"));
	const app = path.join(sb, "app");
	const bin = path.join(sb, "bin");
	fs.mkdirSync(path.join(app, "app", "build", "outputs", "apk", "release"), { recursive: true });
	fs.mkdirSync(bin);
	fs.copyFileSync(RELEASE, path.join(app, "release.sh"));
	fs.writeFileSync(path.join(app, "gradlew.bat"), "exit 0\n", { mode: 0o755 });
	fs.writeFileSync(path.join(app, "app", "build", "outputs", "apk", "release", "app-release.apk"), "apk");
	fs.writeFileSync(path.join(app, "immich-secrets.json"), JSON.stringify({ frameAddr: "192.168.1.50:5555" }));
	for (const [name, body] of [["adb", ADB], ["ssh", SSH], ["scp", SCP]]) fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
	fs.writeFileSync(path.join(sb, "direct"), direct);
	fs.writeFileSync(path.join(sb, "relay"), relay);
	fs.writeFileSync(path.join(sb, "calls"), "");
	return { sb, app, bin };
}

function release({ sb, app, bin }, env = {}) {
	const script = `export PATH="${unix(bin)}:$PATH"; export SB="${unix(sb)}"; bash "${unix(app)}/release.sh"`;
	const r = spawnSync(BASH, ["-c", script], { encoding: "utf8", env: { ...process.env, JAVA_HOME: "x", ...env } });
	const calls = fs.readFileSync(path.join(sb, "calls"), "utf8");
	fs.rmSync(sb, { recursive: true, force: true });
	return { ...r, calls };
}

test("the frame answers from this PC: plain adb, no ssh or scp", opts, () => {
	const r = release(sandbox({ direct: "up" }), { ADB_SSH_HOST: "pi@lan-host" });
	assert.equal(r.status, 0, r.stderr);
	assert.doesNotMatch(r.calls, /^(ssh|scp) /m);
	assert.match(r.calls, /^adb -s 192\.168\.1\.50:5555 install -r app\/build\/outputs\/apk\/release\/app-release\.apk$/m);
	assert.match(r.calls, /chcon u:object_r:app_data_file:s0:c512,c768 \/data\/data\/dev\.aoframe\/files /);
	assert.match(r.calls, /^adb -s 192\.168\.1\.50:5555 shell am start -n dev\.aoframe\/\.MainActivity$/m);
});

test("the frame does not answer from this PC: every adb call runs on ADB_SSH_HOST, files copied first, temp removed", opts, () => {
	const r = release(sandbox({ direct: "down" }), { ADB_SSH_HOST: "pi@lan-host", ADB_SSH_KEY: "k" });
	assert.equal(r.status, 0, r.stderr);
	assert.match(r.stdout, /relaying adb through pi@lan-host/);
	assert.match(r.calls, /^scp -q -i k .*app-release\.apk pi@lan-host:\/tmp\/aoframe-release-\d+\/app-release\.apk$/m);
	assert.match(r.calls, /^scp -q -i k .*immich-secrets\.json pi@lan-host:\/tmp\/aoframe-release-\d+\/immich-secrets\.json$/m);
	assert.match(r.calls, /^adb \(relay\) -s 192\.168\.1\.50:5555 install -r \/tmp\/aoframe-release-\d+\/app-release\.apk$/m);
	assert.match(r.calls, /^adb \(relay\) -s 192\.168\.1\.50:5555 shell am start -n dev\.aoframe\/\.MainActivity$/m);
	const afterConnect = r.calls.split("\n").filter((l) => /^adb -s .* (install|push|shell)/.test(l));
	assert.deepEqual(afterConnect, [], "no adb call from this PC after the switch to the relay");
	assert.match(r.calls.trim().split("\n").at(-1), /^ssh -i k .*rm -rf \/tmp\/aoframe-release-\d+$/, "the temp folder on the relay is removed last");
});

test("the frame does not answer and no ADB_SSH_HOST: stop with a hint, nothing installed", opts, () => {
	const r = release(sandbox({ direct: "down" }));
	assert.equal(r.status, 1);
	assert.match(r.stderr, /Set ADB_SSH_HOST/);
	assert.doesNotMatch(r.calls, /install/);
});

test("the relay cannot reach the frame either: stop, nothing installed, temp removed", opts, () => {
	const r = release(sandbox({ direct: "down", relay: "down" }), { ADB_SSH_HOST: "pi@lan-host" });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /from pi@lan-host either/);
	assert.doesNotMatch(r.calls, /install/);
	assert.match(r.calls, /rm -rf \/tmp\/aoframe-release-/);
});
