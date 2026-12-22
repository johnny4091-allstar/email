package app.aerogram.mail

import okhttp3.OkHttpClient
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.decodeCertificatePem
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.DataInputStream
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.KeyGenerator
import kotlin.concurrent.thread

/**
 * The real mail engine against the real Kotlin side, without a phone: engine.js runs in Node in place of the hidden WebView.
 * With -PtestServer=<folder of tools/testserver>,<base port> it also signs in, receives, reads and sends mail there.
 */
@RunWith(RobolectricTestRunner::class)
class EngineTest {
    private val DEBUG = true
    @get:Rule val folder = TemporaryFolder()
    private val root = File(System.getProperty("aerogram.root")!!); private val engine = File(root, "build/android/engine/engine.js")
    private val server = System.getProperty("aerogram.testServer").orEmpty().split(',').takeIf { it.size == 2 }
    private val threads = Executors.newCachedThreadPool { Thread(it).apply { isDaemon = true } }
    private val pages = mutableListOf<Page>()
    private val key = KeyGenerator.getInstance("AES").generateKey()
    private val keys = object : Keys { override fun get() = key; override fun make() = key }
    private val trust = HandshakeCertificates.Builder().apply { if (server != null) addTrustedCertificate(File(server[0], "ca.pem").readText().decodeCertificatePem()) else addPlatformTrustedCertificates() }.build()
    private val client = OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build()

    @Before fun check() = assumeTrue("the engine is built and Node is there", engine.exists() && runCatching { ProcessBuilder("node", "--version").start().waitFor() == 0 }.getOrDefault(false))
    @After fun close() { pages.forEach { it.close() }; threads.shutdownNow() }

    /** What Engine.kt does with a WebView, done with a Node process. */
    private inner class Page(val background: Boolean) : Out {
        val logs = mutableListOf<String>(); val notes = mutableListOf<JSONObject>(); val toUi = mutableListOf<JSONObject>(); var alarm = -1L; @Volatile var done = 0; @Volatile var ready = false
        private val numbers = AtomicInteger(); private val order = Executors.newSingleThreadExecutor(); private val dbThread = Executors.newSingleThreadExecutor()
        private val node = ProcessBuilder("node", "--no-warnings", File(root, "android/app/src/test/node/page.mjs").path, engine.path).redirectError(File(folder.root, "node.log")).start()
        private val to = node.outputStream.buffered(1 shl 20)
        val database = Database(File(folder.root, "mail.db"))
        private val phone = object : Phone {
            override val version = "1.0"; override fun services() = emptyMap<String, Any>(); override fun online() = true
            override fun ask(name: String, args: JSONArray, answer: (Any?, Throwable?) -> Unit) = answer(null, Trouble("unsupported", "Not in this test."))
            override fun order(name: String, args: JSONArray) { synchronized(logs) { when (name) { "log" -> logs += "${args.optString(0)}: ${args.optString(1)}"; "notify" -> notes += args.obj(0); "alarm" -> alarm = args.optLong(0) } } }
        }
        val lines = Lines(this, threads, numbers::incrementAndGet, { trust.sslSocketFactory() }, client.hostnameVerifier)
        private val bridge = Bridge(this, phone, threads, dbThread, dbThread, database, Secrets(File(folder.root, "s.json"), keys), Store(File(folder.root, "files")), Web(client, File(folder.root, "spool"), "Aerogram/1.0"), Dns { _, _ -> null }, lines, Transfers(this, threads, numbers::incrementAndGet), { background }, { ready = true }, { t, _ -> synchronized(toUi) { toUi += JSONObject(t) } }, { done++ })
        init {
            pages += this
            thread(isDaemon = true) {
                val from = DataInputStream(node.inputStream.buffered(1 shl 20))
                try { while (true) { val kind = from.read(); if (kind < 0) break; val b = ByteArray(Integer.reverseBytes(from.readInt())); from.readFully(b); trace("<", kind, b); order.execute { if (kind == 0) bridge.text(String(b)) else bridge.frame(b) } } } catch (_: Exception) { }
            }
            thread(isDaemon = true) { val c = node.waitFor(); File("/tmp/claude-0/s/891158637962/scratchpad/android/trace.log").appendText("EXIT $c\n") }
            until("hello") { ready }
        }
        private fun trace(way: String, kind: Int, b: ByteArray) { if (DEBUG) File("/tmp/claude-0/s/891158637962/scratchpad/android/trace.log").appendText("${System.currentTimeMillis() % 1000000} $way ${if (kind == 0) String(b).take(400) else "bytes ${frameNumber(b)} " + String(b, 5, b.size - 5).take(200)}\n") }
        private fun put(kind: Int, b: ByteArray, length: Int = b.size) = trace(">", kind, b).let { synchronized(to) { quietly { to.write(kind); for (i in 0..3) to.write(length shr (8 * i)); to.write(b, 0, length); to.flush() } } }
        override fun text(text: String) = put(0, text.toByteArray())
        override fun bytes(number: Int, kind: Int, data: ByteArray, length: Int) = put(1, frame(number, kind, data, length))
        fun tell(name: String, data: Any? = null) = text(event(name, data))
        private var next = 1
        fun call(method: String, params: Any = emptyMap<String, Any>(), seconds: Int = 40): JSONObject {
            val id = next++; tell("ui", json(mapOf("id" to id, "method" to method, "params" to params)))
            try { until(method, seconds) { !node.isAlive || synchronized(toUi) { toUi.any { it.optInt("id") == id } } } } catch (e: AssertionError) { throw AssertionError("${e.message}\n$logs", e) }
            if (!node.isAlive) throw AssertionError("the engine stopped: ${File(folder.root, "node.log").readText().take(3000)}")
            return synchronized(toUi) { toUi.first { it.optInt("id") == id } }
        }
        fun result(method: String, params: Any = emptyMap<String, Any>()): JSONObject = call(method, params).let { it.optJSONObject("result") ?: throw AssertionError("$method: $it\n$logs") }
        private var closed = false
        fun close() { if (closed) return; closed = true; lines.closeAll(); node.destroy(); dbThread.submit { database.close() }.get(); dbThread.shutdown(); order.shutdown() }
    }

    @Test fun `starts, answers the interface, and does a background run`() {
        val page = Page(background = false); page.tell("ui-open", mapOf("page" to 1))
        val r = page.result("init"); assertEquals("android", r.getString("platform")); assertEquals("1.0", r.getString("version"))
        assertEquals("unsupported", page.call("no-such-method").getJSONObject("error").getString("code"))
        page.tell("stop"); until("stop") { page.done == 1 }; page.close()
        val back = Page(background = true); back.tell("run", mapOf("background" to true, "reason" to "mail")); until("run") { back.done == 1 }
        assertTrue("${page.logs + back.logs}", (page.logs + back.logs).none { it.startsWith("error") })
    }

    @Test fun `receives, reads and sends real mail`() {
        assumeTrue("needs -PtestServer", server != null); val base = server!![1].toInt()
        val front = Page(background = false); front.tell("ui-open", mapOf("page" to 1)); front.result("init")
        val at = { port: Int, how: String -> mapOf("host" to "localhost", "port" to base + port, "security" to how) }
        val alice = mapOf("provider" to "imap", "email" to "alice@aurora.test", "password" to "app-password-1", "imap" to at(993, "SSL/TLS"), "smtp" to at(465, "SSL/TLS"))
        assertFalse(front.result("test", alice + ("password" to "wrong")).getBoolean("ok"))
        val a = front.result("addAccount", alice).getString("id")
        front.result("addAccount", alice + mapOf("email" to "bob@aurora.test", "imap" to at(143, "STARTTLS"), "smtp" to at(587, "STARTTLS")))
        fun arrived(subject: String, page: Page = front) = page.result("init").getJSONArray("messages").let { m -> List(m.length()) { m.getJSONObject(it) } }.filter { it.getString("subject") == subject && it.getString("folder") == "inbox" }

        // A letter with a file of 700 KB, which takes the way of the binary frames, from Alice to Bob.
        val mark = "Lunch ${System.nanoTime()}"; val content = ByteArray(700_000) { (it * 17).toByte() }
        val file = front.result("attachData", mapOf("name" to "Grüße.bin", "type" to "application/octet-stream", "bytes" to JSONObject(json(content)).getString("\$b"))).let { JSONObject().put("id", it.getString("id")).put("name", it.getString("name")).put("type", it.getString("type")).put("size", it.getInt("size")) }
        val letter = mapOf("id" to "m-test-1", "account" to a, "folder" to "outbox", "thread" to "t-1", "from" to mapOf("name" to "Alice", "email" to "alice@aurora.test"), "to" to listOf(mapOf("name" to "Bob", "email" to "bob@aurora.test")), "cc" to emptyList<Any>(), "bcc" to emptyList<Any>(),
            "subject" to mark, "preview" to "Zwölf Uhr?", "html" to "<p>Zwölf Uhr? 😀</p>", "date" to System.currentTimeMillis(), "sendAt" to System.currentTimeMillis(), "size" to 10, "unread" to false, "attachments" to listOf(file))
        front.result("commit", mapOf("ops" to listOf(mapOf("kind" to "add", "c" to "messages", "item" to letter))))
        until("the letter arrives (${front.logs})", 40) { Thread.sleep(300); arrived(mark).isNotEmpty() }
        val got = arrived(mark); assertEquals("exactly once", 1, got.size); assertTrue(got[0].getBoolean("unread"))
        val body = front.result("body", mapOf("id" to got[0].getString("id"))); assertTrue(body.toString().take(300), body.getString("html").contains("Zwölf Uhr? 😀"))
        assertEquals("Grüße.bin", body.getJSONArray("attachments").getJSONObject(0).getString("name"))
        println("letter: notes ${front.notes}, sockets open ${front.lines.count}, logs ${front.logs}")
        assertTrue("${front.logs}", front.logs.none { it.startsWith("error") })
        front.tell("stop"); until("stop") { front.done == 1 }; front.close()
        val back = Page(background = true); back.tell("run", mapOf("background" to true, "reason" to "mail")); until("run", 60) { back.done == 1 }
        println("background: open ${back.lines.count}, notes ${back.notes.size}, logs: ${back.logs}")
        assertEquals("still once", 1, arrived(mark, back.apply { tell("ui-open", mapOf("page" to 1)) }).size)
        assertEquals("no connection is left after a background run", 0, back.lines.count)
        assertFalse(File(folder.root, "s.json").readText().contains("app-password-1"))
    }
}
