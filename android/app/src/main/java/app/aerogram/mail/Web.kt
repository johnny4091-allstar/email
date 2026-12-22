package app.aerogram.mail

import okhttp3.Headers
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.TimeUnit

/** Web requests of the engine: https only, no cookies, nothing kept on the phone. OkHttp, because Android's own client refuses PROPFIND and REPORT. */
class Web(private val client: OkHttpClient, private val spool: File, private val agent: String, private val online: () -> Boolean = { true }) {
    /** `body` above 1 MB is a file that `body.finish()` removes. */
    class Answer(val status: Int, val headers: Map<String, String>, val body: Body)
    class Body(val length: Long, private val small: ByteArray?, private val file: File?) {
        val bytes get() = small
        fun open(): InputStream = file?.inputStream() ?: ByteArrayInputStream(small)
        fun finish() { file?.delete() }
    }

    fun request(o: JSONObject): Answer {
        val url = o.optString("url").toHttpUrlOrNull()
        if (url == null || !url.isHttps) throw Trouble("refused", "This address does not use a secure connection.")
        val method = o.optString("method", "GET").uppercase()
        val headers = Headers.Builder()
        try {
            o.optJSONObject("headers")?.let { h -> for (k in h.keys()) if (k.lowercase() !in OURS) headers.add(k, h.optString(k)) }
            if (headers["user-agent"] == null) headers.add("User-Agent", agent)
            val given = bytesOf(o.opt("body"))
            val body = if (method == "GET" || method == "HEAD") null else if (given != null || method in WITH_BODY) (given ?: ByteArray(0)).toRequestBody() else null
            val request = Request.Builder().url(url).headers(headers.build()).method(method, body).build()
            val time = o.optLong("timeout", 30_000).coerceIn(1_000, 600_000)
            val redirect = o.optString("redirect", "follow")
            // Never from https to http, whatever the server says.
            val c = client.newBuilder().callTimeout(time, TimeUnit.MILLISECONDS).followRedirects(redirect == "follow").followSslRedirects(false).build()
            c.newCall(request).execute().use { r ->
                if (redirect == "error" && r.isRedirect) throw Trouble("refused", "${url.host} answered with another address.")
                return Answer(r.code, r.headers.names().associate { it.lowercase() to r.headers.values(it).joinToString(", ") }, take(r.body.byteStream()))
            }
        } catch (e: IllegalArgumentException) {
            throw Trouble("invalid", "This request cannot be sent.", e)
        } catch (e: java.io.IOException) { throw webTrouble(e, url.host, online()) }
    }

    private fun take(from: InputStream): Body {
        val first = from.readNBytesCompat(LIMIT.toInt())
        val next = from.read()
        if (next < 0) return Body(first.size.toLong(), first, null)
        spool.mkdirs()
        val file = File(spool, UUID.randomUUID().toString())
        try {
            var size = first.size + 1L
            file.outputStream().use { to ->
                to.write(first); to.write(next)
                val buffer = ByteArray(PIECE)
                while (true) { val got = from.read(buffer); if (got < 0) break; size += got; if (size > MOST) throw Trouble("toobig", "This is too big for the phone."); to.write(buffer, 0, got) }
            }
            return Body(size, null, file)
        } catch (e: Throwable) { file.delete(); throw e }
    }
    private companion object {
        val OURS = setOf("host", "content-length", "transfer-encoding", "connection", "cookie", "accept-encoding")
        val WITH_BODY = setOf("POST", "PUT", "PATCH", "PROPPATCH", "REPORT")
        const val MOST = 200L * 1024 * 1024
    }
}

fun InputStream.readNBytesCompat(most: Int): ByteArray { // the platform's own readNBytes needs a newer Android
    val out = java.io.ByteArrayOutputStream(); val buffer = ByteArray(PIECE)
    while (out.size() < most) { val got = read(buffer, 0, minOf(buffer.size, most - out.size())); if (got < 0) break; out.write(buffer, 0, got) }
    return out.toByteArray()
}
