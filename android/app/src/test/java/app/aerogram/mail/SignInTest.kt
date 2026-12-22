package app.aerogram.mail

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.work.testing.WorkManagerTestInitHelper
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.time.Duration

/** Signing in in the browser: who gets the answer, also when Android has stopped the app or a part of it, and how the wait ends. */
@RunWith(RobolectricTestRunner::class)
@Config(application = App::class)
class SignInTest {
    private val app get() = ApplicationProvider.getApplicationContext<App>()
    private class Screen : Face { override fun post(text: String) = Unit; override fun reload() = Unit; override fun broken(words: String) = Unit }
    /** One life of the app's process: an engine with pages of paper, and what it was told. */
    private inner class Life {
        val pages = mutableListOf<Ears>(); val heard = mutableListOf<JSONObject>(); val answers = mutableListOf<String>(); val screen = Screen()
        val engine: Engine = Engine(app, { null }) { ears -> pages += ears; object : Sheet {
            override fun load() = Unit
            override fun post(text: String) { heard += JSONObject(text) }
            override fun post(bytes: ByteArray) = Unit
            override fun close() = Unit
        } }
        val signIn = SignIn(app) { engine }
        /** The interface speaks, and the engine's page is there. */
        fun open(link: Any): Life {
            val before = words(); engine.attach(screen); engine.fromFace(link, "{}"); pages.last().text("""{"id":1,"name":"hello","args":[]}"""); wait { words() > before }; return this
        }
        private fun words() = heard.count { it.optString("event") == "ui" }
        fun ask(redirect: String = BACK): Life { signIn.start(Robolectric.buildActivity(Activity::class.java).get(), "https://login.example/?state=s1", redirect) { url, e -> answers += (e as? Trouble)?.code ?: url.toString() }; signIn.paused(); return this }
        fun told() = heard.filter { it.optString("event") == "signed-in" }.map { it.getJSONObject("data").getString("url") }
    }
    private fun wait(test: () -> Boolean) = until("the page") { shadowOf(Looper.getMainLooper()).idle(); test() }
    private fun pass(ms: Long) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))
    private fun rest() { repeat(5) { shadowOf(Looper.getMainLooper()).idle(); Thread.sleep(10) } }
    private fun age(ms: Long) = app.prefs.edit().putLong("sign-in-since", System.currentTimeMillis() - ms).commit()
    private fun tabs() = shadowOf(app.packageManager).run {
        val page = ComponentName("org.browser.example", "Page"); val tabs = ComponentName("org.browser.example", "Tabs")
        addActivityIfNotPresent(page); addIntentFilterForActivity(page, IntentFilter(Intent.ACTION_VIEW).apply { addDataScheme("http"); addCategory(Intent.CATEGORY_DEFAULT) })
        addServiceIfNotPresent(tabs); addIntentFilterForService(tabs, IntentFilter("android.support.customtabs.action.CustomTabsService"))
    }
    private companion object { const val BACK = "app.aerogram.mail:/oauth/yahoo"; const val YES = "$BACK?code=secret-code&state=s1"; const val FORGED = "$BACK?code=secret-other&state=s2" }
    @Before fun start() = WorkManagerTestInitHelper.initializeTestWorkManager(app)

    @Test fun `the app that asked gets the answer, once`() {
        val a = Life().open("page").ask(); a.signIn.returned(Uri.parse(YES)); a.signIn.returned(Uri.parse(YES)); a.signIn.resumed(); pass(120_000)
        assertEquals(listOf(YES), a.answers); assertEquals(emptyList<String>(), a.told())
    }
    @Test fun `Android had stopped the app - the new engine gets the address once the interface has spoken`() {
        Life().open("page").ask()
        val b = Life(); b.signIn.returned(Uri.parse(YES)); b.signIn.resumed(); rest(); assertTrue("the interface comes first", b.heard.isEmpty())
        b.open("new page"); wait { b.told().isNotEmpty() }; assertEquals(listOf(YES), b.told()); assertEquals(listOf("ui-open", "ui", "signed-in"), b.heard.filter { it.has("event") }.map { it.getString("event") })
    }
    @Test fun `a forged address does not take the place of the right one`() {
        Life().open("page").ask(); val b = Life().open("new page"); b.signIn.returned(Uri.parse(FORGED)); b.signIn.returned(Uri.parse(YES)); wait { b.told().size == 2 }; assertEquals(listOf(FORGED, YES), b.told())
    }
    @Test fun `the engine's page was stopped, the app was not`() {
        val a = Life().open("page").ask(); a.pages.last().gone(false); pass(1000); a.signIn.returned(Uri.parse(YES)); a.open("next page"); wait { a.told().isNotEmpty() }
        assertEquals(listOf(YES), a.told()); assertEquals("no answer to a page that is gone", emptyList<String>(), a.answers); pass(700_000); assertEquals(emptyList<String>(), a.answers)
    }
    @Test fun `the screen was closed, the engine was not`() {
        val a = Life().open("page").ask(); a.engine.detach(a.screen); a.signIn.returned(Uri.parse(YES)); a.engine.attach(Screen()); a.engine.fromFace("next page", "{}"); wait { a.told().isNotEmpty() }
        assertEquals(listOf(YES), a.told()); assertEquals(emptyList<String>(), a.answers)
    }
    @Test fun `the interface's page was stopped, the engine was not`() {
        val a = Life().open("page").ask(); a.engine.quiet(a.screen); a.signIn.returned(Uri.parse(YES)); rest(); assertEquals(emptyList<String>(), a.told() + a.answers)
        a.engine.fromFace("next page", "{}"); wait { a.told().isNotEmpty() }; assertEquals("ui-closed", a.heard.first { it.optString("event") !in setOf("ui-open", "ui", "") }.getString("event"))
    }
    @Test fun `what nobody asked for, another address, and one after an hour are not passed on`() {
        val b = Life().open("page"); b.signIn.returned(Uri.parse(YES)); b.ask("app.aerogram.mail:/oauth/aol"); b.signIn.returned(Uri.parse(YES)); val c = Life().open("page 2"); c.signIn.returned(Uri.parse(YES))
        Life().ask(); age(3_700_000); c.signIn.returned(Uri.parse(YES)); rest(); assertEquals(emptyList<String>(), b.answers + b.told() + c.told())
        val log = File(app.private, "log.txt"); until("the log") { log.exists() && "nobody asked for" in log.readText() }; assertFalse("secret-" in log.readText())
        age(700_000); c.signIn.returned(Uri.parse(YES)); wait { c.told().size == 1 } // somewhat late: the engine says so in words
    }
    @Test fun `closing the page without signing in ends the wait after a moment`() {
        tabs(); val a = Life().open("page").ask(); a.signIn.resumed(); pass(1000); assertEquals(emptyList<String>(), a.answers); pass(1000); assertEquals(listOf("cancelled"), a.answers)
        a.signIn.returned(Uri.parse(YES)); rest(); assertEquals("what comes later is not used", listOf("cancelled"), a.answers + a.told())
        a.ask(); a.signIn.resumed(); pass(1000); a.signIn.returned(Uri.parse(YES)); pass(5000); assertEquals("the answer came just after the app", listOf("cancelled", YES), a.answers)
    }
    @Test fun `in a whole browser the person may come back for a look`() {
        val a = Life().open("page").ask(); a.signIn.resumed(); pass(50_000); a.signIn.paused(); pass(50_000); assertEquals(emptyList<String>(), a.answers)
        a.signIn.resumed(); pass(59_000); assertEquals(emptyList<String>(), a.answers); pass(2000); assertEquals(listOf("cancelled"), a.answers)
    }
    @Test fun `cancelling, starting again and ten minutes end the wait`() {
        val a = Life().open("page").ask(); a.signIn.cancel(); assertEquals(listOf("cancelled"), a.answers); a.ask(); a.ask(); assertEquals(2, a.answers.size); pass(601_000); assertEquals(listOf("cancelled", "cancelled", "timeout"), a.answers)
        a.signIn.returned(Uri.parse(YES)); rest(); assertEquals(3, a.answers.size + a.told().size)
    }
}
