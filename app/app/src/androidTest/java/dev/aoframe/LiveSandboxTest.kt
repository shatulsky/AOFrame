package dev.aoframe

import androidx.test.platform.app.InstrumentationRegistry
import dev.aoframe.cache.AssetCacheDatabase
import dev.aoframe.cache.assetCacheDir
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class LiveSandboxTest {
    @Test
    fun aLiveTestLeavesTheAssetCacheAlone() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val cached = File(assetCacheDir(context).apply { mkdirs() }, "sandbox-marker").apply { writeText("cached") }
        val real = AssetCacheDatabase(context)
        real.recordCachedFile("sandbox-marker", "THUMBNAIL", cached.path, 6)
        try {
            val sandbox = LiveSandbox(context)
            val isolated = AssetCacheDatabase(sandbox)
            assertNull(isolated.cachedFilePath("sandbox-marker", "THUMBNAIL"))
            isolated.recordCachedFile("live", "THUMBNAIL", File(assetCacheDir(sandbox), "live").path, 1)
            isolated.close()
            sandbox.delete()

            assertTrue("the cached file is gone", cached.exists())
            assertEquals(cached.path, real.cachedFilePath("sandbox-marker", "THUMBNAIL"))
            assertNull(real.cachedFilePath("live", "THUMBNAIL"))
        } finally {
            real.deleteCachedFiles("sandbox-marker")
            real.close()
            cached.delete()
        }
    }
}
