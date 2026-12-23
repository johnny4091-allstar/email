package app.aerogram.mail

import android.app.Application
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Looper
import android.util.Base64
import androidx.test.core.app.ApplicationProvider
import androidx.work.testing.WorkManagerTestInitHelper
import okhttp3.OkHttpClient
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.net.Proxy
import java.security.MessageDigest
import java.util.Collections
import kotlin.concurrent.thread

@RunWith(RobolectricTestRunner::class)
@Config(application = App::class)
class UpdaterTest {
    @get:Rule val folder = TemporaryFolder()
    private val whole = ByteArray(700_000) { (it * 31 + it / 251).toByte() }
    private val name = "Aerogram-9.0.0.apk"
    private val client = OkHttpClient.Builder().sslSocketFactory(Certificates.client.sslSocketFactory(), Certificates.client.trustManager).proxy(Proxy.NO_PROXY).build()
    private var room = 1_000_000_000L
    private val home by lazy { File(folder.root, "updates") }
    private val updater by lazy { Updater(home, client, { room }) }
    private fun hash(b: ByteArray) = Base64.encodeToString(MessageDigest.getInstance("SHA-512").digest(b), Base64.NO_WRAP)
    private fun order(url: String, more: Map<String, Any> = emptyMap()) = JSONObject(mapOf("url" to url, "name" to name, "size" to whole.size, "sha512" to hash(whole)) + more)
    private fun load(url: String, more: Map<String, Any> = emptyMap(), progress: (Long) -> Unit = {}) = updater.download(updater.job(), order(url, more), progress)
    private fun code(job: () -> Unit) = assertThrows(Trouble::class.java, job).code

    /** `cut`: hang up after so many bytes, once. `ranges`: can it go on in the middle? */
    private fun shop(content: ByteArray = whole, cut: Int = -1, ranges: Boolean = true, slow: Boolean = false, job: (String, List<String>) -> Unit) {
        val asked = Collections.synchronizedList(mutableListOf<String>()); var cutNow = cut
        Server(Certificates.good) { s ->
            val path = s.line()?.split(' ')?.get(1) ?: return@Server; var from = 0
            while (true) { val l = s.line() ?: break; if (l.isEmpty()) break; if (l.startsWith("Range: bytes=", true)) from = l.substringAfter('=').substringBefore('-').toInt() }
            asked += "$path $from"
            if (path == "/moved") return@Server s.say("HTTP/1.1 302 Found\r\nLocation: /file\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            if (path == "/plain") return@Server s.say("HTTP/1.1 302 Found\r\nLocation: http://localhost/file\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            if (path == "/round") return@Server s.say("HTTP/1.1 302 Found\r\nLocation: /round\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            if (!ranges) from = 0
            s.say(if (from > 0) "HTTP/1.1 206 Partial\r\nContent-Range: bytes $from-${content.size - 1}/${content.size}\r\nContent-Length: ${content.size - from}\r\nConnection: close\r\n\r\n" else "HTTP/1.1 200 OK\r\nContent-Length: ${content.size}\r\nConnection: close\r\n\r\n")
            if (slow) { s.getOutputStream().write(content, 0, 1000); s.getOutputStream().flush(); Thread.sleep(5000); return@Server }
            val end = if (cutNow >= 0) cutNow.also { cutNow = -1 } else content.size
            s.getOutputStream().write(content, from, maxOf(0, end - from)); s.getOutputStream().flush()
        }.use { job("https://localhost:${it.port}", asked) }
    }

    @Test fun `loads, says how far, and does not load twice`() = shop { at, asked ->
        var last = 0L; assertEquals(name, load("$at/moved") { last = it }); assertEquals(whole.size.toLong(), last)
        assertTrue(whole.contentEquals(File(home, name).readBytes())); assertEquals(name, load("$at/file")); assertEquals(listOf("/moved 0", "/file 0"), asked)
        updater.hold(null); assertEquals(0, home.list()!!.size)
    }
    @Test fun `goes on where it stopped`() {
        shop(cut = 300_000) { at, asked -> assertEquals("offline", code { load("$at/file") }); assertEquals(listOf("$name.part"), home.list()!!.toList()); load("$at/file"); assertEquals(listOf("/file 0", "/file 300000"), asked); assertTrue(whole.contentEquals(File(home, name).readBytes())) }
        updater.hold(null)
        shop(cut = 300_000, ranges = false) { at, _ -> code { load("$at/file") }; load("$at/file"); assertTrue(whole.contentEquals(File(home, name).readBytes())) }
    }
    @Test fun `the beginning of another file is thrown away`() = shop { at, asked ->
        home.mkdirs(); File(home, "$name.part").writeBytes(ByteArray(5000)); File(home, "old.apk").writeText("x")
        load("$at/file"); assertEquals(listOf("/file 5000", "/file 0"), asked); assertEquals(listOf(name), home.list()!!.toList())
    }
    @Test fun `never another file than the signed one`() {
        shop(whole.copyOf().also { it[9] = 0 }) { at, _ -> assertEquals("refused", code { load("$at/file") }); assertEquals(0, home.list()!!.size) }
        shop(whole + 1) { at, _ -> assertEquals("refused", code { load("$at/file") }); assertEquals(0, home.list()!!.size) }
    }
    @Test fun `only https, few redirects, a proper name, enough room`() = shop { at, asked ->
        for (url in listOf("http://localhost/x", "$at/plain", "file:///x", "")) assertEquals(url, "refused", code { load(url) })
        assertEquals("server", code { load("$at/round") }); assertEquals(6, asked.count { it.startsWith("/round") })
        for (n in listOf("../x.apk", "x.exe", ".apk", "a/b.apk")) assertEquals(n, "refused", code { load("$at/file", mapOf("name" to n)) })
        room = 1_000_000; assertEquals("quota", code { load("$at/file") })
    }
    @Test fun `stops when told`() = shop(slow = true) { at, _ ->
        thread { Thread.sleep(700); updater.stop() }; val t = System.nanoTime()
        assertEquals("cancelled", code { load("$at/file") }); assertTrue(System.nanoTime() - t < 4_000_000_000)
    }

    // --- handing it to Android ---------------------------------------------------------------------------------
    private val app get() = ApplicationProvider.getApplicationContext<App>()
    @Before fun start() = WorkManagerTestInitHelper.initializeTestWorkManager(app)
    private fun ready() { home.mkdirs(); File(home, name).writeBytes(whole) }
    private fun install(more: Map<String, Any> = emptyMap()) = updater.install(app, JSONObject(mapOf("file" to name, "version" to BuildConfig.VERSION_NAME, "code" to 9, "size" to whole.size, "sha512" to hash(whole)) + more))

    @Test fun `Android gets the package once, and only the right one`() {
        assertEquals("notfound", code { install() }); assertEquals("notfound", code { install(mapOf("file" to "../../x.apk")) })
        ready(); assertEquals("refused", code { install(mapOf("sha512" to hash(byteArrayOf(1)))) }); assertFalse(File(home, name).exists()); assertEquals(0, app.packageManager.packageInstaller.mySessions.size)
        ready(); install(); assertEquals(1, app.packageManager.packageInstaller.mySessions.size)
        install(); assertEquals("the try before is gone", 1, app.packageManager.packageInstaller.mySessions.size)
    }
    @Test fun `the first start of the new version says so once`() {
        ready(); install(); val again = Again()
        app.notices.prepare(); shadowOf(app as Application).grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)
        repeat(2) { again.onReceive(app, Intent(Intent.ACTION_MY_PACKAGE_REPLACED)); repeat(5) { app.threads.submit { }.get(); Thread.sleep(20); shadowOf(Looper.getMainLooper()).idle() } }
        assertFalse(app.prefs.contains("updating"))
        assertEquals(1, app.getSystemService(android.app.NotificationManager::class.java).activeNotifications.count { it.tag == "updated" })
    }
    @Test fun `an answer about another try is not heard`() {
        ready(); install(); app.prefs.edit().putString("updating", "x").apply()
        val number = app.packageManager.packageInstaller.mySessions.single().sessionId
        fun say(session: Int) = updater.heard(app, Intent().putExtra(PackageInstaller.EXTRA_SESSION_ID, session).putExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE_ABORTED))
        say(number + 7); assertTrue(app.prefs.contains("updating")); say(number); assertFalse(app.prefs.contains("updating"))
    }
}
