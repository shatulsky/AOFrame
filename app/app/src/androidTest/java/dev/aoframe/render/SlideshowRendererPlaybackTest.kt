package dev.aoframe.render

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.widget.ImageView
import androidx.media3.ui.PlayerView
import androidx.test.platform.app.InstrumentationRegistry
import dev.aoframe.cache.AssetCacheDatabase
import dev.aoframe.cache.assetCacheDir
import dev.aoframe.immich.ImmichAsset
import dev.aoframe.immich.ImmichAssetType
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.FileOutputStream

/**
 * The two render paths that need real timing: a superseded photo render
 * must not reach the view, and a clip must follow a clip on the one
 * player (#22). The renderer is the real one; the files are real.
 */
class SlideshowRendererPlaybackTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private lateinit var db: AssetCacheDatabase
    private lateinit var scope: CoroutineScope
    private val ids = mutableListOf<String>()

    /** Records every bitmap that reaches the view. */
    private class RecordingImageView(context: Context) : ImageView(context) {
        val widths = mutableListOf<Int>()
        override fun setImageBitmap(bm: Bitmap?) {
            if (bm != null) widths += bm.width
            super.setImageBitmap(bm)
        }
    }

    @Before
    fun setUp() {
        db = AssetCacheDatabase(context)
        scope = CoroutineScope(Dispatchers.Main)
        assetCacheDir(context).mkdirs()
    }

    @After
    fun tearDown() {
        scope.cancel()
        ids.forEach { db.deleteCachedFiles(it) }
        db.close()
    }

    private fun photo(id: String, size: Int): ImmichAsset {
        val file = File(assetCacheDir(context), "$id-thumb.png")
        FileOutputStream(file).use { out ->
            Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.RED) }
                .compress(Bitmap.CompressFormat.PNG, 100, out)
        }
        db.recordCachedFile(id, "THUMBNAIL", file.absolutePath, file.length())
        ids += id
        return ImmichAsset(id = id, type = ImmichAssetType.IMAGE, videoId = null, width = size, height = size)
    }

    private fun clip(id: String): ImmichAsset {
        val file = File(assetCacheDir(context), "$id.mp4")
        instrumentation.context.assets.open("e2e-clip.mp4").use { input ->
            file.outputStream().use { input.copyTo(it) }
        }
        db.recordCachedFile(id, "VIDEO", file.absolutePath, file.length())
        ids += id
        return ImmichAsset(id = id, type = ImmichAssetType.VIDEO, videoId = null, width = 96, height = 64)
    }

    private fun onMain(block: () -> Unit) = instrumentation.runOnMainSync(block)

    private fun eventually(timeoutMs: Long = 20_000, check: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            var ok = false
            onMain { ok = check() }
            if (ok) return true
            Thread.sleep(100)
        }
        return false
    }

    @Test
    fun onlyTheCurrentPhotoIsDrawnWhenNextIsPressedDuringTheFirstRender() {
        val first = photo("stale-a", 10)
        val second = photo("stale-b", 20)
        lateinit var photoView: RecordingImageView
        lateinit var renderer: SlideshowRenderer
        onMain {
            photoView = RecordingImageView(context)
            renderer = SlideshowRenderer(context, photoView, ImageView(context), PlayerView(context), db, scope)
            renderer.setShuffleEnabled(false)
            renderer.start(listOf(first, second), onFirstFrameReady = {})
            // Before the first render's decode finishes on the main looper.
            renderer.goToNext()
        }
        try {
            assertTrue(eventually { photoView.widths.isNotEmpty() })
            Thread.sleep(500)
            onMain { }
            // Only the current photo (20 px) was drawn; the stale one (10 px) was dropped.
            // Checked by hand: with the generation guard off this test still
            // passes, because showCurrent() cancels the old render job and
            // the decode's withContext rethrows at once. The guard is
            // defense in depth behind that cancellation; this test pins the
            // visible rule, not the guard line.
            assertEquals(listOf(20), photoView.widths)
        } finally {
            onMain { renderer.release() }
        }
    }

    @Test
    fun aClipFollowsAClipOnTheSamePlayer() {
        val first = clip("seq-clip-a")
        val second = clip("seq-clip-b")
        lateinit var playerView: PlayerView
        lateinit var renderer: SlideshowRenderer
        onMain {
            playerView = PlayerView(context)
            renderer = SlideshowRenderer(context, ImageView(context), ImageView(context), playerView, db, scope)
            renderer.setShuffleEnabled(false)
            renderer.start(listOf(first, second), onFirstFrameReady = {})
        }
        fun playingFile() = playerView.player?.currentMediaItem?.localConfiguration?.uri?.lastPathSegment
        try {
            assertTrue("first clip never played", eventually { playingFile() == "seq-clip-a.mp4" })
            // The 1 s clip ends; the watchdog moves on to the next one.
            assertTrue("second clip never followed", eventually(30_000) { playingFile() == "seq-clip-b.mp4" })
        } finally {
            onMain { renderer.release() }
        }
    }
}
