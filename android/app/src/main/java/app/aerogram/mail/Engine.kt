package app.aerogram.mail

import android.annotation.SuppressLint
import android.net.Uri
import android.os.SystemClock
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLContext

/** The page people see, as the engine's holder knows it. */
interface Face { fun post(text: String); fun reload(); fun broken(words: String) }

/**
 * The one place that owns the engine page and the database, for the whole process. Never two at once.
 * It is made when the interface opens or when background work begins, and lives on while there is an interface.
 * Main thread only, except `tell`.
 */
class Engine(private val app: App) {
    private var page: Page? = null
    private var face: Face? = null
    private var faceLink: Any? = null
    private var faceNumber = 0
    private val early = ArrayDeque<Pair<String, Any?>>() // for an engine that is not there yet
    private val late = ArrayDeque<Pair<String, Any?>>() // for an interface that has not spoken yet
    private val falls = ArrayDeque<Long>()
    private val oneRun = Mutex()
    private val numbers = AtomicInteger()

    // --- the interface ---------------------------------------------------------------------------------
    fun attach(f: Face) { face = f; page?.background = false; ensure() }
    fun detach(f: Face) { if (face === f) { face = null; if (faceLink != null) send("ui-closed"); faceLink = null } }
    /** Text from the interface. A new `link` is a page that was just loaded: its numbers start again. */
    fun fromFace(link: Any, text: String) {
        val fresh = link !== faceLink
        if (fresh) { faceLink = link; faceNumber++; send("ui-open", mapOf("page" to faceNumber)) }
        send("ui", text)
        if (fresh) while (late.isNotEmpty()) late.removeFirst().let { (name, data) -> send(name, data) }
    }
    /** `open`, `compose`, `signed-in`: nothing of it is lost when the app has only just been started. */
    fun forFace(name: String, data: Any?) { if (faceLink != null) send(name, data) else late.addLast(name to data) }

    /** News that only matters to an engine that runs. Any thread. */
    fun tell(name: String, data: Any? = null) { app.main.post { page?.takeIf { it.ready && !it.stopping }?.text(event(name, data)) } }

    private fun send(name: String, data: Any? = null) {
        val p = page
        if (p != null && p.ready && !p.stopping) p.text(event(name, data)) else { early.addLast(name to data); ensure() }
    }

    // --- its life ----------------------------------------------------------------------------------------
    private fun ensure(background: Boolean = false): Page? {
        page?.let { return it }
        if (Pages.problem(app) != null) return null
        return try { Page(background).also { page = it; it.load() } } catch (e: RuntimeException) { app.log("error", "engine page: ${e.javaClass.simpleName}"); null }
    }
    private fun gone(p: Page, crashed: Boolean) {
        app.log("error", "engine page stopped (${if (crashed) "crash" else "memory"})")
        p.close()
        if (page !== p) return
        page = null; early.clear(); faceLink = null
        p.finished?.complete(false)
        val now = SystemClock.elapsedRealtime()
        falls.addLast(now); while (falls.isNotEmpty() && falls.first() < now - 60_000) falls.removeFirst()
        val f = face ?: return
        if (falls.size > 3) return f.broken("The mail engine keeps stopping. Please close Aerogram and open it again. Your mail is safe.")
        app.main.postDelayed({ if (face === f) { ensure(); f.reload() } }, 300L * falls.size)
    }

    /**
     * One pass in the background. `events` go to the engine first (a button in a notification). False when it did not get to the end.
     * Runs wait for each other; an engine that serves the interface does the work and stays.
     */
    suspend fun run(reason: String, events: List<Pair<String, Any?>> = emptyList()): Boolean = oneRun.withLock {
        withContext(Dispatchers.Main.immediate) {
            val p = ensure(background = true) ?: return@withContext false
            val finished = CompletableDeferred<Boolean>()
            p.finished = finished
            events.forEach { (name, data) -> send(name, data) }
            send("run", mapOf("background" to true, "reason" to reason))
            var whole: Boolean? = null
            try { whole = withTimeoutOrNull(9 * 60_000L) { finished.await() } } finally {
                withContext(NonCancellable) {
                    if (whole == null && page === p) { // out of time, or Android wants the phone back
                        if (p.background) { if (p.ready) p.text(event("stop")); p.stopping = true }
                        withTimeoutOrNull(5_000) { finished.await() }
                    }
                    p.finished = null
                    if (page === p && (p.background || p.stopping)) { page = null; p.close(); if (face != null || early.isNotEmpty()) ensure() }
                }
            }
            whole == true
        }
    }

    // --- the page ------------------------------------------------------------------------------------------
    private inner class Page(var background: Boolean) : Out {
        var ready = false
        var stopping = false
        var finished: CompletableDeferred<Boolean>? = null
        private val view = WebView(app)
        private var proxy: JavaScriptReplyProxy? = null
        private var closed = false
        private val order = Executors.newSingleThreadExecutor { Thread(it, "bridge") }
        private val lines = Lines(this, app.threads, numbers::incrementAndGet, { SSLContext.getDefault().socketFactory }, app.http.hostnameVerifier, { app.online })
        private val transfers = Transfers(this, app.threads, numbers::incrementAndGet)
        private val bridge = Bridge(
            this, PhoneJobs(app), app.threads, app.dbThread, app.keyThread, app.database, app.secrets, app.store, app.web, Dns(), lines, transfers, { background },
            ready = { app.main.post { ready = true; if (!stopping) while (early.isNotEmpty()) early.removeFirst().let { (name, data) -> text(event(name, data)) } } },
            ui = { text, number -> app.main.post { if (number == faceNumber && faceLink != null) face?.post(text) } },
            done = { app.main.post { finished?.complete(true) } },
        )

        override fun text(text: String) { app.main.post { if (!closed) proxy?.postMessage(text) } }
        @SuppressLint("RequiresFeature") // Pages.problem asked for it
        override fun bytes(number: Int, kind: Int, data: ByteArray, length: Int) { val f = frame(number, kind, data, length); app.main.post { if (!closed) proxy?.postMessage(f) } }

        @SuppressLint("RequiresFeature")
        fun load() {
            Pages.closeNetwork(app)
            Pages.set(view, Pages.ENGINE, "engine", "engine") { onGone = { _, crashed -> gone(this@Page, crashed) } }
            // Not on the screen, but not to be put to sleep or thrown away first either.
            view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            view.webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(m: ConsoleMessage): Boolean { if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR || BuildConfig.DEBUG) app.log(if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) "error" else "debug", "engine page: ${m.message().take(500)} (${m.lineNumber()})"); return true }
            }
            WebViewCompat.addWebMessageListener(view, "AerogramHost", setOf(Pages.ENGINE)) { _, message, origin: Uri, mainFrame, reply ->
                if (!mainFrame || origin.toString() != Pages.ENGINE || closed) return@addWebMessageListener
                proxy = reply
                if (message.type == WebMessageCompat.TYPE_ARRAY_BUFFER) { val b = message.arrayBuffer; order.execute { bridge.frame(b) } }
                else { val t = message.data ?: return@addWebMessageListener; order.execute { try { bridge.text(t) } catch (e: Exception) { app.log("error", "bridge: ${e.javaClass.simpleName}") } } }
            }
            view.loadUrl("${Pages.ENGINE}/engine.html")
        }
        fun close() {
            if (closed) return
            closed = true; proxy = null
            lines.closeAll(); transfers.closeAll(); order.shutdown()
            view.stopLoading(); view.destroy()
        }
    }
}
