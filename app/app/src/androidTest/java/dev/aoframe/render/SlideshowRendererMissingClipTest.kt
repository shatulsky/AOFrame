package dev.aoframe.render

import android.view.View
import android.widget.ImageView
import androidx.media3.ui.PlayerView
import androidx.test.platform.app.InstrumentationRegistry
import dev.aoframe.cache.AssetCacheDatabase
import dev.aoframe.immich.ImmichAsset
import dev.aoframe.immich.ImmichAssetType
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import org.junit.Assert.assertEquals
import org.junit.Test

/** A rotation whose clip files were all removed (dropped webcams). */
class SlideshowRendererMissingClipTest {
    private fun clip(id: String) = ImmichAsset(id = id, type = ImmichAssetType.VIDEO, videoId = null, width = 1, height = 1)

    @Test
    fun aRotationWithNoClipFileCoversTheScreenInsteadOfOverflowingTheStack() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val db = AssetCacheDatabase(context)
        val scope = CoroutineScope(Dispatchers.Main)
        var coverShown = false
        try {
            instrumentation.runOnMainSync {
                val photoView = ImageView(context).apply { visibility = View.INVISIBLE }
                val renderer = SlideshowRenderer(context, photoView, ImageView(context), PlayerView(context), db, scope)
                renderer.start(listOf(clip("webcam-gone-a"), clip("webcam-gone-b")), onFirstFrameReady = {})
                coverShown = photoView.visibility == View.VISIBLE
                renderer.updateAssets(listOf(clip("webcam-gone-c")))
                renderer.release()
            }
        } finally {
            scope.cancel()
            db.close()
        }
        assertEquals(true, coverShown)
    }
}
