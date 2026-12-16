package dev.aoframe.webcam

import android.content.Context
import android.util.Log
import dev.aoframe.cache.AssetCacheDatabase
import dev.aoframe.cache.assetCacheDir
import dev.aoframe.immich.ImmichAsset
import dev.aoframe.immich.ImmichAssetType
import dev.aoframe.immich.ImmichSecretsStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

private const val TAG = "WebcamClipSync"

// Fixed placeholder, not probed per-clip - SlideshowRenderer.showVideo()
// never touches photoView/backdrop for VIDEO-type assets, so the real
// dimensions are never read.
private const val PLACEHOLDER_WIDTH = 1920
private const val PLACEHOLDER_HEIGHT = 1080

private const val MANIFEST_QUICK_TIMEOUT_SECONDS = 3L

private val CLIP_FILE_NAME = Regex("webcam-(.+)-video(\\.\\d+)?(\\.tmp)?")

private val JSON_MEDIA_TYPE = "application/json".toMediaType()

// Syncs overlap, and each caller makes its own WebcamClipSync, so this is
// shared by all of them. The lock guards the clip files, not the network:
// no call waits for a download of another.
private val clipLock = Any()
private val manifestRequests = AtomicLong()
private val downloads = AtomicLong()
private val activeTempFiles = mutableSetOf<String>()
private var newestRequest = 0L
private var newestManifest = emptySet<String>()

/**
 * Parallel, independent cache-registration pipeline for webcam clips
 * captured by an external video-transcode gate service. Deliberately
 * never touches AssetCacheDatabase's
 * `assets` table (Immich-owned only - see AssetCacheSync's own staleness
 * eviction, which operates exclusively on that table) - only registers
 * into the shared `cached_files` table via recordCachedFile(), so an
 * Immich resync can never evict a webcam clip. This class owns the
 * webcam clips' file lifecycle entirely instead (plain overwrite-in-place
 * on every sync).
 */
class WebcamClipSync(
    private val context: Context,
    private val db: AssetCacheDatabase,
    // Same video-transcode gate sidecar as AssetCacheSync.kt's own
    // videoGateBaseUrl (webcam clips are served by the same service).
    // Read from config (immich-secrets.json's videoGateBaseUrl) - blank
    // if unset, which fails every request below (already caught
    // per-call, same "fails open"/best-effort behavior as a gate that's
    // unreachable). Overridable (constructor param) for tests, same
    // pattern as WeatherClient's injectable baseUrl.
    private val videoGateBaseUrl: String = ImmichSecretsStore.load(context)?.videoGateBaseUrl.orEmpty()
) {
    private val cacheDir = assetCacheDir(context)
    private val http = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    // Companion to sync() below for the on-screen webcam button's instant
    // switch (MainActivity.toggleWebcamOnlyMode()): shows the clips already
    // on disk instead of waiting for a re-download. It still asks the gate
    // for the manifest (cheap, short timeout), so a camera that the gate
    // dropped since the last sync() is not shown. If the gate does not
    // answer, the files on disk are those of the last manifest that did
    // arrive. Empty return means "nothing cached yet", and callers fall
    // back to the real sync() in that case.
    suspend fun cachedAssets(): List<ImmichAsset> = withContext(Dispatchers.IO) {
        val ids = try {
            fetchAndApplyManifest(MANIFEST_QUICK_TIMEOUT_SECONDS)
        } catch (error: Exception) {
            Log.w(TAG, "Failed to fetch webcam manifest - using the clips on disk", error)
            clipIdsOnDisk()
        }
        ids.filter { id -> File(cacheDir, "webcam-$id-video").exists() }.map(::clipAsset)
    }

    // Any per-camera or manifest-fetch failure is caught here and simply
    // omits that camera from the returned list, never fails the whole
    // sync - some cameras may simply be unavailable at any given moment.
    // Caller (MainActivity.syncAssets()) merges this into the
    // normal Immich asset list.
    suspend fun sync(): List<ImmichAsset> = withContext(Dispatchers.IO) {
        val ids = try {
            // Before the downloads: they are slow, and can be cancelled.
            fetchAndApplyManifest()
        } catch (error: Exception) {
            Log.w(TAG, "Failed to fetch webcam manifest - skipping this sync", error)
            return@withContext emptyList()
        }

        val downloaded = mutableListOf<String>()
        for (id in ids) {
            try {
                downloadClip(id)
                downloaded.add(id)
            } catch (error: Exception) {
                Log.w(TAG, "Failed to download webcam clip '$id' - omitting from this rotation", error)
            }
        }
        // A newer manifest can drop a camera while this sync downloads.
        synchronized(clipLock) { downloaded.filter { it in newestManifest } }.map(::clipAsset)
    }

    private fun clipAsset(id: String) = ImmichAsset(
        id = "webcam-$id",
        type = ImmichAssetType.VIDEO,
        videoId = null,
        width = PLACEHOLDER_WIDTH,
        height = PLACEHOLDER_HEIGHT
    )

    private fun clipIdsOnDisk(): List<String> = clipFilesOnDisk().map { it.first }.distinct()

    // Camera id to file name, for clips and their temp files.
    private fun clipFilesOnDisk(): List<Pair<String, String>> =
        cacheDir.list().orEmpty().mapNotNull { name ->
            CLIP_FILE_NAME.matchEntire(name)?.let { it.groupValues[1] to name }
        }

    // Returns the cameras of the newest manifest. The reply to an older
    // request can arrive last: it must not replace a newer one.
    private fun fetchAndApplyManifest(timeoutSeconds: Long = 0): List<String> {
        val requestNumber = manifestRequests.incrementAndGet()
        val manifest = fetchManifest(timeoutSeconds)
        return synchronized(clipLock) {
            if (requestNumber > newestRequest) {
                newestRequest = requestNumber
                newestManifest = manifest.toSet()
                removeDroppedClips(newestManifest)
            }
            newestManifest.toList()
        }
    }

    // Only call with a manifest that the gate really sent. A camera that
    // is not in it (removed, stale, or the feature is switched off) must
    // not stay on the frame.
    private fun removeDroppedClips(manifest: Set<String>) {
        for (id in clipIdsOnDisk() - manifest) {
            try {
                clipFilesOnDisk().filter { it.first == id }.forEach { File(cacheDir, it.second).delete() }
                db.deleteCachedFiles("webcam-$id")
                WebcamSyncState.forget(context, id)
            } catch (error: Exception) {
                Log.w(TAG, "Failed to remove the clip of dropped webcam '$id'", error)
            }
        }
    }

    // Backs the on-screen webcam-only button - the video-transcode gate's
    // own "force update" action, called directly from the frame (same
    // host it already talks to for the manifest/clips above). Fire-and-
    // forget on the gate's side (see its POST /webcam/refresh) - this
    // just triggers it, the caller is expected to poll isCycleInProgress()
    // afterwards.
    suspend fun forceRefreshOnPi() = withContext(Dispatchers.IO) {
        val request = Request.Builder()
            .url("$videoGateBaseUrl/webcam/refresh")
            .post("{}".toRequestBody(JSON_MEDIA_TYPE))
            .build()
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw IOException("webcam refresh trigger failed: ${response.code}")
        }
    }

    // Master on/off switch (an admin panel's /frameo/webcam toggle) -
    // backs MainActivity's decision to show/hide controlWebcamOnlyButton.
    // Fails open to `true` on any error, same direction as
    // isCycleInProgress() below - a gate that's briefly unreachable
    // shouldn't hide a button someone otherwise expects to be there;
    // pressing it while the gate is down just fails
    // gracefully like every other webcam action already does. Note this
    // is NOT what keeps webcam clips out of the shuffled rotation when
    // disabled - that's handled entirely server-side (server.js's
    // GET /webcam/clips returns an empty manifest when disabled, so
    // sync() below already returns nothing extra to check here).
    suspend fun isFeatureEnabled(): Boolean = withContext(Dispatchers.IO) {
        try {
            val request = Request.Builder().url("$videoGateBaseUrl/webcam/enabled").get().build()
            http.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@withContext true
                val body = response.body?.string().orEmpty()
                JSONObject(body).optBoolean("enabled", true)
            }
        } catch (error: Exception) {
            true
        }
    }

    // Polled after forceRefreshOnPi() - true while the Pi is still capturing
    // (see server.js's webcamCycleInProgress). A failed/unreachable check
    // reads as "not in progress" (fail open) so a control-server hiccup
    // can't strand the caller in an infinite poll loop.
    suspend fun isCycleInProgress(): Boolean = withContext(Dispatchers.IO) {
        try {
            val request = Request.Builder().url("$videoGateBaseUrl/webcam/status").get().build()
            http.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@withContext false
                val body = response.body?.string().orEmpty()
                JSONObject(body).optBoolean("cycleInProgress", false)
            }
        } catch (error: Exception) {
            false
        }
    }

    private fun fetchManifest(timeoutSeconds: Long = 0): List<String> {
        val request = Request.Builder().url("$videoGateBaseUrl/webcam/clips").get().build()
        val call = http.newCall(request)
        // 0 keeps only the client's own connect and read timeouts.
        call.timeout().timeout(timeoutSeconds, TimeUnit.SECONDS)
        call.execute().use { response ->
            if (!response.isSuccessful) throw IOException("webcam manifest fetch failed: ${response.code}")
            val body = response.body?.string().orEmpty()
            val clips = JSONObject(body).getJSONArray("clips")
            return (0 until clips.length()).map { clips.getString(it) }
        }
    }

    // Unconditional re-download on every sync, no freshness check - the
    // manifest carries no timestamp to compare against, and files are
    // small (a few MB) at a ~30-min cadence, so conditional-download
    // logic isn't worth the added complexity.
    //
    // Downloads into its own ".tmp" file first (two syncs can download the
    // same camera at the same time) and only renames it onto
    // `destination` once the transfer fully succeeds (mirrors server.js's
    // own .tmp.mp4 + renameSync pattern on the gate side). Without this,
    // writing straight into `destination` truncates-and-rewrites the exact
    // file SlideshowRenderer may currently have open for playback/preload,
    // which showed up as ~30s black screens mid-rotation.
    private fun downloadClip(id: String) {
        val assetId = "webcam-$id"
        val destination = File(cacheDir, "$assetId-video")
        val tempFile = File(cacheDir, "$assetId-video.${downloads.incrementAndGet()}.tmp")
        val request = Request.Builder().url("$videoGateBaseUrl/webcam/clip/$id").get().build()
        synchronized(clipLock) {
            removeLeftoverTempFiles(id)
            activeTempFiles.add(tempFile.name)
        }
        try {
            fetchClip(request, id, tempFile)
            publishClip(id, assetId, tempFile, destination)
        } finally {
            // Gone already after a successful rename.
            tempFile.delete()
            synchronized(clipLock) { activeTempFiles.remove(tempFile.name) }
        }
    }

    // A killed process leaves its temp file behind. Call under clipLock.
    private fun removeLeftoverTempFiles(id: String) {
        clipFilesOnDisk()
            .filter { (camera, name) -> camera == id && name.endsWith(".tmp") && name !in activeTempFiles }
            .forEach { File(cacheDir, it.second).delete() }
    }

    private fun fetchClip(request: Request, id: String, tempFile: File) {
        http.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw IOException("webcam clip '$id' fetch failed: ${response.code}")
            val responseBody = response.body ?: throw IOException("empty body for webcam clip '$id'")
            tempFile.parentFile?.mkdirs()
            responseBody.byteStream().use { input ->
                tempFile.outputStream().use { output -> input.copyTo(output) }
            }
        }
    }

    private fun publishClip(id: String, assetId: String, tempFile: File, destination: File) {
        synchronized(clipLock) {
            if (id !in newestManifest) {
                throw IOException("webcam '$id' was dropped during the download")
            }
            if (!tempFile.renameTo(destination)) {
                throw IOException("failed to move downloaded webcam clip '$id' into place")
            }
            db.recordCachedFile(assetId, "VIDEO", destination.absolutePath, destination.length())
            WebcamSyncState.recordSynced(context, id)
        }
    }
}
