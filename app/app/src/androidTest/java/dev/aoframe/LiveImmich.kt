package dev.aoframe

import android.content.Context
import android.content.ContextWrapper
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.os.ParcelFileDescriptor
import androidx.test.platform.app.InstrumentationRegistry
import dev.aoframe.immich.ImmichSecrets
import dev.aoframe.immich.ImmichSecretsStore
import org.junit.Assume.assumeTrue
import java.io.File

/**
 * The switch and the storage of the live tests, which talk to a real Immich
 * (see docs/testing.md, "Live checks").
 */
object LiveImmich {
    private const val SWITCH = "liveImmich"
    private const val SECRETS = "immich-secrets.json"

    // Gradle removes the app after each run, so a file in the app's own
    // folder cannot be prepared beforehand. The shell can read this one.
    private const val PUSHED_SECRETS = "/data/local/tmp/$SECRETS"

    /** Skips the test unless the run has `liveImmich=true`. */
    fun assumeSwitchedOn() {
        assumeTrue(
            "live test: run with -Pandroid.testInstrumentationRunnerArguments.$SWITCH=true",
            InstrumentationRegistry.getArguments().getString(SWITCH) == "true"
        )
    }

    /** A sandbox that holds the real Immich settings, and the settings. */
    fun open(): Pair<LiveSandbox, ImmichSecrets> {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val own = File(instrumentation.targetContext.filesDir, SECRETS)
        val text = if (own.exists()) {
            own.readText()
        } else {
            val output = instrumentation.uiAutomation.executeShellCommand("cat $PUSHED_SECRETS")
            ParcelFileDescriptor.AutoCloseInputStream(output).use { it.readBytes().decodeToString() }
        }
        val sandbox = LiveSandbox(instrumentation.targetContext)
        File(sandbox.filesDir, SECRETS).writeText(text)
        val secrets = ImmichSecretsStore.load(sandbox)
        if (secrets == null || secrets.baseUrl.isBlank()) {
            sandbox.delete()
            throw AssertionError("no usable $SECRETS: push it to $PUSHED_SECRETS first")
        }
        return sandbox to secrets
    }
}

/**
 * The app's context with its own files folder and database names, so that a
 * live test starts empty and never touches the asset cache of the device.
 */
class LiveSandbox(base: Context) : ContextWrapper(base) {
    private val root = File(base.cacheDir, "live-test")
    private val databases = mutableSetOf<String>()

    init {
        root.deleteRecursively()
        root.mkdirs()
    }

    // The first use of a name removes what an interrupted run left.
    private fun ownName(name: String) = "live-test-$name".also { if (databases.add(it)) super.deleteDatabase(it) }

    override fun getFilesDir(): File = root

    override fun getDatabasePath(name: String): File = super.getDatabasePath(ownName(name))

    override fun openOrCreateDatabase(name: String, mode: Int, factory: SQLiteDatabase.CursorFactory?): SQLiteDatabase =
        super.openOrCreateDatabase(ownName(name), mode, factory)

    override fun openOrCreateDatabase(
        name: String,
        mode: Int,
        factory: SQLiteDatabase.CursorFactory?,
        errorHandler: DatabaseErrorHandler?
    ): SQLiteDatabase = super.openOrCreateDatabase(ownName(name), mode, factory, errorHandler)

    override fun deleteDatabase(name: String): Boolean = super.deleteDatabase(ownName(name))

    /** Removes everything that the sandbox holds, the settings with the API key included. */
    fun delete() {
        databases.toList().forEach { super.deleteDatabase(it) }
        root.deleteRecursively()
    }
}
