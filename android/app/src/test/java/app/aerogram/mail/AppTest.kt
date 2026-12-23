package app.aerogram.mail

import android.Manifest
import android.app.AlarmManager
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.RemoteInput
import androidx.test.core.app.ApplicationProvider
import androidx.work.WorkManager
import androidx.work.testing.WorkManagerTestInitHelper
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** Notifications, alarms and background plans of the whole app. */
@RunWith(RobolectricTestRunner::class)
@Config(application = App::class)
class AppTest {
    private val app get() = ApplicationProvider.getApplicationContext<App>()
    private val manager get() = app.getSystemService(NotificationManager::class.java)
    @Before fun start() {
        WorkManagerTestInitHelper.initializeTestWorkManager(app)
        shadowOf(app as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        app.dbThread.submit { app.database.run(JSONArray(json(listOf("CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, pos INTEGER, json TEXT)", "DELETE FROM accounts", """INSERT INTO accounts VALUES ('a1', 0, '{"email":"me@example.com","label":"Work"}')""").map { mapOf("sql" to it) }))) }.get()
    }
    private fun settle() { repeat(5) { app.threads.submit { }.get(); Thread.sleep(20); shadowOf(Looper.getMainLooper()).idle() } }
    private fun mail(id: String, message: String = "m-$id", actions: String = """[{"id":"archive","title":"Archive"},{"id":"read","title":"Mark as read"},{"id":"reply","title":"Reply"}]""") {
        app.notices.show(JSONObject("""{"id":"$id","title":"Jane","body":"Lunch?","account":"a1","message":"$message","actions":$actions}""")); settle()
    }
    private fun shown() = manager.activeNotifications.associate { it.tag to it.notification }

    @Test fun `each account has a channel, and those of removed accounts go`() {
        app.notices.prepare(); assertEquals("Work", manager.getNotificationChannel("mail/a1").name)
        app.dbThread.submit { app.database.run(JSONArray("""[{"sql":"UPDATE accounts SET id = 'a2'"}]""")) }.get()
        app.notices.prepare(); assertNull(manager.getNotificationChannel("mail/a1")); assertNotNull(manager.getNotificationChannel("mail/a2"))
    }
    @Test fun `new mail is grouped and says nothing on the lock screen`() {
        mail("n1"); mail("n2"); val all = shown(); val n = all["n1"]!!
        assertEquals(setOf("n1", "n2", "summary/a1"), all.keys); assertEquals("mail/a1", n.channelId); assertEquals("mail/a1", n.group); assertTrue(all["summary/a1"]!!.flags and Notification.FLAG_GROUP_SUMMARY != 0)
        assertEquals(Notification.VISIBILITY_PRIVATE, n.visibility); val open = n.publicVersion.extras.keySet().joinToString { "${n.publicVersion.extras.get(it)}" }; assertFalse(open, "Jane" in open || "Lunch" in open)
        assertEquals(listOf("Archive", "Mark as read", "Reply"), n.actions.map { it.title }); assertEquals(listOf(true, false, true), n.actions.map { it.isAuthenticationRequired }); assertNotNull(n.actions[2].remoteInputs)
        assertTrue(n.actions[0].actionIntent.isImmutable); assertFalse(n.actions[2].actionIntent.isImmutable); assertTrue(n.contentIntent.isImmutable)
        app.notices.dismiss("n1"); assertEquals(setOf("n2", "summary/a1"), shown().keys); app.notices.dismiss("n2"); assertEquals(emptySet<String>(), shown().keys)
    }
    @Test fun `never more than Android shows`() { repeat(30) { mail("n$it", actions = "[]") }; assertEquals(24, shown().keys.count { it.startsWith("n") }); assertTrue("n29" in shown()) }
    @Test fun `buttons of different messages stay apart`() {
        mail("n1"); mail("n2"); val a = shadowOf(shown()["n1"]!!.actions[0].actionIntent).savedIntent; val b = shadowOf(shown()["n2"]!!.actions[0].actionIntent).savedIntent
        assertEquals("m-n1", a.getStringExtra("message")); assertEquals("m-n2", b.getStringExtra("message")); assertEquals("archive", a.getStringExtra("action"))
    }
    @Test fun `a typed reply becomes work that is kept, an empty one does nothing`() {
        mail("n1"); val i = Intent(shadowOf(shown()["n1"]!!.actions[2].actionIntent).savedIntent)
        fun jobs() = WorkManager.getInstance(app).getWorkInfosByTag(Check::class.java.name).get().count { it.tags.none { t -> t == "x" } }
        val before = jobs()
        RemoteInput.addResultsToIntent(arrayOf(RemoteInput.Builder(Notices.REPLY).build()), i, android.os.Bundle().apply { putCharSequence(Notices.REPLY, "  ") }); NoticeButton().onReceive(app, i); assertEquals(before, jobs()); assertTrue("n1" in shown())
        RemoteInput.addResultsToIntent(arrayOf(RemoteInput.Builder(Notices.REPLY).build()), i, android.os.Bundle().apply { putCharSequence(Notices.REPLY, "Yes, at noon") }); NoticeButton().onReceive(app, i); settle()
        assertEquals(before + 1, jobs()); assertFalse("n1" in shown())
    }
    @Test fun `reminders, trouble and mail each have their channel`() {
        for (o in listOf("""{"id":"event/e1","title":"Dentist","body":"in 15 minutes","account":"a1","event":"e1","start":1,"actions":[]}""", """{"id":"send-m1","title":"Not sent","body":"x","account":"a1","message":"m1"}""", """{"id":"n1","title":"Jane","body":"x","account":"a1","message":"m2"}""")) app.notices.show(JSONObject(o)); settle()
        assertEquals(mapOf("event/e1" to "reminders", "send-m1" to "trouble", "n1" to "mail/a1"), shown().filterKeys { !it.startsWith("summary/") }.mapValues { it.value.channelId }); assertEquals(Notification.CATEGORY_REMINDER, shown()["event/e1"]!!.category)
    }
    @Test fun `without permission nothing is shown and nothing breaks`() { shadowOf(app as Application).denyPermissions(Manifest.permission.POST_NOTIFICATIONS); mail("n1"); assertEquals(emptySet<String>(), shown().keys) }

    /** Ours only: WorkManager has one of its own on older phones. */
    private val clock get() = shadowOf(app.getSystemService(AlarmManager::class.java)).scheduledAlarms.filter { shadowOf(it.operation!!).savedIntent.component?.className == Alarm::class.java.name }
    @Test fun `the alarm is close to the time, kept over a restart and can be taken back`() {
        val at = System.currentTimeMillis() + 3_600_000
        Background.alarm(app, at); assertEquals(2, clock.size); assertTrue(clock.all { it.triggerAtMs == at }); assertTrue(clock.any { it.isAllowWhileIdle })
        Background.alarm(app, at + 5000); assertEquals(2, clock.size); assertTrue(clock.all { it.triggerAtMs == at + 5000 })
        app.getSystemService(AlarmManager::class.java).let { a -> clock.toList().forEach { a.cancel(it.operation!!) } }; assertEquals(0, clock.size)
        Again().onReceive(app, Intent("app.other.ACTION")); assertEquals(0, clock.size)
        Again().onReceive(app, Intent(Intent.ACTION_BOOT_COMPLETED)); assertEquals(2, clock.size)
        Background.alarm(app, 0); assertEquals(0, clock.size); Again().onReceive(app, Intent(Intent.ACTION_BOOT_COMPLETED)); assertEquals(0, clock.size)
    }
    @Test fun `to the minute when the person has lifted the battery limits`() {
        shadowOf(app.getSystemService(Context.POWER_SERVICE) as PowerManager).setIgnoringBatteryOptimizations(app.packageName, true)
        Background.alarm(app, System.currentTimeMillis() + 60_000); assertEquals(1, clock.size); assertEquals(0L, clock[0].windowLengthMs); assertEquals("free", Background.freedom(app))
    }
    @Test @Config(sdk = [29]) fun `to the minute on Android 10`() { Background.alarm(app, System.currentTimeMillis() + 60_000); assertEquals(1, clock.size) }

    @Test fun `addresses for coming back after signing in`() {
        assertEquals("app.aerogram.mail:/oauth/yahoo", app.signIn.redirectFor("yahoo")); assertTrue(app.signIn.redirectFor("microsoft").startsWith("msauth://app.aerogram.mail/"))
        app.signIn.returned(android.net.Uri.parse("app.aerogram.mail:/oauth/yahoo?code=x")) // nobody asked: ignored
        assertNull(app.prefs.getString("sign-in", null))
    }

    @Test fun `a network that Android holds back counts as none, and comes back`() {
        val net = app.getSystemService(android.net.ConnectivityManager::class.java); val call = shadowOf(net).networkCallbacks.single(); val n = net.activeNetwork!!; val able = net.getNetworkCapabilities(n)!!
        shadowOf(able).addCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
        call.onAvailable(n); call.onCapabilitiesChanged(n, able); call.onBlockedStatusChanged(n, false); assertTrue(app.online)
        call.onBlockedStatusChanged(n, true); assertFalse("held back in the background", app.online); call.onCapabilitiesChanged(n, able); assertFalse("still held back", app.online)
        call.onBlockedStatusChanged(n, false); assertTrue(app.online); call.onLost(n); assertFalse(app.online)
        call.onAvailable(n); call.onCapabilitiesChanged(n, able); assertTrue(app.online)
    }
    @Test fun `news about the network that never came does not keep the app offline`() {
        val net = app.getSystemService(android.net.ConnectivityManager::class.java); val call = shadowOf(net).networkCallbacks.single(); val n = net.activeNetwork!!
        shadowOf(net.getNetworkCapabilities(n)!!).addCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
        call.onBlockedStatusChanged(n, true); assertFalse(app.online) // and Android forgets to say that it is over
        assertTrue(app.connected()); shadowOf(android.os.Looper.getMainLooper()).idle(); assertTrue(app.online)
        call.onLost(n); shadowOf(net).setDefaultNetworkActive(false); shadowOf(net).setActiveNetworkInfo(null); assertFalse("no network is no network", app.connected()); assertFalse(app.online)
    }
}
