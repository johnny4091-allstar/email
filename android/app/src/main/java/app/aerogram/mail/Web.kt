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
import java.net.InetAddress
import java.net.UnknownHostException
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
            // For addresses out of a message. A name is checked while it is looked up for the connection; an address is not looked up, so it is checked here.
            val public = o.optBoolean("publicOnly")
            if (public && (':' in url.host || url.host.all { it.isDigit() || it == '.' }) && isPrivate(InetAddress.getByName(url.host))) throw NotPublic()
            // Never from https to http, whatever the server says.
            val c = client.newBuilder().callTimeout(time, TimeUnit.MILLISECONDS).followRedirects(redirect == "follow" && !public).followSslRedirects(false)
                .apply { if (public) dns(PublicDns(url.host, client.dns)) }.build()
            c.newCall(request).execute().use { r ->
                if (redirect == "error" && r.isRedirect) throw Trouble("refused", "${url.host} answered with another address.")
                return Answer(r.code, r.headers.names().associate { it.lowercase() to r.headers.values(it).joinToString(", ") }, take(r.body.byteStream(), r.body.contentLength(), o.optLong("limit").takeIf { it in 1..MOST } ?: MOST))
            }
        } catch (e: IllegalArgumentException) {
            throw Trouble("invalid", "This request cannot be sent.", e)
        } catch (e: java.io.IOException) {
            if (generateSequence<Throwable>(e) { it.cause }.take(12).any { it is NotPublic }) throw Trouble("refused", "The app does not open addresses in your own network for a message.", e)
            throw webTrouble(e, url.host, online())
        }
    }

    /** `length` is what the server says, if it says anything. What really comes is counted. */
    private fun take(from: InputStream, length: Long, limit: Long): Body {
        val tooBig = { Trouble("toobig", "This is too big for the phone.") }
        if (length > limit) throw tooBig()
        val first = from.readNBytesCompat(minOf(LIMIT, limit).toInt())
        val next = from.read()
        if (next < 0) return Body(first.size.toLong(), first, null)
        if (first.size >= limit) throw tooBig()
        spool.mkdirs()
        val file = File(spool, UUID.randomUUID().toString())
        try {
            var size = first.size + 1L
            file.outputStream().use { to ->
                to.write(first); to.write(next)
                val buffer = ByteArray(PIECE)
                while (true) { val got = from.read(buffer); if (got < 0) break; size += got; if (size > limit) throw tooBig(); to.write(buffer, 0, got) }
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

private class NotPublic : UnknownHostException()

/** Refuses private addresses at the moment of connecting: a name can lead somewhere else than it did when it was checked before. Equal for equal hosts, so that open lines are used again. The name of a proxy is not looked at. */
private data class PublicDns(val host: String, val base: okhttp3.Dns) : okhttp3.Dns {
    override fun lookup(hostname: String) = base.lookup(hostname).also { if (hostname == host && it.any(::isPrivate)) throw NotPublic() }
}

/** An address of the person's own network, of this device, or of nobody. The same list as in engine/src/mime/net.js. */
fun isPrivate(address: InetAddress): Boolean {
    val b = address.address.map { it.toInt() and 255 }
    fun four(i: Int): Boolean {
        val (x, y, z) = b.subList(i, i + 3)
        return x == 0 || x == 10 || x == 127 || x >= 224 || (x == 100 && y in 64..127) || (x == 169 && y == 254) || (x == 172 && y in 16..31) || (x == 192 && y == 168) || (x == 192 && y == 0 && (z == 0 || z == 2)) ||
            (x == 198 && y in 18..19) || (x == 198 && y == 51 && z == 100) || (x == 203 && y == 0 && z == 113)
    }
    if (b.size == 4) return four(0)
    val g = (0..7).map { b[2 * it] shl 8 or b[2 * it + 1] }
    if (g.take(5).all { it == 0 } && (g[5] == 0 || g[5] == 0xffff)) return four(12) // ::1, ::, ::ffff:10.0.0.1
    if (g[0] == 0x64 && g[1] == 0xff9b) return four(12)
    if (g[0] == 0x2002) return four(2)
    return g[0] and 0xe000 != 0x2000 || (g[0] == 0x2001 && (g[1] == 0xdb8 || g[1] < 0x200)) // only global addresses are left
}

fun InputStream.readNBytesCompat(most: Int): ByteArray { // the platform's own readNBytes needs a newer Android
    val out = java.io.ByteArrayOutputStream(); val buffer = ByteArray(PIECE)
    while (out.size() < most) { val got = read(buffer, 0, minOf(buffer.size, most - out.size())); if (got < 0) break; out.write(buffer, 0, got) }
    return out.toByteArray()
}
