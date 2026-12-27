package dev.aoframe.cache

import dev.aoframe.LiveImmich
import dev.aoframe.immich.ImmichAssetType
import dev.aoframe.immich.ImmichClient
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * AssetCacheSync against a real Immich server and real disk I/O. Opt-in: see
 * [LiveImmich]. It works in its own folder and database.
 */
class AssetCacheSyncLiveTest {
    @Test
    fun syncDownloadsAndRecordsFiles() {
        LiveImmich.assumeSwitchedOn()
        val (context, secrets) = LiveImmich.open()
        val db = AssetCacheDatabase(context)
        try {
            val sync = AssetCacheSync(context, ImmichClient(secrets), db)

            val firstPass = runBlocking { sync.sync() }
            assertTrue("expected at least one asset from the live library", firstPass.isNotEmpty())
            // A renamed endpoint or parameter fails every download, and the
            // sync only logs that.
            for (kind in listOf(CacheKind.THUMBNAIL, CacheKind.BACKDROP)) {
                assertTrue("no $kind downloaded", firstPass.any { db.cachedFilePath(it.id, kind.name) != null })
            }
            val files = assetCacheDir(context).list().orEmpty().toSet()

            // What is cached is not downloaded again. A video can appear
            // later, when the gate has finished it.
            val secondPass = runBlocking { sync.sync() }
            val images = firstPass.filter { it.type == ImmichAssetType.IMAGE }.map { it.id }.toSet()
            assertEquals(firstPass.map { it.id }.toSet(), secondPass.map { it.id }.toSet())
            assertEquals(
                files.filter { name -> images.any { name.startsWith(it) } }.toSet(),
                assetCacheDir(context).list().orEmpty().filter { name -> images.any { name.startsWith(it) } }.toSet()
            )
        } finally {
            db.close()
            context.delete()
        }
    }
}
