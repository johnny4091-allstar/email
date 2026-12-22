package app.aerogram.mail

import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.Assert.fail
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import javax.net.ssl.SSLSocket
import kotlin.concurrent.thread

/** Waits until something is true, for what other threads do. */
fun until(what: String, seconds: Int = 10, test: () -> Boolean) {
    val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(seconds.toLong())
    while (!test()) { if (System.nanoTime() > end) return fail("not within $seconds s: $what"); Thread.sleep(5) }
}

/** The engine page in tests: keeps what Kotlin sends, in order. */
class Heard(private val confirm: ((Int, Int) -> Unit)? = null) : Out {
    val all = mutableListOf<Any>() // JSONObject or Triple(number, kind, bytes)
    private val data = HashMap<Int, ByteArrayOutputStream>()
    override fun text(text: String) { synchronized(all) { all += JSONObject(text) } }
    override fun bytes(number: Int, kind: Int, data: ByteArray, length: Int) {
        synchronized(all) { all += Triple(number, kind, data.copyOf(length)); this.data.getOrPut(number) { ByteArrayOutputStream() }.write(data, 0, length) }
        confirm?.invoke(number, length)
    }
    fun bytes(n: Int): ByteArray = synchronized(all) { data[n]?.toByteArray() ?: ByteArray(0) }
    fun string(n: Int) = String(bytes(n))
    fun texts() = synchronized(all) { all.filterIsInstance<JSONObject>() }
    fun events(name: String) = texts().filter { it.optString("event") == name }.map { it.optJSONObject("data") ?: JSONObject() }
    fun event(name: String): JSONObject { until(name) { events(name).isNotEmpty() }; return events(name).first() }
    fun answer(id: Int): JSONObject { until("answer $id") { texts().any { it.optInt("id") == id } }; return texts().first { it.optInt("id") == id } }
    fun lastKind(n: Int) = synchronized(all) { all.filterIsInstance<Triple<*, *, *>>().lastOrNull { it.first == n }?.second }
}

/** Certificates for a server on this computer. `client` trusts `root` only. */
object Certificates {
    val root: HeldCertificate = HeldCertificate.Builder().certificateAuthority(0).commonName("Test root").build()
    private fun sign(name: String, by: HeldCertificate = root, from: Long = -1, until: Long = 1) = HeldCertificate.Builder().commonName(name).addSubjectAlternativeName(name).signedBy(by)
        .validityInterval(System.currentTimeMillis() + from * 86_400_000, System.currentTimeMillis() + until * 86_400_000).build()
    private fun server(c: HeldCertificate): HandshakeCertificates = HandshakeCertificates.Builder().heldCertificate(c).build()
    val good by lazy { server(sign("localhost")) }
    val other by lazy { server(sign("mail.example")) }
    val expired by lazy { server(sign("localhost", from = -30, until = -2)) }
    val stranger by lazy { server(sign("localhost", HeldCertificate.Builder().certificateAuthority(0).build())) }
    val client: HandshakeCertificates by lazy { HandshakeCertificates.Builder().addTrustedCertificate(root.certificate).build() }
}

/** A server on this computer that talks to one caller after the other. */
class Server(private val certificates: HandshakeCertificates? = null, private val talk: Server.(Socket) -> Unit) : AutoCloseable {
    private val door = ServerSocket(0, 50, InetAddress.getLoopbackAddress())
    val port get() = door.localPort
    init { thread(isDaemon = true) { while (!door.isClosed) try { val s = door.accept(); thread(isDaemon = true) { quietly { s.use { talk(if (certificates != null) secure(it, certificates) else it) } } } } catch (_: Exception) { break } } }
    fun secure(s: Socket, c: HandshakeCertificates): SSLSocket = (c.sslSocketFactory().createSocket(s, null, s.port, true) as SSLSocket).apply { useClientMode = false; startHandshake() }
    override fun close() = door.close()
}
fun Socket.line(): String? { val b = ByteArrayOutputStream(); val i = getInputStream(); while (true) { val c = i.read(); if (c < 0) return null; if (c == '\n'.code) return b.toString().trimEnd('\r'); b.write(c) } }
fun Socket.say(text: String) { getOutputStream().write(text.toByteArray()); getOutputStream().flush() }
