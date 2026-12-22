package app.aerogram.mail

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.util.UUID

/** Attachments and pictures, in the app's private folder and outside every backup. The engine names them by id. */
class Store(private val folder: File) {
    init { folder.mkdirs(); folder.listFiles { f -> f.name.endsWith(PART) }?.forEach { it.delete() } }

    fun file(id: String): File { if (!ID.matches(id)) throw Trouble("invalid", "This file name is not allowed."); return File(folder, id) }
    fun existing(id: String): File = file(id).also { if (!it.exists()) throw Trouble("notfound", "This file is no longer on the phone.") }
    fun read(id: String): ByteArray = existing(id).readBytes()
    fun remove(id: String) { file(id).delete() }
    fun write(id: String, bytes: ByteArray) = writer(id).run { try { add(bytes, bytes.size); finish() } catch (e: Throwable) { drop(); throw e } }

    /** A file appears under its id only when it is whole. */
    inner class Writer(id: String) {
        private val target = file(id); private val part = File(folder, "${UUID.randomUUID()}$PART"); private val to = FileOutputStream(part)
        fun add(bytes: ByteArray, length: Int, from: Int = 0) = full { to.write(bytes, from, length) }
        fun finish() = full { to.fd.sync(); to.close(); if (!part.renameTo(target)) throw IOException("rename") }
        fun drop() { quietly { to.close() }; part.delete() }
    }
    fun writer(id: String) = Writer(id)

    /** Copies something another app offers. Only `content:` addresses, and none of our own unless the camera has just filled it: another app must not get at private files through us. */
    fun take(resolver: ContentResolver, uri: Uri, ours: Boolean = false, most: Long = 150L * 1024 * 1024): Map<String, Any> {
        if (uri.scheme != ContentResolver.SCHEME_CONTENT || !ours && uri.authority.orEmpty().substringAfterLast('@').startsWith(PhoneJobs.FILES)) throw Trouble("refused", "This file cannot be added.")
        var name = ""
        quietly { resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) name = it.getString(0).orEmpty() } }
        val type = runCatching { resolver.getType(uri) }.getOrNull().orEmpty()
        val id = "f-${UUID.randomUUID()}"; val w = writer(id); var size = 0L
        try {
            (resolver.openInputStream(uri) ?: throw FileNotFoundException()).use { from ->
                val buffer = ByteArray(PIECE)
                while (true) { val got = from.read(buffer); if (got < 0) break; size += got; if (size > most) throw Trouble("toobig", "This file is too big to send by mail."); w.add(buffer, got) }
            }
            w.finish()
        } catch (e: Exception) { w.drop(); throw if (e is Trouble) e else Trouble("notfound", "This file could not be read.", e) }
        name = safeName(name.ifBlank { uri.lastPathSegment ?: "file" })
        if ('.' !in name) MimeTypeMap.getSingleton().getExtensionFromMimeType(type)?.let { name = "$name.$it" }
        return mapOf("id" to id, "name" to name, "type" to fileType(name, type, ::known), "size" to size)
    }

    companion object {
        private const val PART = ".part"
        private val ID = Regex("^[A-Za-z0-9_-]{1,120}$")
        fun known(ending: String): String? = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ending)
        private fun <T> full(job: () -> T): T = try { job() } catch (e: IOException) { throw Trouble("quota", "The phone could not save this file. Is there free space?", e) }
        /** Copies handed to other apps live here for a day. */
        fun shown(context: Context) = File(context.cacheDir, "shown")
        fun tidy(context: Context) { shown(context).listFiles()?.filter { it.lastModified() < System.currentTimeMillis() - 86_400_000 }?.forEach { it.deleteRecursively() }; File(context.cacheDir, "spool").deleteRecursively() }
    }
}

/** File content on its way to or from the engine page, in pieces, with the same limits as sockets. */
class Transfers(private val out: Out, private val threads: java.util.concurrent.ExecutorService, private val numbers: () -> Int) {
    private class In(val writer: Store.Writer, val queue: java.util.concurrent.ExecutorService)
    private val sending = java.util.concurrent.ConcurrentHashMap<Int, Window>()
    private val taking = java.util.concurrent.ConcurrentHashMap<Int, In>()

    /** A number and the job that sends the parts. Start the job after the engine has its answer. */
    fun send(open: () -> java.io.InputStream, after: () -> Unit = {}): Pair<Int, () -> Unit> {
        val n = numbers(); val window = Window(); sending[n] = window
        return n to { threads.execute {
            try {
                open().use { from ->
                    var now = ByteArray(PIECE); var next = ByteArray(PIECE); var got = fill(from, now)
                    while (window.await()) {
                        val more = if (got == PIECE) fill(from, next) else 0
                        window.add(got); out.bytes(n, if (more > 0) 1 else 2, now, got)
                        if (more <= 0) break
                        val x = now; now = next; next = x; got = more
                    }
                }
            } catch (e: Throwable) { out.text(event("file-done", mapOf("transfer" to n, "error" to problem(e)))) } finally { sending.remove(n); after() }
        } }
    }
    private fun fill(from: java.io.InputStream, buffer: ByteArray): Int { var n = 0; while (n < buffer.size) { val got = from.read(buffer, n, buffer.size - n); if (got < 0) break; n += got }; return n }

    fun take(store: Store, id: String): Int {
        val writer = store.writer(id); val n = numbers()
        taking[n] = In(writer, java.util.concurrent.Executors.newSingleThreadExecutor())
        return n
    }
    /** One part from the page. `data` starts with the five bytes of the frame. */
    fun part(n: Int, kind: Int, data: ByteArray) {
        val t = taking[n] ?: return
        if (kind == 2) taking.remove(n)
        t.queue.execute {
            try {
                t.writer.add(data, data.size - HEAD, HEAD)
                out.text(event("sent", mapOf("socket" to n, "bytes" to data.size - HEAD)))
                if (kind == 2) { t.writer.finish(); out.text(event("file-done", mapOf("transfer" to n))) }
            } catch (e: Throwable) {
                taking.remove(n); t.writer.drop(); t.queue.shutdownNow()
                out.text(event("file-done", mapOf("transfer" to n, "error" to problem(e))))
            }
        }
        if (kind == 2) t.queue.shutdown()
    }
    fun seen(n: Int, bytes: Long) { sending[n]?.seen(bytes) }
    fun closeAll() { sending.values.forEach { it.close() }; taking.keys.toList().forEach { k -> taking.remove(k)?.let { it.queue.shutdownNow(); it.writer.drop() } } }
    private fun problem(e: Throwable): Map<String, String> = (e as? Trouble ?: Trouble("server", "This file could not be copied.", e)).let { mapOf("code" to it.code, "message" to it.message.orEmpty()) }
}
const val HEAD = 5
/** 4 bytes number, little endian, 1 byte kind, then the content. */
fun frame(n: Int, kind: Int, data: ByteArray, length: Int = data.size): ByteArray = ByteArray(HEAD + length).also {
    it[0] = n.toByte(); it[1] = (n shr 8).toByte(); it[2] = (n shr 16).toByte(); it[3] = (n shr 24).toByte(); it[4] = kind.toByte()
    data.copyInto(it, HEAD, 0, length)
}
fun frameNumber(f: ByteArray) = (f[0].toInt() and 255) or (f[1].toInt() and 255 shl 8) or (f[2].toInt() and 255 shl 16) or (f[3].toInt() and 255 shl 24)
