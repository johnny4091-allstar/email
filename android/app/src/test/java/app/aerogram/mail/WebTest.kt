package app.aerogram.mail

import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import okhttp3.Protocol
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.net.InetAddress
import java.net.Proxy

@RunWith(RobolectricTestRunner::class)
class WebTest {
    @get:Rule val folder = TemporaryFolder()
    private val server = MockWebServer().apply { protocols = listOf(Protocol.HTTP_1_1); useHttps(Certificates.good.sslSocketFactory()); start() }
    private val asked = mutableListOf<String>(); private var found = listOf("127.0.0.1")
    private val client = OkHttpClient.Builder().sslSocketFactory(Certificates.client.sslSocketFactory(), Certificates.client.trustManager).proxy(Proxy.NO_PROXY) // a proxy looks names up by itself
        .dns { name -> asked += name; found.map { InetAddress.getByAddress(name, InetAddress.getByName(it).address) } }.build()
    private val web by lazy { Web(client, folder.root, "Test") }
    private val at get() = "https://localhost:${server.port}/"
    @After fun close() = server.close()
    private fun get(url: String, vararg more: Pair<String, Any>) = web.request(JSONObject(mapOf("url" to url, "redirect" to "manual", "timeout" to 5000) + more))
    private fun code(job: () -> Unit) = assertThrows(Trouble::class.java, job).code

    @Test fun `a limit ends the answer as soon as more has arrived`() {
        fun next(size: Int, length: Boolean) = server.enqueue(MockResponse.Builder().apply { if (length) body("x".repeat(size)) else chunkedBody("x".repeat(size), 700) }.build())
        for (length in listOf(true, false)) {
            next(5000, length); assertEquals(5000, get(at, "limit" to 5000).body.length)
            next(5001, length); assertEquals("toobig", code { get(at, "limit" to 5000) })
            next(3_000_000, length); assertEquals("toobig", code { get(at, "limit" to 2_500_000) })
        }
        next(3_000_000, false); val all = get(at).body; assertEquals(3_000_000, all.length); all.finish()
        assertEquals("nothing is left behind", 0, folder.root.list()!!.size)
    }

    @Test fun `publicOnly checks the address that is connected to`() {
        assertEquals("refused", code { get(at, "publicOnly" to true) })
        found = listOf("93.184.216.34", "10.0.0.1"); assertEquals("one of several", "refused", code { get("https://pictures.example/", "publicOnly" to true) })
        assertEquals(listOf("localhost", "pictures.example"), asked)
        for (host in listOf("127.0.0.1:${server.port}", "[::1]:${server.port}", "[::ffff:192.168.0.1]", "169.254.169.254")) assertEquals(host, "refused", code { get("https://$host/", "publicOnly" to true) })
        assertEquals("nobody was called", 0, server.requestCount)
        found = listOf("127.0.0.1"); server.enqueue(MockResponse.Builder().body("ok").build()); assertEquals("a server at home goes on working", 200, get(at).status)
        // The open line of that request is not used for one that has to be checked.
        assertEquals("refused", code { get(at, "publicOnly" to true) }); assertEquals(1, server.requestCount)
    }

    @Test fun `addresses of nobody else's business`() {
        for (a in listOf("0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.1.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "192.0.2.1", "198.18.0.1", "198.51.100.7", "203.0.113.9", "224.0.0.1", "255.255.255.255",
            "::", "::1", "fe80::1", "fc00::1", "fd12::1", "ff02::1", "2001:db8::1", "2001:0:1::1", "64:ff9b::a00:1", "2002:c0a8:1::1", "::ffff:10.0.0.1", "::a00:1")) assertTrue(a, isPrivate(InetAddress.getByName(a)))
        for (a in listOf("93.184.216.34", "8.8.8.8", "100.63.0.1", "172.32.0.1", "192.0.1.1", "2606:4700::1111", "2001:4860:4860::8888", "64:ff9b::808:808", "2002:808:808::1", "::ffff:8.8.8.8")) assertFalse(a, isPrivate(InetAddress.getByName(a)))
    }

    /** Answers each connection as `talk` says: a number is the status of a proper answer, null hangs up after the request, -1 hangs up before the handshake. */
    private fun lame(vararg talk: Int?, job: (String, List<String>) -> Unit) {
        val seen = java.util.Collections.synchronizedList(mutableListOf<String>()); val turn = java.util.concurrent.atomic.AtomicInteger()
        Server { plain ->
            val what = talk[turn.getAndIncrement().coerceAtMost(talk.size - 1)]
            if (what == -1) return@Server
            val s = secure(plain, Certificates.good); val first = s.line() ?: return@Server
            var length = 0; while (true) { val l = s.line() ?: break; if (l.isEmpty()) break; if (l.startsWith("Content-Length:", true)) length = l.substringAfter(':').trim().toInt() }
            repeat(length) { s.getInputStream().read() }
            seen += first.substringBefore(' ')
            if (what != null) s.say("HTTP/1.1 $what OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
        }.use { job("https://localhost:${it.port}/", seen) }
    }
    @Test fun `a question on a line that broke is asked again, a message is not`() {
        lame(null, null, 200) { url, seen -> assertEquals(200, get(url).status); assertEquals(3, seen.size) }
        lame(null, 200) { url, seen -> assertEquals("offline", code { get(url, "method" to "POST", "body" to "a letter") }); assertEquals("it may have arrived, so once only", listOf("POST"), seen) }
        lame(-1, -1, 200) { url, seen -> assertEquals("it never left, so it may go again", 200, get(url, "method" to "POST", "body" to "a letter").status); assertEquals(listOf("POST"), seen) }
    }
    @Test fun `what never left the phone says so`() {
        lame(-1) { url, seen -> val e = assertThrows(Trouble::class.java) { get(url, "method" to "POST", "body" to "x") }; assertEquals("ENETUNREACH", e.code); assertTrue(e.message!!, "localhost" in e.message!!); assertEquals(0, seen.size) }
        val none = Web(client.newBuilder().dns { throw java.net.UnknownHostException(it) }.build(), folder.root, "Test")
        assertEquals("ENOTFOUND", code { none.request(JSONObject(mapOf("url" to "https://mail.example/", "timeout" to 5000))) })
        val off = Web(client.newBuilder().dns { throw java.net.UnknownHostException(it) }.build(), folder.root, "Test") { false }
        val t = System.nanoTime(); assertEquals("There is no internet connection.", assertThrows(Trouble::class.java) { off.request(JSONObject(mapOf("url" to "https://mail.example/"))) }.message); assertTrue("no waiting without a network", System.nanoTime() - t < 1_000_000_000)
    }
    @Test fun `an untrusted certificate is not asked again, and time is kept`() {
        Server(Certificates.stranger) { }.use { assertEquals("tls", code { get("https://localhost:${it.port}/") }) }
        Server(Certificates.good) { s -> s.line(); Thread.sleep(8000) }.use { val t = System.nanoTime(); assertEquals("timeout", code { get("https://localhost:${it.port}/", "timeout" to 1500) }); assertTrue(System.nanoTime() - t < 4_000_000_000) }
    }
}
