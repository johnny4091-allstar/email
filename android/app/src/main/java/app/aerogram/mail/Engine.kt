package app.aerogram.mail

import android.annotation.SuppressLint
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
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLContext

/** How a background run ended: everything done; cut short by time, Android or a crash; or the page did not get going at all. */
enum class Ran { WHOLE, CUT, NO_PAGE }

/** The page people see, as the engine's holder knows it. */
interface Face { fun post(text: String); fun reload(); fun broken(words: String) }

/** A hidden page. What it says goes to `heard`; `gone` when Android or a crash has ended it. Main thread only. */
interface Sheet { fun load(); fun post(text: String); fun post(bytes: ByteArray); fun close() }
class Ears(val text: (String) -> Unit, val bytes: (ByteArray) -> Unit, val gone: (crashed: Boolean) -> Unit)

/**
 * The one place that owns the engine page and the database, for the whole process. Never two at once.
 * It is made when the interface opens or when background work begins, and lives on while there is an interface.
 * Main thread only, except `tell`.
 */
class Engine(private val app: App, private val problem: () -> String? = { Pages.problem(app) }, private val sheet: (Ears) -> Sheet = { WebSheet(app, it) }) {
    private var page: Page? = null
    private var face: Face? = null
    private var faceLink: Any? = null
    private var faceNumber = 0
    private val early = ArrayDeque<Pair<String, Any?>>() // for an engine that is not there yet
    private val late = ArrayDeque<Pair<String, Any?>>() // for an interface that has not spoken yet
    private val falls = ArrayDeque<Long>()
    private val oneRun = Mutex()
    private val numbers = AtomicInteger()
    private companion object { const val HELLO = 25_000L } // docs/ANDROID-BRIDGE.md: later than this the page is not going to start

    // --- the interface ---------------------------------------------------------------------------------
    fun attach(f: Face) { face = f; page?.background = false; ensure() }
    fun detach(f: Face) { if (face === f) { quiet(f); face = null } }
    /** The interface's page is gone, its screen stays and loads a new one. */
    fun quiet(f: Face) { if (face === f && faceLink != null) { send("ui-closed"); faceLink = null } }
    /** The two pages that talk now, or null. What one pair began, the next one knows nothing about. */
    fun pair(): Any? = page?.let { p -> faceLink?.let { p to it } }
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
        if (problem() != null) return null
        return try { Page(background && face == null).also { page = it; it.start() } } catch (e: RuntimeException) { app.log("error", "engine page: ${e.javaClass.simpleName}"); null }
    }
    private fun gone(p: Page, crashed: Boolean) {
        app.log("error", "engine page stopped (${if (crashed) "crash" else "memory"})")
        p.close()
        if (page !== p) return
        page = null; faceLink = null
        // What the person asked for waits for the next page. All else starts anew there; a button in a notification comes again through WorkManager.
        late.addAll(0, early.filter { it.first in setOf("open", "compose", "signed-in") }); early.clear()
        p.finished?.complete(null)
        val now = SystemClock.elapsedRealtime()
        falls.addLast(now); while (falls.isNotEmpty() && falls.first() < now - 60_000) falls.removeFirst()
        val f = face ?: return
        if (falls.size > 3) return f.broken("The mail engine keeps stopping. Please close Aerogram and open it again. Your mail is safe.")
        app.main.postDelayed({ if (face === f) { ensure(); f.reload() } }, 300L * falls.size)
    }

    /**
     * One pass in the background. `events` go to the engine first (a button in a notification).
     * Runs wait for each other; an engine that serves the interface does the work and stays. A page that dies gets a second chance:
     * what it had done of `events` it knows by their key.
     */
    suspend fun run(reason: String, events: List<Pair<String, Any?>> = emptyList()): Ran = oneRun.withLock {
        withContext(Dispatchers.Main.immediate) {
            val alone = face == null
            val ran = once(reason, events) ?: once(reason, events) ?: Ran.NO_PAGE
            if (ran == Ran.NO_PAGE) app.log("warn", "engine page: does not run in the background")
            if (alone) Background.page(app, ran != Ran.NO_PAGE)
            ran
        }
    }
    /** Null when the page died. */
    private suspend fun once(reason: String, events: List<Pair<String, Any?>>): Ran? = coroutineScope {
        val p = ensure(background = true) ?: return@coroutineScope Ran.NO_PAGE
        val finished = CompletableDeferred<Ran?>()
        p.finished = finished
        events.forEach { (name, data) -> send(name, data) }
        send("run", mapOf("background" to true, "reason" to reason))
        val watch = launch { delay(HELLO); if (p.background && !p.ready) finished.complete(Ran.NO_PAGE) }
        var ran: Ran? = Ran.CUT; var ended = false
        try { withTimeoutOrNull(9 * 60_000L) { ran = finished.await(); ended = true } } finally {
            watch.cancel()
            withContext(NonCancellable) {
                if (!ended && page === p) { // out of time, or Android wants the phone back
                    if (p.background) { if (p.ready) p.text(event("stop")); p.stopping = true }
                    if (p.ready) withTimeoutOrNull(5_000) { finished.await() }
                }
                p.finished = null
                if (page === p && (p.background || p.stopping)) {
                    page = null; p.close()
                    early.removeAll { it.first == "run" || it.first == "notification" } // WorkManager brings them again; they must not start a page nobody waits for
                    if (face != null || early.isNotEmpty()) ensure()
                }
            }
        }
        ran
    }

    // --- the page ------------------------------------------------------------------------------------------
    private inner class Page(var background: Boolean) : Out {
        var ready = false
        var stopping = false
        var finished: CompletableDeferred<Ran?>? = null // null: the page died
        private var closed = false
        private val order = Executors.newSingleThreadExecutor { Thread(it, "bridge") }
        private val lines = Lines(this, app.threads, numbers::incrementAndGet, { SSLContext.getDefault().socketFactory }, app.http.hostnameVerifier, { app.connected() })
        private val transfers = Transfers(this, app.threads, numbers::incrementAndGet)
        private val bridge = Bridge(
            this, PhoneJobs(app), app.threads, app.dbThread, app.keyThread, app.database, app.secrets, app.store, app.web, Dns(), lines, transfers, app.updater, { background },
            ready = { told -> app.main.post { ready = true; if (!stopping) { app.connected().let { if (it != told) text(event(if (it) "online" else "offline")) }; while (early.isNotEmpty()) early.removeFirst().let { (name, data) -> text(event(name, data)) } } } }, // the network may have come or gone since the page's first question, and `tell` was not heard yet
            ui = { text, number -> app.main.post { if (number == faceNumber && faceLink != null) face?.post(text) } },
            done = { app.main.post { finished?.complete(Ran.WHOLE) } },
        )

        private val view = sheet(Ears(
            text = { t -> if (!closed) order.execute { try { bridge.text(t) } catch (e: Exception) { app.log("error", "bridge: ${e.javaClass.simpleName}") } } },
            bytes = { b -> if (!closed) order.execute { bridge.frame(b) } },
            gone = { crashed -> gone(this, crashed) },
        ))
        fun start() = view.load()

        override fun text(text: String) { app.main.post { if (!closed) view.post(text) } }
        override fun bytes(number: Int, kind: Int, data: ByteArray, length: Int) { val f = frame(number, kind, data, length); app.main.post { if (!closed) view.post(f) } }

        fun close() {
            if (closed) return
            closed = true
            lines.closeAll(); transfers.closeAll(); order.shutdown(); view.close()
        }
    }
}

/** The hidden WebView itself. It never sees a window, so it is neither put to sleep nor slowed down. */
@SuppressLint("RequiresFeature") // Pages.problem asked for it
private class WebSheet(private val app: App, private val ears: Ears) : Sheet {
    private val view = WebView(app)
    private var page: JavaScriptReplyProxy? = null

    override fun load() {
        Pages.closeNetwork(app)
        Pages.set(view, Pages.ENGINE, "engine", "engine") { onGone = { _, crashed -> ears.gone(crashed) } }
        view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false) // not on the screen, but not to be thrown away first either
        view.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                val error = m.messageLevel() == ConsoleMessage.MessageLevel.ERROR
                if (error || BuildConfig.DEBUG) app.log(if (error) "error" else "debug", "engine page: ${m.message().take(500)} (${m.lineNumber()})")
                return true
            }
        }
        WebViewCompat.addWebMessageListener(view, "AerogramHost", setOf(Pages.ENGINE)) { _, message, origin, mainFrame, reply ->
            if (!mainFrame || origin.toString() != Pages.ENGINE) return@addWebMessageListener
            page = reply
            if (message.type == WebMessageCompat.TYPE_ARRAY_BUFFER) ears.bytes(message.arrayBuffer) else message.data?.let(ears.text)
        }
        view.loadUrl("${Pages.ENGINE}/engine.html")
    }
    override fun post(text: String) { page?.postMessage(text) }
    override fun post(bytes: ByteArray) { page?.postMessage(bytes) }
    override fun close() { page = null; view.stopLoading(); view.destroy() }
}
