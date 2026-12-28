package dev.aoframe.immich

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException

/**
 * Fast, deterministic JSON/HTTP-parsing tests for ImmichClient, using
 * MockWebServer instead of the real Immich server - no real Immich
 * server or live data dependency, runs on the emulator/device alongside
 * the live tests. Complements (doesn't replace) AssetRepositoryLiveTest/
 * AssetCacheSyncLiveTest: the exact class of bug covered by the
 * "explicit JSON null" test below was only found by a live test, which
 * is why both kinds of test matter.
 *
 * Instrumented (androidTest), not a plain JVM unit test with Robolectric
 * - Robolectric hit a cascade of environment-specific version
 * incompatibilities in this setup (unsupported API 27/targetSdk 37,
 * a known RoboCookieManager teardown bug, then an ASM/bytecode-version
 * mismatch), not worth fighting further - org.json works fine as a real
 * instrumented test since it's genuinely running on a real Android
 * runtime, no shadowing needed.
 */
class ImmichClientTest {
    private lateinit var server: MockWebServer
    private lateinit var client: ImmichClient

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val secrets = ImmichSecrets(baseUrl = server.url("/").toString().removeSuffix("/"), apiKey = "test-key")
        client = ImmichClient(secrets)
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun filtersTrashedArchivedAndHiddenAssets() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                """
                {"assets": {"items": [
                    {"id": "a", "isTrashed": false, "isArchived": false, "width": 100, "height": 200},
                    {"id": "b", "isTrashed": true, "width": 100, "height": 200},
                    {"id": "c", "isArchived": true, "width": 100, "height": 200},
                    {"id": "d", "visibility": "hidden", "width": 100, "height": 200}
                ]}}
                """.trimIndent()
            )
        )

        val results = client.fetchAssetsOfType("IMAGE")

        assertEquals(1, results.size)
        assertEquals("a", results[0].id)
        assertEquals(ImmichAssetType.IMAGE, results[0].type)
    }

    @Test
    fun explicitJsonNullLivePhotoVideoIdIsNotTreatedAsALivePhoto() = runBlocking {
        // Regression test: org_json's optString(key, default) returns the
        // literal string "null" (not the fallback default) when the key
        // is present with a JSON null value - this bug shipped once
        // already and silently misclassified plain images as Live Photos.
        server.enqueue(
            MockResponse().setBody(
                """{"assets": {"items": [
                    {"id": "a", "livePhotoVideoId": null, "width": 100, "height": 200}
                ]}}"""
            )
        )

        val results = client.fetchAssetsOfType("IMAGE")

        assertEquals(1, results.size)
        assertEquals(ImmichAssetType.IMAGE, results[0].type)
        assertNull(results[0].videoId)
    }

    @Test
    fun aRealLivePhotoVideoIdClassifiesTheAssetAsALivePhoto() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                """{"assets": {"items": [
                    {"id": "a", "livePhotoVideoId": "clip-123", "width": 100, "height": 200}
                ]}}"""
            )
        )

        val results = client.fetchAssetsOfType("IMAGE")

        assertEquals(1, results.size)
        assertEquals(ImmichAssetType.LIVE_PHOTO, results[0].type)
        assertEquals("clip-123", results[0].videoId)
    }

    @Test
    fun paginationSendsTheCursorOfEachResponseWithTheTypeFilter() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                """{"assets": {"items": [{"id": "a", "width": 1, "height": 1}], "nextCursor": "c2"}}"""
            )
        )
        server.enqueue(
            MockResponse().setBody(
                """{"assets": {"items": [{"id": "b", "width": 1, "height": 1}]}}"""
            )
        )

        val results = client.fetchAssetsOfType("IMAGE")

        assertEquals(listOf("a", "b"), results.map { it.id })
        assertEquals(2, server.requestCount)
        val first = JSONObject(server.takeRequest().body.readUtf8())
        val second = JSONObject(server.takeRequest().body.readUtf8())
        // Immich picks the cursor-paged search by `filter`, and rejects
        // the flat `type` field next to `cursor`.
        for (body in listOf(first, second)) {
            assertEquals("IMAGE", body.getJSONObject("filter").getJSONObject("type").getString("eq"))
            assertFalse(body.has("type"))
            assertFalse(body.has("page"))
        }
        assertFalse(first.has("cursor"))
        assertEquals("c2", second.getString("cursor"))
    }

    @Test
    fun fetchFaceTargetDropsFacesMuchSmallerThanTheLargestOneAndTargetsTheRemainingOne() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                """[
                    {"boundingBoxX1": 0, "boundingBoxX2": 10, "boundingBoxY1": 0, "boundingBoxY2": 10, "imageWidth": 100, "imageHeight": 100},
                    {"boundingBoxX1": 20, "boundingBoxX2": 60, "boundingBoxY1": 20, "boundingBoxY2": 60, "imageWidth": 100, "imageHeight": 100}
                ]"""
            )
        )

        val target = client.fetchFaceTarget("some-id")

        // Largest face is 40x40=1600. First face (10x10=100) is only
        // 6.25% of that - below MIN_FACE_AREA_FRACTION_OF_LARGEST (15%),
        // dropped as a background bystander relative to the other face.
        // Second face is the only one left, so its own center (40,40) is
        // the target.
        assertEquals(40.0f, target?.first)
        assertEquals(40.0f, target?.second)
    }

    @Test
    fun fetchFaceTargetUnionsTheBoundingBoxesOfEveryQualifyingFace() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                """[
                    {"boundingBoxX1": 10, "boundingBoxX2": 30, "boundingBoxY1": 10, "boundingBoxY2": 30, "imageWidth": 100, "imageHeight": 100},
                    {"boundingBoxX1": 60, "boundingBoxX2": 90, "boundingBoxY1": 60, "boundingBoxY2": 90, "imageWidth": 100, "imageHeight": 100}
                ]"""
            )
        )

        val target = client.fetchFaceTarget("some-id")

        // Largest face is 30x30=900. Both faces qualify (20x20=400 is
        // 44% of 900, well over the 15% cutoff) - the target is the
        // center of the box enclosing both ((10,10) to (90,90)), not
        // either face's own center.
        assertEquals(50.0f, target?.first)
        assertEquals(50.0f, target?.second)
    }

    @Test
    fun fetchFaceTargetAlwaysKeepsTheLoneFaceRegardlessOfItsAbsoluteSize() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                """[
                    {"boundingBoxX1": 0, "boundingBoxX2": 2, "boundingBoxY1": 0, "boundingBoxY2": 2, "imageWidth": 1000, "imageHeight": 1000}
                ]"""
            )
        )

        val target = client.fetchFaceTarget("some-id")

        // Only face is 2x2 out of a 1000x1000 image (0.0004% of the
        // frame) - a size a flat whole-image cutoff would have dropped,
        // but there's nothing else in the photo to judge it against, so
        // it's trivially "the largest face" and stays the target: center
        // (1,1) normalizes to 0.1%/0.1%.
        assertEquals(0.1f, target?.first)
        assertEquals(0.1f, target?.second)
    }

    @Test
    fun fetchFaceTargetReturnsNullWhenTheOnlyFaceHasZeroArea() = runBlocking {
        server.enqueue(
            MockResponse().setBody(
                """[
                    {"boundingBoxX1": 50, "boundingBoxX2": 50, "boundingBoxY1": 50, "boundingBoxY2": 50, "imageWidth": 100, "imageHeight": 100}
                ]"""
            )
        )

        val target = client.fetchFaceTarget("some-id")

        // A zero-width/height bounding box (malformed data) has nothing
        // to size anything else relative to.
        assertNull(target)
    }

    @Test
    fun fetchFaceTargetReturnsNullWhenNoFacesAreFound() = runBlocking {
        server.enqueue(MockResponse().setBody("[]"))

        val target = client.fetchFaceTarget("some-id")

        assertNull(target)
    }

    @Test
    fun aResponseWithoutAnAssetsObjectOrItemsGivesAnEmptyList() = runBlocking {
        server.enqueue(MockResponse().setBody("{}"))
        assertEquals(emptyList<ImmichAsset>(), client.fetchAssetsOfType("IMAGE"))

        server.enqueue(MockResponse().setBody("""{"assets": {}}"""))
        assertEquals(emptyList<ImmichAsset>(), client.fetchAssetsOfType("VIDEO"))
    }

    @Test
    fun anAssetWithNoSizeFieldsGetsZeroAndAVideoKeepsItsType() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"assets": {"items": [{"id": "v"}]}}"""))

        val results = client.fetchAssetsOfType("VIDEO")

        assertEquals(ImmichAssetType.VIDEO, results[0].type)
        assertEquals(0, results[0].width)
        assertEquals(0, results[0].height)
        assertNull(results[0].videoId)
    }

    @Test
    fun anEmptyLivePhotoVideoIdIsNotALivePhoto() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"assets": {"items": [{"id": "a", "livePhotoVideoId": ""}]}}"""))
        assertEquals(ImmichAssetType.IMAGE, client.fetchAssetsOfType("IMAGE")[0].type)
    }

    @Test
    fun paginationStopsWhenNextCursorIsJsonNullOrThePageIsEmpty() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"assets": {"items": [{"id": "a"}], "nextCursor": null}}"""))
        assertEquals(1, client.fetchAssetsOfType("IMAGE").size)
        assertEquals(1, server.requestCount)

        server.enqueue(MockResponse().setBody("""{"assets": {"items": [], "nextCursor": "c2"}}"""))
        assertEquals(0, client.fetchAssetsOfType("IMAGE").size)
        assertEquals(2, server.requestCount)
    }

    @Test
    fun anHttpErrorFromTheSearchThrowsWithTheStatus() {
        server.enqueue(MockResponse().setResponseCode(500).setBody("boom"))
        try {
            runBlocking { client.fetchAssetsOfType("IMAGE") }
            fail("expected IOException")
        } catch (error: IOException) {
            assertTrue(error.message!!.contains("500"))
        }
    }

    @Test
    fun fetchFaceTargetReturnsNullWhenTheRequestFails() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(404))
        assertNull(client.fetchFaceTarget("some-id"))
    }

    @Test
    fun downloadToFileUsesAnAbsoluteUrlAsIsAndSendsTheApiKey() = runBlocking {
        val other = MockWebServer().also { it.start() }
        try {
            other.enqueue(MockResponse().setBody("clip-bytes"))
            val target = File.createTempFile("dl-", ".mp4").also { it.delete() }

            client.downloadToFile(other.url("/video/x.mp4").toString(), target)

            assertEquals("clip-bytes", target.readText())
            assertEquals(0, server.requestCount)
            assertEquals("test-key", other.takeRequest().getHeader("x-api-key"))
            target.delete()
            Unit
        } finally {
            other.shutdown()
        }
    }

    @Test
    fun downloadToFilePrefixesARelativePathWithTheBaseUrlAndLeavesNoPartFile() = runBlocking {
        server.enqueue(MockResponse().setBody("photo"))
        val dir = File(System.getProperty("java.io.tmpdir"), "immich-dl-${System.nanoTime()}")
        val target = File(dir, "a.jpg")

        client.downloadToFile("/api/assets/1/thumbnail", target)

        assertEquals("/api/assets/1/thumbnail", server.takeRequest().path)
        assertEquals("photo", target.readText())
        assertEquals(listOf("a.jpg"), dir.list()!!.toList())
        dir.deleteRecursively()
        Unit
    }

    @Test
    fun downloadToFileThrowsOnAnHttpErrorAndWritesNothing() {
        server.enqueue(MockResponse().setResponseCode(404))
        val target = File.createTempFile("dl-", ".jpg").also { it.delete() }
        try {
            runBlocking { client.downloadToFile("/api/assets/x/thumbnail", target) }
            fail("expected IOException")
        } catch (error: IOException) {
            assertTrue(error.message!!.contains("404"))
        }
        assertTrue(!target.exists())
    }

    @Test
    fun contentLengthReadsTheHeadAnswerOfARelativeOrAbsolutePath() = runBlocking {
        server.enqueue(MockResponse().setHeader("Content-Length", "1234"))
        assertEquals(1234L, client.contentLength("/api/assets/1/original"))
        val request = server.takeRequest()
        assertEquals("HEAD", request.method)
        assertEquals("test-key", request.getHeader("x-api-key"))

        val other = MockWebServer().also { it.start() }
        try {
            other.enqueue(MockResponse().setHeader("Content-Length", "55"))
            assertEquals(55L, client.contentLength(other.url("/v.mp4").toString()))
            assertEquals(1, server.requestCount)
        } finally {
            other.shutdown()
        }
    }

    @Test
    fun contentLengthIsNullOnAnErrorStatusOrAnUnreachableServer() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(404))
        assertNull(client.contentLength("/api/assets/1/original"))

        val dead = MockWebServer().also { it.start() }
        val url = dead.url("/v.mp4").toString()
        dead.shutdown()
        assertNull(client.contentLength(url))
    }
}
