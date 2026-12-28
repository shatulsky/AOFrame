# pi-video-gate - install/verify/revert

Standalone sidecar service, sitting between Immich and the frame. Three jobs:

1. **Video-ready gate** (`GET /video/:id`) - the frame fetches video through this
   instead of hitting Immich's `/api/assets/{id}/video/playback` directly. Only
   serves a file when it is complete: the MP4 boxes fill the file and include the
   index (`moov`) and the media (`mdat`). This applies to a transcoded file and to
   a confirmed original. A transcoded file must also be unchanged for 10 s.
   Otherwise the gate gives a plain 404, and the frame tries again at the next
   sync. It sends `Content-Length` and answers `HEAD`, so the frame downloads a
   video again when its cached size differs.
2. **fps normalization** - a second Immich `AssetCreate` webhook (separate from
   the frame's existing one) triggers this service to check any new video's
   frame rate and re-encode to 30fps if needed, outside Immich entirely (Immich
   itself has no fps-cap option at any settings level). The webhook has no
   authentication, so the gate takes only the asset id from its body (a body with
   an id that is not a UUID gets 400). It reads the type, the file path and the Live
   Photo clip from `GET /api/assets/{id}`. The re-encode tonemaps
   an HDR (PQ or HLG) source to BT.709 (needs an ffmpeg with `zscale`). An 8-bit 4:2:0 HDR video of
   30fps or less is replaced the same way and keeps its frame rate, because
   Immich does not transcode for colour transfer alone. A video of 30fps or less
   that is not 8-bit 4:2:0 (10-bit) is left to Immich's own transcode: the
   gate does not serve its original, and gives 404 until the transcode exists.
   An upload sends a Live Photo's clip before its still. So the gate does not
   replace a clip that has Apple's content identifier when the clip's own webhook
   comes: it replaces and pairs it on the webhook of the still. With no such
   webhook the clip stays as it is.
3. **Webcam clip capture** (`GET /webcam/clips`, `GET /webcam/clip/:id`) - grabs a
   fresh ~30s clip from each configured live webcam every 30 minutes (skipping
   the whole cycle while the frame is in its night-mode sleep window, if
   `frameControlUrl` is configured) and serves
   them for the app's own `WebcamClipSync` to mix into the normal slideshow
   rotation. Plain `-c copy`
   (stream-copy, no re-encode) - this workload is network-bound, not CPU-bound, so unlike
   job 2 above this needs no `nice`/`-threads` throttling. Master on/off switch
   at `GET`/`POST /webcam/enabled` (`webcam-enabled.json`, defaults to enabled) -
   when off, the scheduled/forced capture cycles do nothing, `/webcam/clips`
   returns an empty manifest, and `/webcam/clip/:id` 404s regardless of what's
   still cached on disk - the single flag the whole feature checks, see that
   endpoint's own comment in `server.js`.

## Prerequisites

- Node.js (developed against Node 22; any reasonably recent version should work).
- `ffmpeg`/`ffprobe` on the **host** directly (not just inside Immich's
  container) - `which ffmpeg` to confirm.
- `docker` CLI access for whichever user runs this, if deploying via Docker
  (see docker-compose.yml).
- An Immich API key with admin scope and `asset.read` (needed for `/api/system-config`-adjacent
  admin calls like the job trigger) - create one via Immich's web UI, **Account
  Settings -> API Keys -> New API Key**. Can reuse the same key already
  provisioned for the native app's `immich-secrets.json` if you'd rather not
  create a second one - it already has the needed scope.

## Install

1. Copy `config.example.json` to `config.json` and fill in your own values
   (`apiKey`, `libraryDir`, and optionally `webcams`/`frameControlUrl`/
   `deployHost`/`deploySshKey`).
2. If deploying to a remote host over SSH, run `./deploy.sh` (reads
   `deployHost`/`deploySshKey` from config.json - see that script's own header
   comment). It copies the code, runs `npm ci` (exact versions from the committed
   `package-lock.json`, install scripts skipped) if needed, and warns if
   `config.json` isn't present on the remote host yet (it never copies
   `config.json` itself, since it's a secret). Otherwise, copy the directory
   over by whatever means you prefer and run `npm ci --omit=dev --ignore-scripts` there directly.
3. Build and start the container (one-time; `deploy.sh` re-runs this
   automatically on later code changes):
   ```
   docker compose up -d --build
   ```
   `docker-compose.yml` uses `network_mode: host` (so `config.json`'s
   `http://localhost:2283` keeps resolving to Immich's published port) and
   bind-mounts the service's own folder (read-write) and Immich's library
   (read-only) into the container rather than baking code/config into the
   image - see that file's own header comment. The container runs as uid 1000
   (the owner of the service folder) with all capabilities dropped and a
   read-only root filesystem; if your service folder belongs to another user,
   change `user:` in the compose file.
   `restart: unless-stopped` means it survives a host reboot.
4. Register a second Immich workflow (leave the frame's existing
   `AssetCreate` -> `http://<your-frame-ip>:8099/action/immich-webhook` workflow
   untouched - this is a separate, additional one):
   ```
   POST http://<your-immich-host>:2283/api/workflows
   {
     "trigger": "AssetCreate",
     "steps": [{
       "method": "immich-plugin-core#webhook",
       "config": { "url": "http://<this-service-host>:8090/immich-webhook", "method": "POST" }
     }]
   }
   ```
   `GET /api/workflows/{id}` afterward to confirm it actually saved (the create
   response doesn't echo the `steps` array back).
5. Update the frame's video-fetch URL to point at this gate instead of Immich
   directly (the app's `AssetCacheSync.kt`/`ImmichClient.kt`, via
   `immich-secrets.json`'s `videoGateBaseUrl`), rebuild, reinstall.

## Verify

- `curl http://<host>:8090/video/<a real cached asset id>` - should
  return video bytes (200) if that asset already has an `encoded-video` file,
  or a plain 404 if not.
- Upload a real >30fps test video through Immich; watch the service's logs
  (`docker logs pi-video-gate -f`) for the `[webhook]` raw-body line
  (confirms the actual payload shape) and the `[process]`
  lines tracking fps detection, normalization, and replacement.
- Confirm via `docker exec <immich-postgres-container> psql ...` (or the web
  UI) that the original asset is gone and a new one exists with the same
  content at 30fps.
- Webcam clips: watch the logs for `[webcam] <id> refreshed` lines (first one
  fires immediately on service start, then every 30 min). `curl
  http://<host>:8090/webcam/clips` should list the configured camera ids
  once at least one successful grab has happened; `curl -o test.mp4
  http://<host>:8090/webcam/clip/<id>` should download a playable ~30s
  clip (`ffprobe test.mp4`). Point one camera's `streamUrl` at something invalid
  and confirm its id drops out of `/webcam/clips` after `MAX_STALE` (3h) while
  the others keep refreshing normally. The log shows one short `grab failed
  (N in a row)` warning per failed cycle. The 3rd consecutive failure of the
  same camera logs the last 4 lines of the ffmpeg output as `[webcam] ERROR <id>: ...` lines
  (once, for log-based error alerts). The earlier ffmpeg lines (banner, progress) are info lines. A source that plays audio only makes
  ffmpeg fail with `does not contain any stream`. That failure logs only the
  warning `the stream has no video`, never the ERROR lines. A camera whose stream is frozen (the
  new clip is byte-identical to the previous one) counts as a failed grab and
  logs `stream looks frozen`. Its old clip is not renewed, so it leaves
  `/webcam/clips` after `MAX_STALE` (3h). Every log line passes through
  `redact.js`: the query string (for example `?token=...`) and any
  `user:password@` part of a URL show as `<redacted>`, so stream tokens never
  reach the logs. Run the tests with `npm test`. A later successful grab resets the
  count. If `frameControlUrl` is configured,
  enable night mode with a wide sleep window and confirm the log shows `frame
  is asleep - skipping this cycle entirely` with no `ffmpeg`/webcam log lines
  during that window. `curl -X
  POST -H 'Content-Type: application/json' -d '{"enabled":false}'
  http://<host>:8090/webcam/enabled` then confirm `/webcam/clips`
  returns `{"clips":[]}`, `/webcam/clip/<id>` 404s even for a still-cached
  clip, and a forced `POST /webcam/refresh` returns `{"status":"disabled"}`
  without any new `[webcam]` log lines - re-enable the same way afterward.

## Live check of the Immich contract

`immich-live.test.js` finds a renamed API field, which the
fakes of the other tests cannot. Run it after an Immich upgrade, on the Immich
host (not in the container), in this folder. It needs `ffmpeg`, `ffprobe` and `node` there:

```
IMMICH_LIVE=1 node --test immich-live.test.js
```

It uploads a small still and clip of its own, pairs them, and runs the gate on
them as on a Live Photo, the clip's own webhook first: the path lookup, the normalization, the upload, the
delete by id, the pairing and the video conversion job. Then it deletes by id
the assets that it created. It takes about 40 s, mostly the two 15 s waits for
the deployed gate (`IMMICH_LIVE_SETTLE_MS`). The test assets can show on the
frame until its next sync. The job takes only the videos with no transcoded
file (the gate itself forces all of them). The check does not cover the webhook
payload.

## Revert / uninstall

```
docker compose down
rm -rf <this deployed directory>
```
Then `DELETE /api/workflows/{id}` for the second workflow created in step 4
above (leave the frame's own original workflow alone), and revert the app's
video-fetch config back to hitting Immich directly.
