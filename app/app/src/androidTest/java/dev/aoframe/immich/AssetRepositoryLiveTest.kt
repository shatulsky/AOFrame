package dev.aoframe.immich

import dev.aoframe.LiveImmich
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * AssetRepository against a real Immich server. Opt-in: see [LiveImmich].
 */
class AssetRepositoryLiveTest {
    @Test
    fun refreshAssetsReturnsRealData() {
        LiveImmich.assumeSwitchedOn()
        val (context, secrets) = LiveImmich.open()
        try {
            val assets = runBlocking { AssetRepository(ImmichClient(secrets)).refreshAssets() }

            // A renamed list field gives an empty list, and a renamed size
            // field gives zeros, both with no error.
            assertTrue("expected at least one asset from the live library", assets.isNotEmpty())
            assertTrue("no asset has a size", assets.any { it.width > 0 && it.height > 0 })
        } finally {
            context.delete()
        }
    }
}
