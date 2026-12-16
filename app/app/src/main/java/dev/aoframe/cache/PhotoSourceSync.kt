package dev.aoframe.cache

import dev.aoframe.immich.ImmichAsset
import dev.aoframe.immich.ImmichSecrets

/**
 * The choice of the photo source for one sync round, and the sync itself.
 * Plain Kotlin: every real step (the Immich sync, the local server sync,
 * the webcam clips, the log, the delay) is injected, so a unit test runs
 * every path with no Android runtime.
 *
 * Returns null when nothing can be shown yet (config missing, or the sync
 * failed on every try); a non-null list may be empty.
 */
class PhotoSourceSync(
    private val syncWebcamOnly: suspend () -> List<ImmichAsset>,
    private val syncLocal: suspend (localServerBaseUrl: String) -> List<ImmichAsset>,
    private val syncImmich: suspend (ImmichSecrets) -> List<ImmichAsset>,
    private val syncWebcam: suspend () -> List<ImmichAsset>,
    private val onSynced: () -> Unit,
    private val delayMs: suspend (Long) -> Unit,
    private val log: (message: String, error: Exception?) -> Unit,
    private val maxAttempts: Int = 3,
    private val retryDelayMs: Long = 5_000L
) {
    suspend fun sync(webcamOnly: Boolean, secrets: ImmichSecrets?): List<ImmichAsset>? {
        if (webcamOnly) return syncWebcamOnly()

        if (secrets?.photoSource == "local") {
            val baseUrl = secrets.localServerBaseUrl
            if (baseUrl.isNullOrBlank()) {
                log("photoSource is 'local' but localServerBaseUrl is not configured - slideshow will stay blank", null)
                return null
            }
            val localAssets = try {
                syncLocal(baseUrl).also { onSynced() }
            } catch (error: kotlinx.coroutines.CancellationException) {
                throw error
            } catch (error: Exception) {
                log("Local photo sync failed", error)
                return null
            }
            return localAssets + syncWebcam()
        }

        if (secrets == null || secrets.baseUrl.isBlank() || secrets.apiKey.isBlank()) {
            log("immich-secrets.json not found - slideshow will stay blank until it's provisioned", null)
            return null
        }
        val immichAssets = retryUpTo(
            maxAttempts = maxAttempts,
            retryDelayMs = retryDelayMs,
            delayMs = delayMs,
            onFailure = { attempt, error -> log("Slideshow sync failed (attempt $attempt/$maxAttempts)", error) }
        ) {
            syncImmich(secrets).also { onSynced() }
        } ?: return null
        return immichAssets + syncWebcam()
    }
}
