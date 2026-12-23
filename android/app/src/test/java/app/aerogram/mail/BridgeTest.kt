package app.aerogram.mail

import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.KeyGenerator

@RunWith(RobolectricTestRunner::class)
class BridgeTest {
    @get:Rule val folder = TemporaryFolder()
    private val threads = Executors.newCachedThreadPool { Thread(it).apply { isDaemon = true } }; private val dbThread = Executors.newSingleThreadExecutor(); private val keyThread = Executors.newSingleThreadExecutor()
    private val numbers = AtomicInteger(); private var confirming = true
    private val heard = Heard { n, b -> if (confirming) bridge.text("""{"name":"seen","args":[$n,$b]}""") }
    private val orders = mutableListOf<Pair<String, JSONArray>>(); private val toUi = mutableListOf<Pair<String, Int>>(); private var done = 0; private var ready = 0
    private val phone = object : Phone {
        override val version = "9.9"; override fun services() = Raw("""{"microsoft":{"clientId":"x"}}"""); override fun online() = true
        override fun ask(name: String, args: JSONArray, answer: (Any?, Throwable?) -> Unit) = when (name) { "redirect-for" -> answer("scheme:/x", null); "sign-in" -> answer(null, Trouble("cancelled", "Stopped.")); else -> throw IllegalStateException("inner detail") }
        override fun order(name: String, args: JSONArray) { synchronized(orders) { orders += name to args } }
    }
    private val keys = object : Keys { val k = KeyGenerator.getInstance("AES").generateKey(); override fun get() = k; override fun make() = k }
    private val client = OkHttpClient.Builder().sslSocketFactory(Certificates.client.sslSocketFactory(), Certificates.client.trustManager).build()
    private val lines = Lines(heard, threads, numbers::incrementAndGet, { Certificates.client.sslSocketFactory() }, client.hostnameVerifier)
    private val database by lazy { Database(File(folder.root, "mail.db")) }
    private val spool by lazy { File(folder.root, "spool") }
    private val bridge: Bridge by lazy {
        Bridge(heard, phone, threads, dbThread, keyThread, database, Secrets(File(folder.root, "s.json"), keys), Store(File(folder.root, "files")), Web(client, spool, "Aerogram/9.9"), Dns { _, _ -> null }, lines, Transfers(heard, threads, numbers::incrementAndGet), Updater(File(folder.root, "updates"), client), { false }, { ready++ }, { t, p -> toUi += t to p }, { done++ })
    }
    private val web = MockWebServer()
    @After fun close() { lines.closeAll(); web.close(); dbThread.submit { database.close() }.get(); threads.shutdownNow(); dbThread.shutdown(); keyThread.shutdown() }

    private var next = 1
    private fun ask(name: String, vararg args: Any?): JSONObject { val id = next++; bridge.text(json(mapOf("id" to id, "name" to name, "args" to args.toList()))); return heard.answer(id) }
    private fun code(a: JSONObject) = a.getJSONObject("error").getString("code")

    @Test fun `hello, orders and the interface`() {
        val r = ask("hello").getJSONObject("result")
        assertEquals("9.9", r.getString("version")); assertEquals("x", r.getJSONObject("services").getJSONObject("microsoft").getString("clientId")); assertTrue(r.getBoolean("online")); assertEquals(false, r.getBoolean("background")); assertTrue(Regex("\\d{4}-\\d\\d-\\d\\d").matches(r.getString("today")))
        assertEquals(1, ready)
        bridge.text("""{"name":"ui","args":["{\"id\":1}",4]}"""); bridge.text("""{"name":"done","args":[]}"""); bridge.text("""{"name":"alarm","args":[null]}""")
        assertEquals(listOf("""{"id":1}""" to 4), toUi); assertEquals(1, done); assertEquals("alarm", orders.last().first); assertEquals(0, orders.last().second.optLong(0))
    }
    @Test fun `every question is answered`() {
        assertEquals("unsupported", code(ask("no-such-thing"))); assertEquals("invalid", code(ask("db"))); assertEquals("invalid", code(ask("start-tls", 5))); assertEquals("EPIPE", code(ask("start-tls", 5, "x"))); assertEquals("invalid", code(ask("file-stream", "../x", "write"))); assertEquals("notfound", code(ask("file-read", "nothing"))); assertEquals("invalid", code(ask("secret-get"))); assertEquals("ECONNREFUSED", code(ask("connect", mapOf("host" to "localhost", "port" to 0, "tls" to true)))); assertEquals("cancelled", code(ask("sign-in", "u", "r")))
        val e = ask("file-pick"); assertEquals("server", code(e)); assertTrue(!e.toString().contains("inner detail"))
        assertEquals("scheme:/x", ask("redirect-for", "x").getString("result")); assertEquals(0, ask("resolve", "example.com", "MX").getJSONArray("result").length())
        assertTrue(ask("secret-get", "x").isNull("result")); ask("secret-set", "x", "geheim"); assertEquals("geheim", ask("secret-get", "x").getString("result"))
    }
    @Test fun `database text goes through unchanged`() {
        val r = ask("db", listOf(mapOf("sql" to "CREATE TABLE t (a, b)", "params" to listOf<Any>()), mapOf("sql" to "INSERT INTO t VALUES (?, ?)", "params" to listOf("ä\"", byteArrayOf(1, 2))), mapOf("sql" to "SELECT * FROM t", "params" to listOf<Any>()))).getJSONArray("result")
        assertEquals("ä\"", r.getJSONObject(2).getJSONArray("rows").getJSONObject(0).getString("a")); assertEquals("AQI=", r.getJSONObject(2).getJSONArray("rows").getJSONObject(0).getJSONObject("b").getString("\$b"))
    }
    @Test fun `small and large files both ways`() {
        ask("file-write", "f-1", byteArrayOf(1, 2, 3)); assertEquals("AQID", ask("file-read", "f-1").getJSONObject("result").getString("\$b"))
        val all = ByteArray(3_000_001) { (it * 31).toByte() }
        val n = ask("file-stream", "f-2", "write").getJSONObject("result").getInt("transfer")
        for (i in all.indices step PIECE) { val end = minOf(all.size, i + PIECE); bridge.frame(frame(n, if (end == all.size) 2 else 1, all.copyOfRange(i, end))) }
        assertTrue(!heard.event("file-done").has("error"))
        assertEquals(all.size, heard.events("sent").filter { it.getInt("socket") == n }.sumOf { it.getInt("bytes") })
        val back = ask("file-stream", "f-2", "read").getJSONObject("result").getInt("transfer")
        until("the file") { heard.lastKind(back) == 2 }; assertTrue(all.contentEquals(heard.bytes(back)))
        val large = ask("file-read", "f-2").getJSONObject("result").getInt("\$t"); until("the file again") { heard.lastKind(large) == 2 }; assertTrue(all.contentEquals(heard.bytes(large)))
        ask("file-remove", "f-2"); assertEquals("notfound", code(ask("file-stream", "f-2", "read")))
        val empty = ask("file-stream", "f-3", "write").getJSONObject("result").getInt("transfer"); bridge.frame(frame(empty, 2, ByteArray(0))); until("empty") { heard.events("file-done").any { it.getInt("transfer") == empty } }
        val none = ask("file-stream", "f-3", "read").getJSONObject("result").getInt("transfer"); until("empty back") { heard.lastKind(none) == 2 }; assertEquals(0, heard.bytes(none).size)
    }
    @Test fun `half a file never appears`() {
        val n = ask("file-stream", "f-4", "write").getJSONObject("result").getInt("transfer"); bridge.frame(frame(n, 1, ByteArray(1000)))
        ask("hello") // the page was loaded again
        assertEquals("notfound", code(ask("file-read", "f-4")))
        until("nothing is left") { File(folder.root, "files").list()!!.isEmpty() }
    }
    @Test fun `web requests`() {
        web.useHttps(Certificates.good.sslSocketFactory()); val big = ByteArray(2_500_000) { (it / 3).toByte() }
        web.dispatcher = object : Dispatcher() { override fun dispatch(request: RecordedRequest): MockResponse = when (request.url.encodedPath) {
            "/dav" -> MockResponse.Builder().code(207).addHeader("ETag", "\"1\"").addHeader("DAV", "1").addHeader("DAV", "calendar-access").body("<ok/>").build()
            "/big" -> MockResponse.Builder().body(Buffer().write(big)).build()
            "/move" -> MockResponse.Builder().code(302).addHeader("Location", "http://127.0.0.1/plain").build()
            "/slow" -> MockResponse.Builder().headersDelay(5, java.util.concurrent.TimeUnit.SECONDS).build()
            else -> MockResponse.Builder().code(404).build()
        } }
        web.start(); val at = "https://localhost:${web.port}"
        val r = ask("http", mapOf("url" to "$at/dav", "method" to "PROPFIND", "headers" to mapOf("depth" to "1", "authorization" to "Basic x", "Cookie" to "a=b", "content-type" to "application/xml"), "body" to "<propfind/>", "timeout" to 5000, "redirect" to "manual")).getJSONObject("result")
        assertEquals(207, r.getInt("status")); assertEquals("\"1\"", r.getJSONObject("headers").getString("etag")); assertEquals("1, calendar-access", r.getJSONObject("headers").getString("dav")); assertEquals("<ok/>", String(bytesOf(r.get("body"))!!))
        web.takeRequest().let { assertEquals("PROPFIND", it.method); assertEquals("<propfind/>", it.body!!.utf8()); assertEquals("application/xml", it.headers["content-type"]); assertEquals("Basic x", it.headers["authorization"]); assertEquals(null, it.headers["cookie"]); assertEquals("Aerogram/9.9", it.headers["user-agent"]) }
        assertEquals(302, ask("http", mapOf("url" to "$at/move", "redirect" to "manual")).getJSONObject("result").getInt("status")); assertEquals(302, ask("http", mapOf("url" to "$at/move", "redirect" to "follow")).getJSONObject("result").getInt("status")) // never to plain http
        val n = ask("http", mapOf("url" to "$at/big")).getJSONObject("result").getJSONObject("body").getInt("\$t"); until("the body") { heard.lastKind(n) == 2 }; assertTrue(big.contentEquals(heard.bytes(n))); until("tidied") { spool.list()!!.isEmpty() }
        assertEquals("timeout", code(ask("http", mapOf("url" to "$at/slow", "timeout" to 1000)))); assertEquals("refused", code(ask("http", mapOf("url" to "http://localhost:${web.port}/dav")))); assertEquals("refused", code(ask("http", mapOf("url" to "file:///etc/passwd")))); assertEquals("tls", code(ask("http", mapOf("url" to "https://127.0.0.1:${web.port}/dav")))); assertEquals("invalid", code(ask("http", mapOf("url" to "$at/dav", "headers" to mapOf("x" to "a\r\nb: c")))))
    }
    @Test fun `a socket through the bridge`() = Server(Certificates.good) { s -> while (true) s.say("back ${s.line() ?: break}\n") }.use { server ->
        val id = next; val n = ask("connect", mapOf("host" to "localhost", "port" to server.port, "tls" to true)).getJSONObject("result").getInt("socket")
        bridge.frame(frame(n, 0, "one\n".toByteArray())); until("back") { heard.string(n) == "back one\n" }
        val order = synchronized(heard.all) { heard.all.toList() }; assertTrue(order.indexOfFirst { it is JSONObject && it.optInt("id") == id } < order.indexOfFirst { it is Triple<*, *, *> })
        bridge.text("""{"name":"end","args":[$n]}"""); assertEquals(n, heard.event("socket-end").getInt("socket"))
    }
}
