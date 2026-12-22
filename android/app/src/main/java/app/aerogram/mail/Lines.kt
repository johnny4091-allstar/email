package app.aerogram.mail

import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import kotlin.concurrent.withLock

const val PIECE = 64 * 1024
const val LIMIT = 1024 * 1024L

/** Where messages for the engine page go. Calls keep their order. */
interface Out {
    fun text(text: String)
    fun bytes(number: Int, kind: Int, data: ByteArray, length: Int = data.size)
}

/** How much is on its way to the page and not looked at yet. Whoever sends waits here while it is too much. */
class Window(private val limit: Long = LIMIT) {
    private val lock = ReentrantLock(); private val change = lock.newCondition()
    private var waiting = 0L
    private var held = false
    private var open = true
    fun add(n: Int) = lock.withLock { waiting += n }
    fun seen(n: Long) = lock.withLock { waiting = (waiting - n).coerceAtLeast(0); change.signalAll() }
    fun hold(yes: Boolean) = lock.withLock { held = yes; change.signalAll() }
    fun close() = lock.withLock { open = false; change.signalAll() }
    fun nudge() = lock.withLock { change.signalAll() }
    /** Waits until more may be sent, or `other` is true. False when it was closed. */
    fun await(other: () -> Boolean = { false }): Boolean = lock.withLock {
        while (open && (held || waiting > limit) && !other()) change.await()
        open
    }
}

/** The way to a server: a connection, and TLS that always checks the certificate against the phone's own list and against the host name. */
class Reach(private val tls: () -> SSLSocketFactory, private val names: HostnameVerifier, private val connectTime: Int = 20_000, private val handshakeTime: Int = 20_000) {
    fun dial(host: String, port: Int): Socket {
        if (port !in 1..65535) throw LineTrouble("ECONNREFUSED")
        val places = InetAddress.getAllByName(host)
        var last: Throwable? = null
        // A phone often has an IPv6 address that leads nowhere: do not spend the whole time on the first one.
        for ((i, place) in places.take(4).withIndex()) {
            val s = Socket()
            try { s.connect(InetSocketAddress(place, port), if (i < places.size - 1) connectTime / 3 else connectTime); s.tcpNoDelay = true; s.keepAlive = true; return s } catch (e: Throwable) { quietly { s.close() }; if (last == null || e !is java.net.NoRouteToHostException) last = e }
        }
        throw last ?: java.net.UnknownHostException()
    }

    fun secure(plain: Socket, name: String, port: Int): SSLSocket {
        val s = tls().createSocket(plain, name, port, true) as SSLSocket
        s.enabledProtocols = s.supportedProtocols.filter { it == "TLSv1.2" || it == "TLSv1.3" }.toTypedArray()
        s.sslParameters = s.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
        s.soTimeout = handshakeTime
        s.startHandshake()
        if (!names.verify(name, s.session)) throw SSLPeerUnverifiedException("subjectAltName") // the check above does this already; never rely on one alone
        s.soTimeout = 0
        return s
    }
    companion object { fun normal(app: App) = Reach({ SSLContext.getDefault().socketFactory }, app.http.hostnameVerifier) }
}

/**
 * The sockets of the engine. Each has one thread that reads and one that writes, so what belongs to one socket keeps its order.
 */
class Lines(
    private val out: Out, private val threads: ExecutorService, private val numbers: () -> Int,
    tls: () -> SSLSocketFactory, names: HostnameVerifier, private val online: () -> Boolean = { true }, connectTime: Int = 20_000, handshakeTime: Int = 20_000,
) {
    private val lines = ConcurrentHashMap<Int, Line>()
    @Volatile private var round = 0
    private val reach = Reach(tls, names, connectTime, handshakeTime)

    /** Connects, then `ready(n)` answers the engine before the first byte is read. Throws LineTrouble. Blocks. */
    fun connect(host: String, port: Int, secure: Boolean, servername: String?, ready: (Int) -> Unit) {
        val mine = round
        val plain = try { reach.dial(host, port) } catch (e: Throwable) { throw lineTrouble(e, online()) }
        val name = servername?.takeIf { it.isNotBlank() } ?: host
        val socket = if (!secure) plain else try { reach.secure(plain, name, port) } catch (e: Throwable) { quietly { plain.close() }; throw lineTrouble(e, handshake = true) }
        if (mine != round) { quietly { socket.close() }; throw LineTrouble("ECONNRESET") } // the page that asked is gone
        val line = Line(numbers(), socket, port)
        lines[line.n] = line
        ready(line.n)
        line.start()
    }
    /** `done(null)` after the handshake, `done(error)` when it failed. Never blocks. */
    fun startTls(n: Int, servername: String, done: (LineTrouble?) -> Unit) { lines[n]?.upgrade(servername, done) ?: done(LineTrouble("EPIPE")) }
    fun write(n: Int, data: ByteArray) { lines[n]?.send(data) }
    fun end(n: Int) { lines[n]?.finish() }
    fun destroy(n: Int) { lines[n]?.close() }
    fun hold(n: Int, yes: Boolean) { lines[n]?.window?.hold(yes) }
    fun seen(n: Int, bytes: Long) { lines[n]?.window?.seen(bytes) }
    fun closeAll() { round++; lines.values.toList().forEach { it.close() } }
    val count get() = lines.size

    private class Upgrade(val name: String, val done: (LineTrouble?) -> Unit)
    private object End

    private inner class Line(val n: Int, @Volatile var socket: Socket, val port: Int) {
        val window = Window()
        private val queue = LinkedBlockingQueue<Any>()
        private val turn = ReentrantLock(); private val turned = turn.newCondition()
        @Volatile private var input: InputStream = socket.getInputStream()
        @Volatile private var output: OutputStream = socket.getOutputStream()
        @Volatile private var wanted: Upgrade? = null
        @Volatile private var closed = false // by the engine or by an error: nothing more is told
        @Volatile private var ended = false // our side sends nothing more
        private var secured = false

        fun start() {
            // A plain line is read in short turns, so its thread has let go of the socket when STARTTLS begins. That lasts for a few lines of text only.
            if (socket !is SSLSocket) socket.soTimeout = 100
            threads.execute(::read); threads.execute(::write)
        }
        fun send(data: ByteArray) { if (!closed && !ended) queue.put(data) }
        fun finish() { if (!ended) { ended = true; queue.put(End) } }
        fun upgrade(name: String, done: (LineTrouble?) -> Unit) { if (closed || ended || socket is SSLSocket) done(LineTrouble("EPIPE")) else queue.put(Upgrade(name, done)) }
        fun close() {
            if (closed) return
            closed = true; lines.remove(n); window.close(); queue.put(End)
            turn.withLock { turned.signalAll() }
            val s = socket
            threads.execute { quietly { s.close() } } // closing TLS says goodbye to the server first, which may take a moment
        }
        private fun fail(e: Throwable) {
            if (closed) return
            val code = lineTrouble(e, online()).code
            close()
            out.text(event("socket-error", mapOf("socket" to n, "code" to code, "message" to code)))
        }

        private fun read() {
            val buffer = ByteArray(PIECE)
            try {
                while (window.await { wanted != null }) {
                    wanted?.let { u ->
                        // Anything that came in plain text after the server's OK is passed on; the engine then drops the line.
                        while (input.available() > 0) { val got = input.read(buffer); if (got > 0) pass(buffer, got) else break }
                        wanted = null
                        try {
                            val s = reach.secure(socket, u.name, port)
                            socket = s; input = s.inputStream; output = s.outputStream
                        } catch (e: Throwable) { close(); u.done(lineTrouble(e, handshake = true)); return }
                        u.done(null)
                        turn.withLock { secured = true; turned.signalAll() }
                    }
                    val got = try { input.read(buffer) } catch (_: SocketTimeoutException) { 0 }
                    if (got > 0) pass(buffer, got)
                    if (got < 0) { if (!closed) { out.text(event("socket-end", mapOf("socket" to n))); if (ended) close() else finish() }; return }
                }
            } catch (e: Throwable) { fail(e) }
        }
        private fun pass(buffer: ByteArray, got: Int) { window.add(got); out.bytes(n, 0, buffer, got) }

        private fun write() {
            try {
                while (true) when (val x = queue.take()) {
                    is ByteArray -> { output.write(x); output.flush(); out.text(event("sent", mapOf("socket" to n, "bytes" to x.size))) }
                    is Upgrade -> { wanted = x; window.nudge(); turn.withLock { while (!secured && !closed) turned.await() } }
                    End -> {
                        if (!closed) quietly { socket.shutdownOutput() }
                        // The server usually closes now, and the reading thread sees that. If it does not, half a minute is enough.
                        val until = System.nanoTime() + 30_000_000_000
                        turn.withLock { while (!closed && System.nanoTime() < until) turned.await(1, TimeUnit.SECONDS) }
                        close()
                        return
                    }
                }
            } catch (e: Throwable) { if (ended) close() else fail(e) }
        }
    }
}
