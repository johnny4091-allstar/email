package app.aerogram.mail

import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.work.testing.WorkManagerTestInitHelper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration

/** The life of the engine page, with a page made of paper: one at a time, nothing lost, nothing left behind. */
@RunWith(RobolectricTestRunner::class)
@Config(application = App::class)
class HolderTest {
    private val app get() = ApplicationProvider.getApplicationContext<App>()
    private val sheets = mutableListOf<Paper>()
    private inner class Paper(val ears: Ears) : Sheet {
        val heard = mutableListOf<JSONObject>(); var closed = false; var answersStop = true
        override fun load() = Unit
        override fun post(text: String) { heard += JSONObject(text); if (answersStop && event("stop")) say("done") }
        override fun post(bytes: ByteArray) = Unit
        override fun close() { closed = true }
        fun say(name: String, vararg args: Any?) = ears.text(json(mapOf("name" to name, "args" to args.toList())))
        fun hello(): JSONObject { ears.text("""{"id":1,"name":"hello","args":[]}"""); wait { heard.any { it.optInt("id") == 1 } }; return heard.first { it.optInt("id") == 1 }.getJSONObject("result") }
        fun events() = heard.filter { it.has("event") }.map { it.getString("event") }
        fun event(name: String) = name in events()
    }
    private class Screen : Face { val texts = mutableListOf<String>(); var reloads = 0; var words = ""; override fun post(text: String) { texts += text }; override fun reload() { reloads++ }; override fun broken(words: String) { this.words = words } }
    private val engine by lazy { Engine(app, { null }) { Paper(it).also(sheets::add) } }
    private val screen = Screen()
    private fun wait(test: () -> Boolean) = until("the page") { shadowOf(Looper.getMainLooper()).idle(); test() }
    private fun rest() { repeat(5) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(10) } }
    private fun run(reason: String = "mail", vararg events: Pair<String, Any?>): Deferred<Ran> = CoroutineScope(Dispatchers.Default).async { engine.run(reason, events.toList()) }.also { rest() }
    private fun result(job: Deferred<Ran>): Ran { wait { job.isCompleted }; @Suppress("OPT_IN_USAGE") return job.getCompleted() }
    @Before fun start() = WorkManagerTestInitHelper.initializeTestWorkManager(app)

    @Test fun `a background run makes a page, waits for done and leaves nothing`() {
        val job = run("notification", "notification" to mapOf("action" to "archive")); assertEquals(1, sheets.size); val p = sheets[0]
        assertTrue(p.heard.isEmpty()); assertTrue(p.hello().getBoolean("background")); wait { p.event("run") }
        assertEquals(listOf("notification", "run"), p.events()); assertEquals("notification", p.heard.last().getJSONObject("data").getString("reason"))
        assertFalse(job.isCompleted); p.say("done"); assertEquals(Ran.WHOLE, result(job)); assertTrue(p.closed)
    }
    @Test fun `a page that started while the network was away hears that it is back`() {
        val net = app.getSystemService(android.net.ConnectivityManager::class.java); val call = shadowOf(net).networkCallbacks.single(); val able = net.getNetworkCapabilities(net.activeNetwork!!)!!
        engine.attach(screen)
        // The page asks while there is no network. It comes back before the page has the answer, when nobody can tell it yet.
        sheets[0].ears.text("""{"id":1,"name":"hello","args":[]}"""); Thread.sleep(200)
        shadowOf(able).addCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
        call.onCapabilitiesChanged(net.activeNetwork!!, able); assertTrue(app.connected())
        wait { sheets[0].event("online") }
        assertFalse(sheets[0].heard.first { it.optInt("id") == 1 }.getJSONObject("result").getBoolean("online")); assertEquals(1, sheets[0].events().count { it == "online" })
    }
    @Test fun `runs wait for each other`() {
        val one = run(); val two = run("alarm"); assertEquals(1, sheets.size); sheets[0].hello(); wait { sheets[0].event("run") }; sheets[0].say("done"); assertEquals(Ran.WHOLE, result(one))
        wait { sheets.size == 2 }; sheets[1].hello(); wait { sheets[1].event("run") }; sheets[1].say("done"); assertEquals(Ran.WHOLE, result(two)); assertTrue(sheets.all { it.closed })
    }
    @Test fun `the interface talks to the engine, and only the page of now gets answers`() {
        engine.attach(screen); val p = sheets.single(); engine.forFace("compose", mapOf("to" to listOf("a@example.com")))
        engine.fromFace("page 1", """{"id":1}"""); assertFalse(p.hello().getBoolean("background")); wait { p.event("compose") }
        assertEquals(listOf("ui-open", "ui", "compose"), p.events()); assertEquals(1, p.heard[1].getJSONObject("data").getInt("page")); assertEquals("""{"id":1}""", p.heard[2].getString("data"))
        p.say("ui", "answer", 1); p.say("ui", "of an old page", 0); wait { screen.texts.isNotEmpty() }; rest(); assertEquals(listOf("answer"), screen.texts)
        engine.fromFace("page 2", """{"id":1}"""); wait { p.events().count { it == "ui-open" } == 2 }; p.say("ui", "too late", 1); p.say("ui", "new", 2); wait { screen.texts.size == 2 }; assertEquals("new", screen.texts.last())
        engine.detach(screen); wait { p.event("ui-closed") }; rest(); assertFalse("it stays for the next time", p.closed)
        engine.attach(Screen()); assertEquals(1, sheets.size)
    }
    @Test fun `a run with the interface open uses its engine`() {
        engine.attach(screen); val p = sheets.single(); p.hello(); val job = run("alarm"); wait { p.event("run") }; p.say("done"); assertEquals(Ran.WHOLE, result(job)); assertFalse(p.closed); assertEquals(1, sheets.size)
    }
    @Test fun `the interface opens during a run`() {
        val job = run(); val p = sheets.single(); assertTrue(p.hello().getBoolean("background")); wait { p.event("run") }
        engine.attach(screen); engine.fromFace("page", "{}"); wait { p.event("ui-open") }; p.say("done"); assertEquals(Ran.WHOLE, result(job)); assertFalse(p.closed); assertEquals(1, sheets.size)
    }
    @Test fun `Android ends a run early`() {
        val job = run(); val p = sheets.single(); p.hello(); wait { p.event("run") }
        job.cancel(); wait { p.event("stop") }; wait { p.closed }
        val again = run(); assertEquals(2, sheets.size); val q = sheets[1]; q.answersStop = false; q.hello(); wait { q.event("run") }; again.cancel(); wait { q.event("stop") }; assertFalse(q.closed)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(6)); wait { q.closed } // five seconds and no longer
    }
    @Test fun `the interface opens while a run is being stopped`() {
        val job = run(); val p = sheets.single(); p.answersStop = false; p.hello(); wait { p.event("run") }; job.cancel(); wait { p.event("stop") }
        engine.attach(screen); engine.fromFace("page", """{"id":7}"""); rest(); assertEquals("never two at once", 1, sheets.size); assertFalse(p.event("ui"))
        p.say("done"); wait { sheets.size == 2 }; assertTrue(p.closed); assertFalse(sheets[1].hello().getBoolean("background")); wait { sheets[1].event("ui") }; assertEquals(listOf("ui-open", "ui"), sheets[1].events())
    }
    @Test fun `a crash starts both pages again, but not for ever`() {
        engine.attach(screen); engine.forFace("open", mapOf("message" to "m1")); engine.fromFace("page", "{}"); sheets[0].ears.gone(true); assertTrue(sheets[0].closed)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(1)); assertEquals(2, sheets.size); assertEquals(1, screen.reloads)
        engine.fromFace("next page", "{}"); sheets[1].hello(); wait { sheets[1].event("open") }; assertEquals(listOf("ui-open", "ui", "open"), sheets[1].events())
        repeat(5) { if (screen.words.isEmpty()) { sheets.last().ears.gone(true); shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2)) } }
        assertTrue(screen.words.startsWith("The mail engine keeps stopping")); assertEquals(4, sheets.size)
    }
    @Test fun `a page that dies in the background gets a second chance`() {
        val job = run("notification", "notification" to mapOf("key" to "k1")); sheets[0].hello(); wait { sheets[0].event("run") }; sheets[0].ears.gone(true)
        wait { sheets.size == 2 }; assertTrue(sheets[0].closed); sheets[1].hello(); wait { sheets[1].event("run") }; assertEquals(listOf("notification", "run"), sheets[1].events()); sheets[1].say("done"); assertEquals(Ran.WHOLE, result(job))
        val again = run(); wait { sheets.size == 3 }; sheets[2].hello(); sheets[2].ears.gone(true); wait { sheets.size == 4 }; sheets[3].ears.gone(true); assertEquals(Ran.NO_PAGE, result(again)); rest(); assertEquals(4, sheets.size)
    }
    @Test fun `a page that never says hello is given up, and after three times the person hears of it`() {
        fun silent() { val n = sheets.size; val job = run(); assertEquals(n + 1, sheets.size); shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(24)); assertFalse(job.isCompleted)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2)); assertEquals(Ran.NO_PAGE, result(job)); assertTrue(sheets.last().closed); rest(); assertEquals("nothing starts by itself", n + 1, sheets.size) }
        silent(); silent(); assertEquals("saving", Background.freedom(app)); silent(); assertEquals("blocked", Background.freedom(app))
        val job = run(); sheets.last().hello(); wait { sheets.last().event("run") }; sheets.last().say("done"); assertEquals(Ran.WHOLE, result(job)); assertEquals("saving", Background.freedom(app))
    }
    @Test fun `a run that ends before hello leaves no page behind`() { val job = run("notification", "notification" to mapOf("key" to "k")); job.cancel(); wait { sheets[0].closed }; rest(); assertEquals(1, sheets.size); assertFalse(sheets[0].event("stop")) }
}
