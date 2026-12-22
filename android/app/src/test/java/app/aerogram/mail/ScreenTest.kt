package app.aerogram.mail

import android.content.Intent
import android.net.Uri
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.work.testing.WorkManagerTestInitHelper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowAlertDialog

/** The screens as far as they go without a WebView: this computer has none, which is a case of its own. */
@RunWith(RobolectricTestRunner::class)
@Config(application = App::class)
class ScreenTest {
    private val app get() = ApplicationProvider.getApplicationContext<App>()
    @Before fun start() = WorkManagerTestInitHelper.initializeTestWorkManager(app)

    @Test fun `a phone without WebView gets an explanation instead of a crash`() {
        val c = Robolectric.buildActivity(MainActivity::class.java).setup(); shadowOf(Looper.getMainLooper()).idle()
        val words = shadowOf(ShadowAlertDialog.getLatestAlertDialog()).message.toString(); assertTrue(words, "Android System WebView" in words)
        c.recreate(); c.pause().stop().destroy()
    }
    private fun through(i: Intent): Intent { val d = Robolectric.buildActivity(Door::class.java, i).create().get(); assertTrue(d.isFinishing); return shadowOf(d).nextStartedActivity }
    @Test fun `links and shares reach the one screen`() {
        val m = through(Intent(Intent.ACTION_VIEW, Uri.parse("mailto:a@example.com?subject=Hi"))); assertEquals(MainActivity::class.java.name, m.component!!.className); assertEquals(Door.ACTION, m.action)
        @Suppress("DEPRECATION") val f = Share.fields(m.getParcelableExtra(Intent.EXTRA_INTENT)!!); assertEquals(listOf("a@example.com"), f["to"]); assertEquals("Hi", f["subject"])
        val photo = Uri.parse("content://photos/1"); val s = through(Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, photo))
        assertEquals(photo, s.clipData!!.getItemAt(0).uri); assertTrue(s.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0)
        assertNull(through(Intent("something.else")).action); assertNull(through(Intent(Intent.ACTION_VIEW, Uri.parse("app.aerogram.mail:/oauth/x?code=1"))).action)
    }
    @Test fun `links go to the browser only`() {
        val c = Robolectric.buildActivity(MainActivity::class.java).setup(); val seen = shadowOf(c.get()); app.screen = c.get()
        for (u in listOf("javascript:alert(1)", "file:///etc/hosts", "content://x/y", "intent://x#Intent;end", "app.aerogram.mail:/x", "")) { PhoneJobs.browse(app, u); assertNull(u, seen.nextStartedActivity) }
        PhoneJobs.browse(app, "HTTPS://example.com/a?b=c"); val i = seen.nextStartedActivity; assertEquals("https", i.data!!.scheme); assertEquals(setOf(Intent.CATEGORY_BROWSABLE), i.categories)
        PhoneJobs.browse(app, "tel:+431234"); assertEquals(Intent.ACTION_DIAL, seen.nextStartedActivity.action)
    }
    @Test fun `the widget draws what it is given`() {
        val list = listOf(Widget.Companion.Item("m1", "a1", true, "Jane", "Lunch?", System.currentTimeMillis()), Widget.Companion.Item("m2", "a1", false, "Bob", "", 0))
        val v = Widget.views(app, 3, list, 180).apply(app, android.widget.FrameLayout(app)); fun text(id: Int, at: android.view.View = v) = at.findViewById<android.widget.TextView>(id).text.toString()
        assertEquals("3 unread", text(R.id.count)); assertEquals("Jane", text(R.id.from, v.findViewById(R.id.row1))); assertEquals("(no subject)", text(R.id.subject, v.findViewById(R.id.row2)))
        assertEquals(android.view.View.GONE, v.findViewById<android.view.View>(R.id.row3).visibility); assertNotNull(v.findViewById(R.id.write))
        val small = Widget.views(app, 0, list, 60).apply(app, android.widget.FrameLayout(app)); assertEquals("No unread mail", text(R.id.count, small)); assertEquals(android.view.View.GONE, small.findViewById<android.view.View>(R.id.row1).visibility)
    }
}
