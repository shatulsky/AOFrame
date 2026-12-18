#!/usr/bin/env bash
# Builds AOFrame's release variant, installs it onto the frame over
# network ADB, and launches it.
#
# Signed with the debug keystore (see app/build.gradle.kts's release
# signingConfig) - a sideload-only device typically has no Play Store, so
# a dedicated release keystore buys nothing here, and
# matching the existing signature is what lets `adb install -r` upgrade
# in place without wiping app data (immich-secrets.json, the asset-cache
# DB/disk cache, night-mode/countdown config).
#
# Also (re-)provisions immich-secrets.json from the local copy at
# AOFrame/immich-secrets.json after installing, so this script doesn't
# need to fall back on recovering the API key from the Pi by hand every
# time a fresh install (a connectedDebugAndroidTest wipe, or a brand new
# checkout) loses it. Uses root (`su -c`), not `run-as` - the release
# build isn't debuggable, so `run-as` fails against it.
#
# Deliberately does NOT run the test suite - that's a separate, explicit
# step (./gradlew.bat testDebugUnitTest / connectedDebugAndroidTest).
# connectedDebugAndroidTest in particular uninstalls both the app and its
# test APK after the run, wiping app data in the process - this script is
# for getting a real build onto the frame and running it, not for
# verifying it.
#
# Usage: ./release.sh   (run from anywhere - paths are relative to this file)
#
# Reads the frame's ADB address from immich-secrets.json's "frameAddr"
# field (copy immich-secrets.example.json to immich-secrets.json and fill
# in your own values first) rather than hardcoding it.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

SECRETS_FILE="immich-secrets.json"
if [ ! -f "$SECRETS_FILE" ]; then
	echo "$SECRETS_FILE not found - copy immich-secrets.example.json to $SECRETS_FILE and fill in your own values first." >&2
	exit 1
fi

FRAME_ADDR="$(node -e "const c=require('./$SECRETS_FILE'); if(!c.frameAddr) throw new Error('missing frameAddr'); console.log(c.frameAddr)")"
PACKAGE="dev.aoframe"
ACTIVITY="$PACKAGE/.MainActivity"

# No separate JDK install on this dev machine - reuse Android Studio's
# bundled JBR, same as every other build command in this repo's history.
# Respects an already-exported JAVA_HOME so this still works on a
# different dev machine.
export JAVA_HOME="${JAVA_HOME:-C:/Program Files/Android/Android Studio/jbr}"

echo "Building release APK..."
./gradlew.bat :app:assembleRelease --console=plain

APK="$(find app/build/outputs/apk/release -name '*.apk' | head -n1)"
if [ -z "$APK" ]; then
	echo "No release APK found under app/build/outputs/apk/release" >&2
	exit 1
fi

# Optional ADB relay. Some networks stop this PC from reaching the frame (for
# example a VPN that takes the LAN route). Set ADB_SSH_HOST=user@host (and
# ADB_SSH_KEY=path, optional) to another machine on the frame's LAN that has
# adb: when the frame does not answer from here, every adb command runs there
# over SSH, and the files go there first (removed after). Unset: adb only.
RELAY=0
REMOTE_TMP="/tmp/aoframe-release-$$"
relay_ssh() { MSYS_NO_PATHCONV=1 ssh ${ADB_SSH_KEY:+-i "$ADB_SSH_KEY"} -o BatchMode=yes -o StrictHostKeyChecking=accept-new "$ADB_SSH_HOST" "$@"; }
relay_scp() { MSYS_NO_PATHCONV=1 scp -q ${ADB_SSH_KEY:+-i "$ADB_SSH_KEY"} -o BatchMode=yes -o StrictHostKeyChecking=accept-new "$1" "$ADB_SSH_HOST:$2"; }
adbx() {
	if [ "$RELAY" -eq 1 ]; then
		relay_ssh "adb $(printf '%q ' "$@")"
	else
		MSYS_NO_PATHCONV=1 adb "$@"
	fi
}
# The path a local file has where adb runs (copied to the relay first).
stage() {
	if [ "$RELAY" -eq 1 ]; then
		relay_scp "$1" "$REMOTE_TMP/$(basename "$1")"
		echo "$REMOTE_TMP/$(basename "$1")"
	else
		echo "$1"
	fi
}
frame_ready() { adbx connect "$FRAME_ADDR" >/dev/null 2>&1 || true; [ "$(adbx -s "$FRAME_ADDR" get-state 2>/dev/null | tr -d '\r')" = "device" ]; }

echo "Connecting to the frame ($FRAME_ADDR)..."
if ! frame_ready; then
	if [ -z "${ADB_SSH_HOST:-}" ]; then
		echo "The frame does not answer over adb from this machine. Set ADB_SSH_HOST to a machine on its LAN to relay through it." >&2
		exit 1
	fi
	echo "The frame does not answer from here: relaying adb through $ADB_SSH_HOST..."
	RELAY=1
	relay_ssh "mkdir -p $REMOTE_TMP && chmod 700 $REMOTE_TMP"
	trap 'relay_ssh "rm -rf $REMOTE_TMP" || true' EXIT
	frame_ready || { echo "The frame does not answer over adb from $ADB_SSH_HOST either." >&2; exit 1; }
fi

echo "Installing $APK..."
adbx -s "$FRAME_ADDR" install -r "$(stage "$APK")"

echo "Provisioning $SECRETS_FILE..."
# The app's SELinux label, with its categories (c512,c768). The frame's toolbox
# chcon has no --reference, so read the label from the app folder.
APP_CTX="$(adbx -s "$FRAME_ADDR" shell "su -c 'ls -Zd /data/data/$PACKAGE'" | tr -d '\r' | awk '{print $1}')"
case "$APP_CTX" in u:object_r:*) ;; *) echo "Cannot read the SELinux label of /data/data/$PACKAGE (got: $APP_CTX)" >&2; exit 1 ;; esac
adbx -s "$FRAME_ADDR" push "$(stage "$SECRETS_FILE")" /data/local/tmp/immich-secrets.json >/dev/null
APP_UID="$(adbx -s "$FRAME_ADDR" shell "su -c 'stat -c %U /data/data/$PACKAGE'" | tr -d '\r')"
adbx -s "$FRAME_ADDR" shell "su -c '
	mkdir -p /data/data/$PACKAGE/files &&
	chown $APP_UID:$APP_UID /data/data/$PACKAGE/files &&
	chmod 771 /data/data/$PACKAGE/files &&
	cp /data/local/tmp/immich-secrets.json /data/data/$PACKAGE/files/immich-secrets.json &&
	chown $APP_UID:$APP_UID /data/data/$PACKAGE/files/immich-secrets.json &&
	chmod 660 /data/data/$PACKAGE/files/immich-secrets.json &&
	chcon $APP_CTX /data/data/$PACKAGE/files /data/data/$PACKAGE/files/immich-secrets.json &&
	rm /data/local/tmp/immich-secrets.json
'"

echo "Force-stopping Frameo (safety-net launcher) and launching $PACKAGE..."
adbx -s "$FRAME_ADDR" shell am force-stop net.frameo.frame
adbx -s "$FRAME_ADDR" shell am start -n "$ACTIVITY"

echo "Done - $PACKAGE installed and launched on the frame (ADB connection left open)."
