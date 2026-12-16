package dev.aoframe.cache

import dev.aoframe.immich.ImmichAsset
import dev.aoframe.immich.ImmichAssetType
import dev.aoframe.immich.ImmichSecrets
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class PhotoSourceSyncTest {
    private fun asset(id: String) = ImmichAsset(id = id, type = ImmichAssetType.IMAGE, videoId = null, width = 1, height = 1)

    private class Fixture {
        val calls = mutableListOf<String>()
        val logs = mutableListOf<String>()
        val waits = mutableListOf<Long>()
        var syncedCount = 0
        var immichFailures = 0
        var localFails = false
        var webcamAssets = listOf<ImmichAsset>()

        fun build(asset: (String) -> ImmichAsset) = PhotoSourceSync(
            syncWebcamOnly = { calls += "webcamOnly"; listOf(asset("only-clip")) },
            syncLocal = { url -> calls += "local:$url"; if (localFails) throw IOException("down"); listOf(asset("local-1")) },
            syncImmich = { s ->
                calls += "immich:${s.baseUrl}"
                if (immichFailures > 0) { immichFailures--; throw IOException("down") }
                listOf(asset("immich-1"))
            },
            syncWebcam = { calls += "webcam"; webcamAssets },
            onSynced = { syncedCount++ },
            delayMs = { waits += it },
            log = { message, _ -> logs += message },
            maxAttempts = 3,
            retryDelayMs = 7L
        )
    }

    private fun run(f: Fixture, webcamOnly: Boolean, secrets: ImmichSecrets?) =
        runBlocking { f.build(::asset).sync(webcamOnly, secrets) }

    private val immich = ImmichSecrets(baseUrl = "http://immich", apiKey = "k")

    @Test
    fun webcamOnlyModeSkipsEverySourceEvenWithSecrets() {
        val f = Fixture()
        val result = run(f, true, immich)
        assertEquals(listOf("only-clip"), result!!.map { it.id })
        assertEquals(listOf("webcamOnly"), f.calls)
        assertEquals(0, f.syncedCount)
    }

    @Test
    fun noSecretsFileGivesNullAndNoSyncCall() {
        val f = Fixture()
        assertNull(run(f, false, null))
        assertEquals(emptyList<String>(), f.calls)
        assertEquals(1, f.logs.size)
    }

    @Test
    fun blankBaseUrlOrApiKeyIsMissingConfig() {
        assertNull(run(Fixture(), false, ImmichSecrets(baseUrl = " ", apiKey = "k")))
        assertNull(run(Fixture(), false, ImmichSecrets(baseUrl = "http://immich", apiKey = "")))
    }

    @Test
    fun immichSuccessAppendsWebcamClipsAndMarksTheSync() {
        val f = Fixture().also { it.webcamAssets = listOf(asset("clip")) }
        val result = run(f, false, immich)
        assertEquals(listOf("immich-1", "clip"), result!!.map { it.id })
        assertEquals(listOf("immich:http://immich", "webcam"), f.calls)
        assertEquals(1, f.syncedCount)
    }

    @Test
    fun immichRetriesAfterAFailureAndLogsEachAttempt() {
        val f = Fixture().also { it.immichFailures = 2 }
        val result = run(f, false, immich)
        assertEquals(listOf("immich-1"), result!!.map { it.id })
        assertEquals(listOf(7L, 7L), f.waits)
        assertEquals(2, f.logs.size)
        assertTrue(f.logs[1].contains("attempt 2/3"))
        assertEquals(1, f.syncedCount)
    }

    @Test
    fun immichFailingEveryTimeGivesNullAndNoWebcamSync() {
        val f = Fixture().also { it.immichFailures = 99 }
        assertNull(run(f, false, immich))
        assertEquals(3, f.calls.count { it.startsWith("immich") })
        assertTrue("webcam" !in f.calls)
        assertEquals(0, f.syncedCount)
    }

    @Test
    fun localModeNeedsNoImmichSecretsAndSkipsRetries() {
        val f = Fixture().also { it.webcamAssets = listOf(asset("clip")) }
        val result = run(f, false, ImmichSecrets(photoSource = "local", localServerBaseUrl = "http://pi"))
        assertEquals(listOf("local-1", "clip"), result!!.map { it.id })
        assertEquals(listOf("local:http://pi", "webcam"), f.calls)
        assertEquals(1, f.syncedCount)
    }

    @Test
    fun localModeWithoutServerUrlGivesNull() {
        val f = Fixture()
        assertNull(run(f, false, ImmichSecrets(photoSource = "local", localServerBaseUrl = null)))
        assertNull(run(f, false, ImmichSecrets(photoSource = "local", localServerBaseUrl = "  ")))
        assertEquals(emptyList<String>(), f.calls)
    }

    @Test
    fun localSyncFailureGivesNullWithOneTryOnly() {
        val f = Fixture().also { it.localFails = true }
        assertNull(run(f, false, ImmichSecrets(photoSource = "local", localServerBaseUrl = "http://pi")))
        assertEquals(listOf("local:http://pi"), f.calls)
        assertEquals(emptyList<Long>(), f.waits)
    }

    @Test
    fun cancellationOfTheLocalSyncIsRethrownNotLoggedAsAFailure() {
        val f = Fixture()
        val sync = PhotoSourceSync(
            syncWebcamOnly = { emptyList() },
            syncLocal = { throw kotlinx.coroutines.CancellationException("stop") },
            syncImmich = { emptyList() },
            syncWebcam = { emptyList() },
            onSynced = {},
            delayMs = {},
            log = { m, _ -> f.logs += m }
        )
        try {
            runBlocking { sync.sync(false, ImmichSecrets(photoSource = "local", localServerBaseUrl = "http://pi")) }
            org.junit.Assert.fail("expected CancellationException")
        } catch (e: kotlinx.coroutines.CancellationException) {
            assertEquals(emptyList<String>(), f.logs)
        }
    }
}
