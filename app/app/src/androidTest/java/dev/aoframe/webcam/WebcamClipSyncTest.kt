package dev.aoframe.webcam

import androidx.test.platform.app.InstrumentationRegistry
import dev.aoframe.cache.AssetCacheDatabase
import dev.aoframe.cache.assetCacheDir
import dev.aoframe.immich.ImmichAssetType
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Fast, deterministic tests for WebcamClipSync's manifest handling and
 * per-camera failure isolation, using MockWebServer instead of the real
 * pi-video-gate sidecar - same reasoning/instrumented-not-plain-JVM
 * choice as WeatherClientTest (org.json needs a real Android runtime).
 * Uses a real AssetCacheDatabase (not mocked) to also confirm the "never
 * touches the `assets` table, only `cached_files`" design actually holds.
 */
class WebcamClipSyncTest {
    private lateinit var server: MockWebServer
    private lateinit var db: AssetCacheDatabase

    @Before
    fun setUp() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        context.deleteDatabase("asset-cache.db")
        db = AssetCacheDatabase(context)
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        db.close()
        InstrumentationRegistry.getInstrumentation().targetContext.deleteDatabase("asset-cache.db")
        // Already shut down by isCycleInProgressFailsOpenToFalseWhenUnreachable
        // itself, in that one test's case - double-shutdown throws.
        try { server.shutdown() } catch (error: Exception) {}
    }

    private fun sync(): WebcamClipSync {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        return WebcamClipSync(context, db, videoGateBaseUrl = server.url("/").toString().removeSuffix("/"))
    }

    @Test
    fun downloadsEveryClipInTheManifestAndRegistersItWithoutTouchingTheAssetsTable() = runBlocking {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/webcam/clips" -> MockResponse().setBody("""{"clips":["cam-a","cam-b"]}""")
                "/webcam/clip/cam-a" -> MockResponse().setBody("clip-a-bytes")
                "/webcam/clip/cam-b" -> MockResponse().setBody("clip-b-bytes")
                else -> MockResponse().setResponseCode(404)
            }
        }

        val assets = sync().sync()

        assertEquals(2, assets.size)
        assertTrue(assets.all { it.type == ImmichAssetType.VIDEO })
        assertEquals(setOf("webcam-cam-a", "webcam-cam-b"), assets.map { it.id }.toSet())

        // Registered in cached_files (what SlideshowRenderer actually reads)...
        val pathA = db.cachedFilePath("webcam-cam-a", "VIDEO")
        assertTrue(pathA != null && java.io.File(pathA).readText() == "clip-a-bytes")
        // ...but never inserted into the Immich-owned `assets` table -
        // the key trick that keeps an Immich resync from ever evicting a
        // webcam clip (see AssetCacheDatabase.computeStaleAssetIds()).
        assertEquals(0, db.assetCount())
    }

    @Test
    fun aFailedManifestFetchReturnsAnEmptyListInsteadOfThrowing() = runBlocking {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = MockResponse().setResponseCode(500)
        }

        val assets = sync().sync()

        assertEquals(emptyList<Any>(), assets)
    }

    @Test
    fun oneCameraFailingToDownloadIsOmittedWithoutAffectingTheOthers() = runBlocking {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/webcam/clips" -> MockResponse().setBody("""{"clips":["cam-ok","cam-down"]}""")
                "/webcam/clip/cam-ok" -> MockResponse().setBody("clip-ok-bytes")
                // Simulates a camera the gate knows about but has no
                // fresh clip for right now (see the gate's 404 convention).
                "/webcam/clip/cam-down" -> MockResponse().setResponseCode(404)
                else -> MockResponse().setResponseCode(404)
            }
        }

        val assets = sync().sync()

        assertEquals(listOf("webcam-cam-ok"), assets.map { it.id })
    }

    // Regression test for the ~30s black-screen bug: a re-sync that fails
    // partway through downloading a clip must not touch the previously
    // downloaded file that SlideshowRenderer may currently be
    // playing/preloading from. Guards downloadClip()'s temp-file+rename
    // approach - a straight overwrite-in-place would have truncated
    // `destination` before the failure was even known.
    @Test
    fun aFailedRedownloadLeavesThePreviouslyCachedClipFileIntact() = runBlocking {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/webcam/clips" -> MockResponse().setBody("""{"clips":["cam-a"]}""")
                "/webcam/clip/cam-a" -> MockResponse().setBody("clip-a-original-bytes")
                else -> MockResponse().setResponseCode(404)
            }
        }
        val syncer = sync()
        syncer.sync()
        val path = db.cachedFilePath("webcam-cam-a", "VIDEO")
        assertTrue(path != null)
        assertEquals("clip-a-original-bytes", java.io.File(path!!).readText())

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/webcam/clips" -> MockResponse().setBody("""{"clips":["cam-a"]}""")
                "/webcam/clip/cam-a" -> MockResponse().setResponseCode(500)
                else -> MockResponse().setResponseCode(404)
            }
        }
        syncer.sync()

        // Still the original bytes, in the same place - never truncated
        // or left partially written by the failed re-download attempt.
        assertEquals("clip-a-original-bytes", java.io.File(path).readText())
    }

    // WebcamSyncState backs the admin panel's "last synced to frame"
    // column - confirms downloadClip() actually records it, not just
    // recordCachedFile().
    @Test
    fun aSuccessfulDownloadRecordsItInWebcamSyncState() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/webcam/clips" -> MockResponse().setBody("""{"clips":["cam-a"]}""")
                "/webcam/clip/cam-a" -> MockResponse().setBody("clip-a-bytes")
                else -> MockResponse().setResponseCode(404)
            }
        }

        val before = System.currentTimeMillis()
        sync().sync()

        val syncedAt = WebcamSyncState.load(context)["cam-a"]
        assertTrue(syncedAt != null && syncedAt >= before)
    }

    // isFeatureEnabled() backs the on-screen button's visibility (the
    // master on/off switch) - fails open to true, same reasoning as
    // isCycleInProgress()'s own fail-open test below.
    @Test
    fun isFeatureEnabledReflectsTheEnabledEndpoint() = runBlocking {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                MockResponse().setBody("""{"enabled":false}""")
        }

        assertEquals(false, sync().isFeatureEnabled())
    }

    @Test
    fun isFeatureEnabledFailsOpenToTrueWhenUnreachable() = runBlocking {
        server.shutdown()

        assertEquals(true, sync().isFeatureEnabled())
    }

    private fun gateWithCameras(manifest: String) = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse = when {
            request.path == "/webcam/clips" -> MockResponse().setBody(manifest)
            request.path!!.startsWith("/webcam/clip/") -> MockResponse().setBody("clip-bytes")
            else -> MockResponse().setResponseCode(404)
        }
    }

    private fun syncTwoCameras(): WebcamClipSync = sync().also {
        server.dispatcher = gateWithCameras("""{"clips":["cam-a","cam-b"]}""")
        runBlocking { it.sync() }
    }

    private fun clipFile(assetId: String): java.io.File? =
        db.cachedFilePath(assetId, "VIDEO")?.let { java.io.File(it) }

    @Test
    fun aSyncRemovesEverythingOfACameraTheGateDropped() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val syncer = syncTwoCameras()
        val dropped = clipFile("webcam-cam-b")!!
        val halfDownloaded = listOf(".tmp", ".7.tmp").map { suffix ->
            java.io.File(dropped.path + suffix).apply { writeText("half") }
        }

        server.dispatcher = gateWithCameras("""{"clips":["cam-a"]}""")
        syncer.sync()

        assertEquals(false, dropped.exists())
        assertEquals(emptyList<Any>(), halfDownloaded.filter { it.exists() })
        assertEquals(null, clipFile("webcam-cam-b"))
        assertEquals(false, "cam-b" in WebcamSyncState.load(context))
        assertTrue(clipFile("webcam-cam-a")!!.exists())
    }

    @Test
    fun cachedAssetsReturnsOnlyCamerasOfTheCurrentManifest() = runBlocking {
        val syncer = syncTwoCameras()
        val dropped = clipFile("webcam-cam-b")!!

        server.dispatcher = gateWithCameras("""{"clips":["cam-a","cam-never-downloaded"]}""")

        assertEquals(listOf("webcam-cam-a"), syncer.cachedAssets().map { it.id })
        assertEquals(false, dropped.exists())
    }

    @Test
    fun anEmptyManifestRemovesEveryClip() = runBlocking {
        val syncer = syncTwoCameras()

        server.dispatcher = gateWithCameras("""{"clips":[]}""")

        assertEquals(emptyList<Any>(), syncer.cachedAssets())
        assertEquals(null, clipFile("webcam-cam-a"))
    }

    @Test
    fun aReplyWithoutAClipListRemovesNothing() = runBlocking {
        val syncer = syncTwoCameras()

        server.dispatcher = gateWithCameras("""{"error":"starting"}""")
        syncer.sync()

        assertEquals(setOf("webcam-cam-a", "webcam-cam-b"), syncer.cachedAssets().map { it.id }.toSet())
    }

    @Test
    fun anUnreachableGateKeepsTheClipsOnDisk() = runBlocking {
        val syncer = syncTwoCameras()

        server.shutdown()
        syncer.sync()

        assertEquals(setOf("webcam-cam-a", "webcam-cam-b"), syncer.cachedAssets().map { it.id }.toSet())
    }

    // Starts a sync, holds the gate's reply to `heldPath`, lets a second
    // sync see that cam-b is gone, then releases the first one.
    private fun overlapTwoSyncs(heldPath: String): List<String> = runBlocking {
        val held = CountDownLatch(1)
        val release = CountDownLatch(1)
        val holdNext = AtomicBoolean(true)
        // cam-b first: a held cam-a means cam-b is already on disk.
        var manifest = """{"clips":["cam-b","cam-a"]}"""
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                // Read before the wait: the held reply keeps the old list.
                val reply = if (request.path == "/webcam/clips") manifest else "clip-bytes"
                if (request.path == heldPath && holdNext.getAndSet(false)) {
                    held.countDown()
                    release.await(10, TimeUnit.SECONDS)
                }
                return MockResponse().setBody(reply)
            }
        }
        val older = async(Dispatchers.IO) { sync().sync() }
        assertTrue(held.await(10, TimeUnit.SECONDS))

        manifest = """{"clips":["cam-a"]}"""
        sync().sync()
        release.countDown()

        older.await().map { it.id }
    }

    private fun assertNoTraceOfCamB() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        assertEquals(null, clipFile("webcam-cam-b"))
        assertEquals(emptyList<String>(), assetCacheDir(context).list().orEmpty().filter { "cam-b" in it })
        assertEquals(false, "cam-b" in WebcamSyncState.load(context))
    }

    @Test
    fun aDownloadThatEndsAfterANewerSyncDoesNotRestoreADroppedCamera() {
        val older = overlapTwoSyncs("/webcam/clip/cam-b")

        assertEquals(listOf("webcam-cam-a"), older)
        assertNoTraceOfCamB()
    }

    @Test
    fun aDroppedCameraDownloadedBeforeTheNewerSyncIsNotReturned() {
        val older = overlapTwoSyncs("/webcam/clip/cam-a")

        assertEquals(listOf("webcam-cam-a"), older)
        assertNoTraceOfCamB()
    }

    @Test
    fun aLateReplyToAnOlderManifestRequestDoesNotRestoreADroppedCamera() {
        val older = overlapTwoSyncs("/webcam/clips")

        assertEquals(listOf("webcam-cam-a"), older)
        assertNoTraceOfCamB()
    }

    // The first download is slow: the second one starts and ends while the
    // first is half written.
    @Test
    fun twoOverlappingDownloadsOfOneCameraDoNotDamageTheClip() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val slowBody = "a".repeat(128 * 1024)
        val first = AtomicBoolean(true)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/webcam/clips" -> MockResponse().setBody("""{"clips":["cam-a"]}""")
                first.getAndSet(false) ->
                    MockResponse().setBody(slowBody).throttleBody(64L * 1024, 2, TimeUnit.SECONDS)
                else -> MockResponse().setBody("short")
            }
        }
        val older = async(Dispatchers.IO) { sync().sync() }
        withTimeout(10_000) {
            while (assetCacheDir(context).listFiles().orEmpty().none { it.name.endsWith(".tmp") && it.length() > 0 }) {
                delay(10)
            }
        }

        val newer = sync().sync()

        assertEquals(listOf("webcam-cam-a"), newer.map { it.id })
        assertEquals(listOf("webcam-cam-a"), older.await().map { it.id })
        // The one that ends last wins, whole.
        assertEquals(slowBody, clipFile("webcam-cam-a")!!.readText())
    }

    @Test
    fun aSyncRemovesTheTempFilesThatAKilledProcessLeft() = runBlocking {
        val syncer = syncTwoCameras()
        val clip = clipFile("webcam-cam-a")!!
        val leftovers = listOf(".tmp", ".9000.tmp").map { suffix ->
            java.io.File(clip.path + suffix).apply { writeText("half") }
        }

        syncer.sync()

        assertEquals(emptyList<Any>(), leftovers.filter { it.exists() })
        assertTrue(clip.exists())
    }

    @Test
    fun aBrokenDownloadLeavesNoTempFile() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/webcam/clips" -> MockResponse().setBody("""{"clips":["cam-a"]}""")
                else -> MockResponse().setBody("a".repeat(128 * 1024))
                    .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)
            }
        }

        assertEquals(emptyList<Any>(), sync().sync())
        assertEquals(emptyList<String>(), assetCacheDir(context).list().orEmpty().filter { it.endsWith(".tmp") })
    }

    // forceRefreshOnPi()/isCycleInProgress() back the on-screen webcam-only
    // button's "force capture, wait for it" flow (MainActivity.
    // forceWebcamRefreshThenShow()) - both talk to pi-video-gate directly,
    // same host as the manifest/clip fetches above.
    @Test
    fun forceRefreshOnPiPostsToTheRefreshEndpoint() = runBlocking {
        var sawPost = false
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/webcam/refresh" && request.method == "POST") sawPost = true
                return MockResponse().setBody("""{"status":"started"}""")
            }
        }

        sync().forceRefreshOnPi()

        assertTrue(sawPost)
    }

    @Test
    fun isCycleInProgressReflectsTheStatusEndpoint() = runBlocking {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                MockResponse().setBody("""{"cycleInProgress":true,"cameras":[]}""")
        }

        assertTrue(sync().isCycleInProgress())
    }

    @Test
    fun isCycleInProgressFailsOpenToFalseWhenUnreachable() = runBlocking {
        server.shutdown()

        assertEquals(false, sync().isCycleInProgress())
    }
}
