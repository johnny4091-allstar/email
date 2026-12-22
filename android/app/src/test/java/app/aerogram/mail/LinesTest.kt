package app.aerogram.mail

import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.net.ServerSocket
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

@RunWith(RobolectricTestRunner::class)
class LinesTest {
    private val threads = Executors.newCachedThreadPool { Thread(it).apply { isDaemon = true } }
    private val heard = Heard { n, bytes -> if (confirming) lines.seen(n, bytes.toLong()) }
    @Volatile private var confirming = true
    private val numbers = AtomicInteger()
    private val lines: Lines = Lines(heard, threads, numbers::incrementAndGet, { Certificates.client.sslSocketFactory() }, OkHttpClient().hostnameVerifier, connectTime = 3000, handshakeTime = 5000)
    @After fun close() { lines.closeAll(); threads.shutdownNow() }

    private fun open(port: Int, tls: Boolean = true, name: String? = null, host: String = "localhost"): Int { var n = 0; lines.connect(host, port, tls, name) { n = it }; return n }
    private fun refused(code: String, job: () -> Unit) = try { job(); fail("connected, should be $code") } catch (e: LineTrouble) { assertEquals(code, e.code) }

    @Test fun `talks over TLS and keeps the order`() = Server(Certificates.good) { s -> s.say("* OK\r\n"); while (true) s.say("back ${s.line() ?: break}\r\n") }.use { server ->
        val n = open(server.port)
        repeat(200) { lines.write(n, "line $it\r\n".toByteArray()) }
        until("all lines") { heard.string(n).endsWith("back line 199\r\n") }
        assertEquals("* OK\r\n" + (0 until 200).joinToString("") { "back line $it\r\n" }, heard.string(n))
        assertEquals((0 until 200).sumOf { "line $it\r\n".length }, heard.events("sent").sumOf { it.getInt("bytes") })
        lines.end(n)
        assertEquals(n, heard.event("socket-end").getInt("socket"))
        until("closed") { lines.count == 0 }
        assertTrue(heard.events("socket-error").isEmpty())
    }
    @Test fun `refuses the certificate of another host`() = Server(Certificates.other) { it.line() }.use { refused("ERR_TLS_CERT_ALTNAME_INVALID") { open(it.port) } }
    @Test fun `accepts it for the name that was asked for`() = Server(Certificates.other) { it.say("hi") }.use { val n = open(it.port, name = "mail.example"); until("hi") { heard.string(n) == "hi" } }
    @Test fun `refuses an old certificate`() = Server(Certificates.expired) { it.line() }.use { refused("CERT_HAS_EXPIRED") { open(it.port) } }
    @Test fun `refuses an unknown issuer`() = Server(Certificates.stranger) { it.line() }.use { refused("UNABLE_TO_VERIFY_LEAF_SIGNATURE") { open(it.port) } }
    @Test fun `says when a server does not speak TLS`() = Server { it.say("220 plain text here\r\n"); it.line() }.use { refused("ERR_SSL_PROTOCOL_ERROR") { open(it.port) } }
    @Test fun `says when nobody answers`() {
        val free = ServerSocket(0).use { it.localPort }
        refused("ECONNREFUSED") { open(free) }
        refused("ENOTFOUND") { open(993, host = "nothing.invalid") }
        refused("ECONNREFUSED") { open(0) }
    }

    @Test fun `changes to TLS on the same line`() = Server { s ->
        s.say("220 ready\r\n"); assertEquals("STARTTLS", s.line()); s.say("220 go\r\n")
        val t = secure(s, Certificates.good); while (true) t.say("safe ${t.line() ?: break}\r\n")
    }.use { server ->
        val n = open(server.port, tls = false)
        until("greeting") { heard.string(n) == "220 ready\r\n" }
        lines.write(n, "STARTTLS\r\n".toByteArray())
        until("go") { heard.string(n).endsWith("go\r\n") }
        var error: LineTrouble? = null; var done = false
        lines.startTls(n, "localhost") { error = it; done = true }
        until("handshake") { done }
        assertEquals(null, error)
        lines.write(n, "one\r\ntwo\r\n".toByteArray())
        until("safe") { heard.string(n).endsWith("safe one\r\nsafe two\r\n") }
    }
    @Test fun `text slipped in before the handshake arrives before its answer`() = Server { s ->
        s.line(); s.say("220 go\r\n250 slipped in\r\n"); secure(s, Certificates.good).say("later")
    }.use { server ->
        val n = open(server.port, tls = false); var before = ""
        lines.write(n, "STARTTLS\r\n".toByteArray())
        until("go") { heard.string(n).contains("go") }
        var done = false
        lines.startTls(n, "localhost") { before = heard.string(n); done = true }
        until("handshake") { done }
        assertEquals("220 go\r\n250 slipped in\r\n", before)
    }
    @Test fun `closes the line when the handshake fails`() = Server { s -> s.line(); s.say("220 go\r\n"); secure(s, Certificates.stranger); s.line() }.use { server ->
        val n = open(server.port, tls = false); lines.write(n, "STARTTLS\r\n".toByteArray())
        until("go") { heard.string(n).contains("go") }
        var error: LineTrouble? = null
        lines.startTls(n, "localhost") { error = it }
        until("error") { error != null }
        assertEquals("UNABLE_TO_VERIFY_LEAF_SIGNATURE", error!!.code)
        assertEquals(0, lines.count)
        var again: LineTrouble? = null; lines.startTls(n, "localhost") { again = it }; assertEquals("EPIPE", again!!.code)
    }

    @Test fun `stops reading while the page is behind`() {
        val sent = AtomicLong(); val size = 12_000_000; val content = ByteArray(size) { (it * 7 + it / 977).toByte() }
        Server(Certificates.good) { s -> for (i in 0 until size step 100_000) { s.getOutputStream().write(content, i, 100_000); sent.addAndGet(100_000) } }.use { server ->
            confirming = false
            val n = open(server.port)
            until("the limit") { heard.bytes(n).size > LIMIT }
            Thread.sleep(300)
            val waiting = heard.bytes(n).size
            assertTrue("$waiting", waiting <= LIMIT + PIECE)
            assertTrue("the server could send everything", sent.get() < size)
            confirming = true; lines.seen(n, waiting.toLong())
            until("the rest") { heard.bytes(n).size == size }
            assertTrue(content.contentEquals(heard.bytes(n)))
            heard.event("socket-end")
        }
    }
    @Test fun `pause and resume`() = Server { s -> while (true) { s.say(s.line() ?: break) } }.use { server ->
        val n = open(server.port, tls = false)
        lines.hold(n, true); Thread.sleep(250)
        lines.write(n, "a\n".toByteArray()); Thread.sleep(250)
        assertEquals("", heard.string(n))
        lines.hold(n, false)
        until("a") { heard.string(n) == "a" }
    }
    @Test fun `a server that does not read is not confirmed, and destroy ends it at once`() = Server(Certificates.good) { Thread.sleep(20_000) }.use { server ->
        val n = open(server.port)
        repeat(400) { lines.write(n, ByteArray(PIECE)) }
        Thread.sleep(400)
        assertTrue(heard.events("sent").sumOf { it.getInt("bytes") } < 400 * PIECE)
        val start = System.nanoTime(); lines.destroy(n)
        assertTrue(System.nanoTime() - start < 200_000_000)
        assertEquals(0, lines.count)
        Thread.sleep(200)
        assertTrue("nothing is told after destroy", heard.events("socket-error").isEmpty())
    }
    @Test fun `tells when the line breaks`() = Server { s -> s.line(); s.setSoLinger(true, 0) }.use { server ->
        val n = open(server.port, tls = false)
        lines.write(n, "x\n".toByteArray())
        assertEquals("ECONNRESET", heard.event("socket-error").getString("code"))
        until("gone") { lines.count == 0 }
    }
    @Test fun `end still sends what was written before`() {
        var got = 0L
        Server(Certificates.good) { s -> val b = ByteArray(PIECE); while (true) { val k = s.getInputStream().read(b); if (k < 0) break; got += k; Thread.sleep(1) } }.use { server ->
            val n = open(server.port)
            repeat(50) { lines.write(n, ByteArray(PIECE)) }
            lines.end(n)
            until("everything") { got == 50L * PIECE }
            heard.event("socket-end")
        }
    }
    @Test fun `a page that is gone leaves nothing open`() = Server(Certificates.good) { it.line() }.use { server ->
        repeat(3) { open(server.port) }
        assertEquals(3, lines.count)
        lines.closeAll()
        assertEquals(0, lines.count)
    }
}
