package app.aerogram.mail

import android.net.DnsResolver
import android.os.CancellationSignal
import java.net.IDN
import java.net.InetAddress
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/** Addresses, MX, SRV and TXT records, in the form of Node's dns.resolve. Asked through Android's own resolver, so private DNS is respected. Nothing found and no answer are both an empty list. */
class Dns(private val ask: (name: String, type: Int) -> ByteArray? = ::phone) {
    fun resolve(name: String, type: String): List<Any> {
        val number = TYPES[type.uppercase()] ?: return emptyList()
        val ascii = try { IDN.toASCII(name.trim().trimEnd('.'), IDN.ALLOW_UNASSIGNED) } catch (_: IllegalArgumentException) { return emptyList() }
        if (ascii.isEmpty() || ascii.length > 253 || ascii.any { it.isWhitespace() }) return emptyList()
        return try { read(ask(ascii, number) ?: return emptyList(), number) } catch (_: RuntimeException) { emptyList() }
    }

    companion object {
        val TYPES = mapOf("A" to 1, "AAAA" to 28, "MX" to 15, "TXT" to 16, "SRV" to 33)

        fun read(m: ByteArray, wanted: Int): List<Any> {
            fun u8(i: Int) = m[i].toInt() and 255
            fun u16(i: Int) = u8(i) shl 8 or u8(i + 1)
            fun name(at: Int): Pair<String, Int> { // -> the name and where reading goes on
                val parts = mutableListOf<String>(); var i = at; var next = -1; var jumps = 0
                while (true) {
                    val n = u8(i)
                    if (n and 0xC0 == 0xC0) { if (next < 0) next = i + 2; if (++jumps > 20) throw IllegalArgumentException(); i = u16(i) and 0x3FFF; continue }
                    if (n == 0) { if (next < 0) next = i + 1; break }
                    parts += String(m, i + 1, n, Charsets.US_ASCII); i += n + 1
                }
                return parts.joinToString(".") to next
            }
            if (u8(3) and 15 != 0) return emptyList()
            var i = 12
            repeat(u16(4)) { i = name(i).second + 4 }
            return buildList {
                repeat(u16(6)) {
                    i = name(i).second
                    val type = u16(i); val size = u16(i + 8); val at = i + 10
                    i = at + size
                    if (type != wanted) return@repeat
                    when (type) {
                        1, 28 -> if (size == (if (type == 1) 4 else 16)) add(InetAddress.getByAddress(m.copyOfRange(at, at + size)).hostAddress!!)
                        15 -> add(mapOf("priority" to u16(at), "exchange" to name(at + 2).first))
                        33 -> add(mapOf("priority" to u16(at), "weight" to u16(at + 2), "port" to u16(at + 4), "name" to name(at + 6).first))
                        16 -> { val texts = mutableListOf<String>(); var t = at; while (t < at + size) { texts += String(m, t + 1, u8(t)); t += u8(t) + 1 }; add(texts) }
                    }
                }
            }
        }

        private fun phone(name: String, type: Int): ByteArray? {
            val answer = CompletableFuture<ByteArray?>(); val stop = CancellationSignal()
            DnsResolver.getInstance().rawQuery(null, name, DnsResolver.CLASS_IN, type, DnsResolver.FLAG_EMPTY, Runnable::run, stop, object : DnsResolver.Callback<ByteArray> {
                override fun onAnswer(bytes: ByteArray, code: Int) { answer.complete(bytes) }
                override fun onError(e: DnsResolver.DnsException) { answer.complete(null) }
            })
            return try { answer.get(8, TimeUnit.SECONDS) } catch (_: Exception) { stop.cancel(); null }
        }
    }
}
