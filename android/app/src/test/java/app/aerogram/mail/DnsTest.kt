package app.aerogram.mail

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.ByteArrayOutputStream

class DnsTest {
    private class Packet(questions: Int, answers: Int, code: Int = 0) {
        val out = ByteArrayOutputStream(); init { u16(1); u16(0x8180 or code); u16(questions); u16(answers); u16(0); u16(0) }
        fun u16(n: Int) = apply { out.write(n shr 8); out.write(n and 255) }
        fun name(s: String) = apply { s.split('.').filter { it.isNotEmpty() }.forEach { out.write(it.length); out.write(it.toByteArray()) }; out.write(0) }
        fun at(offset: Int) = u16(0xC000 or offset)
        fun record(type: Int, data: ByteArray) = apply { u16(type); u16(1); u16(0); u16(300); u16(data.size); out.write(data) }
    }
    private fun data(job: Packet.() -> Unit) = Packet(0, 0).apply { out.reset(); job() }.out.toByteArray()

    @Test fun `reads MX, SRV and TXT, with shortened names`() {
        val mx = Packet(1, 2).name("example.com").u16(15).u16(1).at(12).record(15, data { u16(10); out.write(2); out.write("mx".toByteArray()); at(12) }).at(12).record(5, data { name("alias.example") })
        assertEquals(listOf(mapOf("priority" to 10, "exchange" to "mx.example.com")), Dns { n, t -> assertEquals("example.com" to 15, n to t); mx.out.toByteArray() }.resolve("example.com.", "MX"))
        val srv = Packet(1, 1).name("_imaps._tcp.example.com").u16(33).u16(1).at(12).record(33, data { u16(0); u16(5); u16(993); name("imap.example.com") })
        assertEquals(listOf(mapOf("priority" to 0, "weight" to 5, "port" to 993, "name" to "imap.example.com")), Dns { _, _ -> srv.out.toByteArray() }.resolve("_imaps._tcp.example.com", "SRV"))
        val txt = Packet(1, 1).name("a.b").u16(16).u16(1).at(12).record(16, byteArrayOf(2, 'v'.code.toByte(), '='.code.toByte(), 1, 'x'.code.toByte()))
        assertEquals(listOf(listOf("v=", "x")), Dns { _, _ -> txt.out.toByteArray() }.resolve("a.b", "txt"))
    }
    @Test fun `addresses are plain texts`() {
        val four = Packet(1, 3).name("example.com").u16(1).u16(1).at(12).record(5, data { name("www.example") }).at(12).record(1, byteArrayOf(93, 184.toByte(), 216.toByte(), 34)).at(12).record(1, byteArrayOf(10, 0, 0, 1))
        assertEquals(listOf("93.184.216.34", "10.0.0.1"), Dns { n, t -> assertEquals("example.com" to 1, n to t); four.out.toByteArray() }.resolve("example.com", "A"))
        val six = Packet(1, 2).name("example.com").u16(28).u16(1).at(12).record(28, byteArrayOf(0x20, 1, 0x48, 0x60) + ByteArray(11) + 8).at(12).record(28, ByteArray(10) + byteArrayOf(-1, -1, 10, 0, 0, 1))
        assertEquals(listOf("2001:4860:0:0:0:0:0:8", "10.0.0.1"), Dns { n, t -> assertEquals("example.com" to 28, n to t); six.out.toByteArray() }.resolve("example.com", "AAAA"))
        val odd = Packet(1, 1).name("a.b").u16(1).u16(1).at(12).record(1, byteArrayOf(1, 2, 3))
        assertEquals(emptyList<Any>(), Dns { _, _ -> odd.out.toByteArray() }.resolve("a.b", "A"))
    }
    @Test fun `no answer, no record and nonsense are empty`() {
        assertEquals(emptyList<Any>(), Dns { _, _ -> null }.resolve("example.com", "MX"))
        assertEquals(emptyList<Any>(), Dns { _, _ -> Packet(0, 0, code = 3).out.toByteArray() }.resolve("example.com", "MX"))
        assertEquals(emptyList<Any>(), Dns { _, _ -> byteArrayOf(1, 2, 3) }.resolve("example.com", "MX"))
        val loop = Packet(0, 1).at(12).out.toByteArray() // a name that points at itself
        assertEquals(emptyList<Any>(), Dns { _, _ -> loop }.resolve("example.com", "MX"))
        val never = Dns { _, _ -> throw AssertionError("asked") }
        for (n in listOf("", "a b", "x".repeat(300))) assertEquals(emptyList<Any>(), never.resolve(n, "MX"))
        assertEquals(emptyList<Any>(), never.resolve("example.com", "CNAME"))
    }
    @Test fun `names in other scripts`() { Dns { n, _ -> assertEquals("xn--mller-kva.example", n); null }.resolve("müller.example", "MX") }
}
