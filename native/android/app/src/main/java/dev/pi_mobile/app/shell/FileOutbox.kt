package dev.pi_mobile.app.shell

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Base64
import java.util.UUID

/** Where a finished file goes: the activity on screen ([ActivityFiles]). */
interface FileTarget {
    /** Opens the system's share sheet for [file]. */
    fun share(file: File, mime: String)

    /** Lets the user choose a place and copies [file] there; false when they closed the picker. */
    suspend fun save(file: File, mime: String): Boolean
}

/**
 * A file from the page, on its way to another app or to the phone's storage (BRIDGE.md `file.*`): the page sends
 * it piece by piece into a cache file, because a WebView can neither download a `blob:` address nor share files.
 * One file at a time; a new one replaces an unfinished one.
 *
 * @param dir the folder shared through the app's FileProvider (res/xml/file_paths.xml).
 */
class FileOutbox(private val dir: File, private val target: () -> FileTarget?) {
    private class Item(val id: String, val file: File, val mime: String, val size: Long)

    private var item: Item? = null

    fun start(name: String, mime: String, size: Long): String {
        if (size !in 0..MAX) throw BridgeError("This file is too large for the phone.")
        item?.let { drop(it) }
        sweep()
        val id = UUID.randomUUID().toString()
        val folder = File(dir, id)
        if (!folder.mkdirs()) throw BridgeError("There is no room for this file on the phone.")
        val file = File(folder, safeName(name))
        file.createNewFile()
        item = Item(id, file, mime.takeIf { MIME.matches(it) } ?: "application/octet-stream", size)
        return id
    }

    fun data(id: String, base64: String) {
        val it = current(id)
        val bytes = try {
            Base64.getDecoder().decode(base64)
        } catch (_: IllegalArgumentException) {
            throw BridgeError(BROKEN)
        }
        if (it.file.length() + bytes.size > it.size) throw BridgeError(BROKEN)
        it.file.appendBytes(bytes)
    }

    fun share(id: String) {
        val it = whole(id)
        (target() ?: throw BridgeError(HIDDEN)).share(it.file, it.mime)
        // The receiving app reads the file after this returns; sweep() deletes it later.
        item = null
    }

    suspend fun save(id: String): Boolean {
        val it = whole(id)
        try {
            return (target() ?: throw BridgeError(HIDDEN)).save(it.file, it.mime)
        } finally {
            drop(it)
        }
    }

    fun cancel(id: String) {
        item?.takeIf { it.id == id }?.let { drop(it) }
    }

    /** Deletes shared files another app has had time to read. Also called when the app starts. */
    fun sweep(now: Long = System.currentTimeMillis()) {
        dir.listFiles()?.filter { it.name != item?.id && now - it.lastModified() > KEEP_MS }?.forEach { it.deleteRecursively() }
    }

    private fun current(id: String) = item?.takeIf { it.id == id } ?: throw BridgeError(BROKEN)

    private fun whole(id: String) = current(id).also { if (it.file.length() != it.size) throw BridgeError(BROKEN) }

    private fun drop(it: Item) {
        it.file.parentFile?.deleteRecursively()
        if (item === it) item = null
    }

    companion object {
        /** The computer's own limit (src/files.ts MAX_FILE). */
        const val MAX = 100_000_000L
        const val KEEP_MS = 60 * 60_000L
        const val BROKEN = "The file didn't arrive whole. Try again."
        const val HIDDEN = "Open pi to save this file."
        private val MIME = Regex("[\\w.+-]+/[\\w.+-]+")

        /** The last part of [name] without characters a file system or another app could trip over; the extension stays. */
        fun safeName(name: String): String {
            val base = name.substringAfterLast('/').substringAfterLast('\\')
                .replace(Regex("[\\u0000-\\u001f\\u007f:*?\"<>|]"), "_").trim().trimStart('.')
            if (base.isEmpty()) return "File"
            val dot = base.lastIndexOf('.')
            val ext = if (dot > 0 && base.length - dot <= 16) base.substring(dot) else ""
            // 255 bytes is the usual limit; 60 characters take 240 bytes at most.
            return if (base.toByteArray().size <= 200) base else base.removeSuffix(ext).take(45) + ext
        }
    }
}

/** [FileTarget] of the activity on screen: the share sheet, and the system's Save dialog. Create it in `onCreate`. */
class ActivityFiles(private val activity: ComponentActivity) : FileTarget {
    private var pending: CompletableDeferred<Uri?>? = null
    private val saver = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        pending?.complete(r.data?.data)
        pending = null
    }

    init {
        activity.lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) {
                // Recreated with the dialog up: this wait ends as "closed" instead of hanging the page's call.
                pending?.complete(null)
                pending = null
            }
        })
    }

    override fun share(file: File, mime: String) {
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.files", file)
        val send = Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        // The clip carries the read permission through the chooser to the app the user picks.
        send.clipData = android.content.ClipData.newRawUri(file.name, uri)
        activity.startActivity(Intent.createChooser(send, null))
    }

    override suspend fun save(file: File, mime: String): Boolean {
        if (pending != null) throw BridgeError("A file is already being saved.")
        val answer = CompletableDeferred<Uri?>()
        pending = answer
        val create = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(mime).putExtra(Intent.EXTRA_TITLE, file.name)
        try {
            saver.launch(create)
        } catch (_: ActivityNotFoundException) {
            pending = null
            throw BridgeError("This phone has no place to save files. Use Share instead.")
        }
        val uri = answer.await() ?: return false
        withContext(Dispatchers.IO) {
            activity.contentResolver.openOutputStream(uri, "wt")?.use { out -> file.inputStream().use { it.copyTo(out) } }
                ?: throw BridgeError("The file couldn't be saved there.")
        }
        return true
    }
}
