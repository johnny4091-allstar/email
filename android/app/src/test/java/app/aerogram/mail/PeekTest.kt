package app.aerogram.mail

import android.Manifest
import android.app.NotificationManager
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import androidx.work.testing.WorkManagerTestInitHelper
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.Socket
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList

/** The look for new mail without the engine: it says little, changes nothing, and does not hammer a server. */
@RunWith(RobolectricTestRunner::class)
@Config(application = App::class)
class PeekTest {
    private val app get() = ApplicationProvider.getApplicationContext<App>()
    private val manager get() = app.getSystemService(NotificationManager::class.java)
    private val heard = CopyOnWriteArrayList<String>()
    private var next = 10; private var unread = 1; private var right = "p\"w\\d"; private var plainLogin = false; private var smuggle = false
    private val reach = Reach({ Certificates.client.sslSocketFactory() }, OkHttpClient().hostnameVerifier, 3000, 5000)
    private val peek by lazy { Peek(app, reach) { if (it.endsWith("/password")) "p\"w\\d" else null } }

    /** Just enough of an IMAP server. */
    private fun Server.imap(first: Socket, startTls: Boolean) {
        var s = first; s.say("* OK ready\r\n")
        while (true) {
            val l = s.line() ?: return; heard += l; val tag = l.substringBefore(' ')
            when (l.substringAfter(' ').substringBefore(' ')) {
                "STARTTLS" -> if (startTls && s === first) { s.say("$tag OK go\r\n" + if (smuggle) "* OK injected\r\n" else ""); s = secure(s, Certificates.good) } else s.say("$tag BAD\r\n")
                "CAPABILITY" -> s.say("* CAPABILITY IMAP4rev1${if (plainLogin) "" else " AUTH=PLAIN"}\r\n$tag OK\r\n")
                "AUTHENTICATE" -> { s.say("+ \r\n"); val given = String(Base64.getDecoder().decode(s.line())); s.say(if (given == "\u0000me@example.com\u0000$right") "$tag OK in\r\n" else "$tag NO [AUTHENTICATIONFAILED] no\r\n") }
                "LOGIN" -> s.say(if (l.endsWith("LOGIN \"me@example.com\" \"p\\\"w\\\\d\"")) "$tag OK in\r\n" else "$tag NO\r\n")
                "STATUS" -> s.say("* STATUS INBOX (UIDNEXT $next UNSEEN $unread)\r\n$tag OK\r\n")
                "LOGOUT" -> { s.say("* BYE\r\n$tag OK\r\n"); return }
            }
        }
    }
    private fun account(port: Int, security: String = "SSL/TLS", auth: String = "password", open: String = "", known: Int = 10, settings: String? = null, host: String = "localhost") {
        val rows = listOf("CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, pos INTEGER, json TEXT, private TEXT)", "CREATE TABLE IF NOT EXISTS folders (account TEXT, role TEXT, uidnext INTEGER)", "CREATE TABLE IF NOT EXISTS meta (k TEXT, v TEXT)", "DELETE FROM accounts", "DELETE FROM folders", "DELETE FROM meta",
            """INSERT INTO accounts VALUES ('a1', 0, '{"email":"me@example.com","label":"Work"$open}', '{"auth":"$auth","user":"me@example.com","imap":{"host":"$host","port":$port,"security":"$security"}}')""", "INSERT INTO folders VALUES ('a1', 'inbox', $known)") + listOfNotNull(settings?.let { "INSERT INTO meta VALUES ('settings', '$it')" })
        app.dbThread.submit { app.database.run(JSONArray(json(rows.map { mapOf("sql" to it) }))) }.get()
    }
    private fun look() = runBlocking { peek.look() }.also { repeat(5) { app.threads.submit { }.get(); Thread.sleep(10); shadowOf(Looper.getMainLooper()).idle() } }
    private fun shown() = manager.activeNotifications.filter { it.tag.startsWith("peek-") }
    @Before fun start() { WorkManagerTestInitHelper.initializeTestWorkManager(app); shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS) }

    @Test fun `says that there is new mail, once for each time`() = Server(Certificates.good) { imap(it, false) }.use { server ->
        account(server.port); assertEquals(emptyList<String>(), look()); next = 12; assertEquals(listOf("a1"), look()); assertEquals(emptyList<String>(), look())
        val n = shown().single().notification; assertEquals("mail/a1", n.channelId); assertEquals("New mail in Work", n.extras.getString("android.title")); assertTrue(n.actions.isNullOrEmpty())
        next = 13; unread = 0; assertEquals("read elsewhere", emptyList<String>(), look())
        assertEquals(setOf("CAPABILITY", "AUTHENTICATE", "STATUS", "LOGOUT"), heard.map { it.split(' ')[1] }.toSet()); assertTrue(heard.filter { "STATUS" in it }.all { it.endsWith("STATUS INBOX (UIDNEXT UNSEEN)") })
        Peek.over(app); assertEquals(0, shown().size)
    }
    @Test fun `STARTTLS and LOGIN work too, and text slipped in before TLS ends it`() = Server { imap(it, true) }.use { server ->
        plainLogin = true; next = 11; account(server.port, "STARTTLS"); assertEquals(listOf("a1"), look()); heard.clear()
        smuggle = true; next = 20; assertEquals(emptyList<String>(), look()); assertFalse(heard.any { "LOGIN" in it })
    }
    @Test fun `a refused password is not tried again until the app was open`() = Server(Certificates.good) { imap(it, false) }.use { server ->
        right = "other"; next = 11; account(server.port); repeat(3) { look() }; assertEquals(1, heard.count { "AUTHENTICATE" in it }); Peek.over(app); look(); assertEquals(2, heard.count { "AUTHENTICATE" in it })
    }
    @Test fun `leaves alone what it should not touch`() = Server(Certificates.good) { imap(it, false) }.use { server ->
        next = 99; for (job in listOf({ account(server.port, auth = "oauth") }, { account(server.port, open = ""","muted":true""") }, { account(server.port, open = ""","notifications":false""") }, { account(server.port, settings = """{"notifications":false}""") }, { account(server.port, security = "None") })) { job(); assertEquals(emptyList<String>(), look()) }
        assertEquals(0, heard.size); account(server.port); assertEquals("the same account without these reasons", listOf("a1"), look()); heard.clear()
        next = 100; shadowOf(app).denyPermissions(Manifest.permission.POST_NOTIFICATIONS); account(server.port); look(); assertEquals(0, heard.size)
    }
    @Test fun `no password to a server with a wrong certificate`() { for (c in listOf(Certificates.other, Certificates.expired, Certificates.stranger, Certificates.good)) Server(c) { imap(it, false) }.use { server -> next = 11; account(server.port); val good = c === Certificates.good; assertEquals(good, look().isNotEmpty()); assertEquals(good, heard.isNotEmpty()) } }
    @Test fun `a server that talks without end is left`() = Server(Certificates.good) { s -> s.say("* OK\r\n"); quietly { while (true) s.say("* " + "x".repeat(5000) + "\r\n") } }.use { server ->
        try { Peek.ask(reach, Peek.Mailbox("a1", "Work", "localhost", server.port, true, "me", 0), "x"); fail() } catch (e: LineTrouble) { assertEquals("ETIMEDOUT", e.code) }
    }
}
