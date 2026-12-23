package app.aerogram.mail

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.os.Build
import android.util.Base64
import androidx.core.content.IntentCompat
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * New versions of Aerogram itself: loads the package and hands it to Android, which asks the person and accepts only our own signing key.
 * What is offered, whether it is really ours, and when it is loaded is decided in engine/src/updates.js. The contract is docs/UPDATES.md.
 */
class Updater(private val folder: File, client: OkHttpClient, private val room: () -> Long = { folder.usableSpace }, private val online: () -> Boolean = { true }) {
    /** One download. A new one ends the one before. */
    class Job { @Volatile var stopped = false; @Volatile var call: Call? = null; fun stop() { stopped = true; call?.cancel() } }

    // A large file takes as long as it takes. Only silence ends it.
    private val client = client.newBuilder().followRedirects(false).followSslRedirects(false).callTimeout(0, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).build()
    @Volatile private var job: Job? = null
    @Volatile private var session = -1
    private val one = Any()

    fun job() = Job().also { job?.stop(); job = it }
    fun stop() { job?.stop() }

    /** What to keep; everything else goes. */
    fun hold(name: String?) = synchronized(one) { tidy(name) }
    private fun tidy(vararg keep: String?) { folder.listFiles()?.filter { it.name !in keep }?.forEach { it.deleteRecursively() } }

    // --- loading -----------------------------------------------------------------------------------------------
    /** Loads the package, or finds the one that is there already. A broken connection leaves the beginning for the next time. Returns the name of the file. */
    fun download(job: Job, o: JSONObject, progress: (Long) -> Unit): String = synchronized(one) {
        val name = o.optString("name"); val size = o.optLong("size"); val sha512 = o.optString("sha512")
        if (!NAME.matches(name) || size < 1) throw Trouble("refused", "The new version is not an Android app, so it was not loaded.")
        folder.mkdirs()
        val file = File(folder, name); val part = File(folder, "$name.part")
        tidy(name, part.name)
        if (file.length() == size && hashOf(file) == sha512) return name
        file.delete()
        if (room() < size - part.length() + 2 * size) throw full() // Android makes a copy of its own
        val begun = part.exists()
        try {
            var hash = fetch(job, o.optString("url"), part, size, progress)
            if (hash != sha512 && begun) { part.delete(); hash = fetch(job, o.optString("url"), part, size, progress) } // the beginning was of another file
            if (hash != sha512) { part.delete(); throw Trouble("refused", "The file on the server is not the one that was signed, so it was deleted. This version goes on working.") }
        } catch (e: IOException) {
            if (job.stopped) throw Trouble("cancelled", "Stopped.", e)
            if (room() < 1_000_000) throw full()
            throw Trouble(if (online()) "offline" else "ENETUNREACH", "The connection was lost while the new version was being loaded. Aerogram goes on with it later.", e)
        }
        if (!part.renameTo(file)) throw full()
        name
    }
    private fun full() = Trouble("quota", "There is not enough free space on this phone for the update.")

    /** Redirects are followed here, one by one, and only to https: whoever runs the server must not send phones anywhere else. */
    private fun follow(job: Job, address: String, have: Long): Response {
        var url: HttpUrl? = address.toHttpUrlOrNull()
        for (hops in 0..5) {
            val to = url?.takeIf { it.isHttps } ?: throw Trouble("refused", "The address of the new version is not secure, so it was not loaded.")
            val call = client.newCall(Request.Builder().url(to).header("Accept-Encoding", "identity").apply { if (have > 0) header("Range", "bytes=$have-") }.build())
            job.call = call; if (job.stopped) throw IOException("stopped")
            val r = call.execute()
            val next = if (r.isRedirect) r.header("Location") else null
            if (next == null) return r
            r.close(); url = to.resolve(next)
        }
        throw Trouble("server", TRY_LATER)
    }
    /** Goes on where `part` ends when the server can do that. Returns the hash, or "" when more came than was signed. */
    private fun fetch(job: Job, address: String, part: File, size: Long, progress: (Long) -> Unit): String {
        if (part.length() > size) part.delete()
        var have = part.length()
        if (have == size) return hashOf(part)
        follow(job, address, have).use { r ->
            val goesOn = r.code == 206 && r.header("Content-Range")?.startsWith("bytes $have-") == true
            if (!goesOn && r.code != 200) { if (r.code == 416 || r.code == 206) part.delete(); throw Trouble("server", TRY_LATER) }
            if (!goesOn) have = 0
            FileOutputStream(part, goesOn).use { to ->
                progress(have)
                val from = r.body.byteStream(); val buffer = ByteArray(PIECE)
                while (true) {
                    val got = from.read(buffer); if (got < 0) break
                    if (job.stopped) throw IOException("stopped")
                    have += got; if (have > size) break
                    to.write(buffer, 0, got); progress(have)
                }
                to.fd.sync()
            }
        }
        if (have < size) throw IOException("cut off")
        return if (have == size) hashOf(part) else ""
    }

    // --- installing ----------------------------------------------------------------------------------------------
    /** Copies the package to Android and looks at its hash on the way, so nothing can be exchanged in between. Returns when Android has it, not when the person has decided. */
    fun install(app: App, o: JSONObject) = synchronized(one) {
        val name = o.optString("file"); val size = o.optLong("size")
        val file = File(folder, if (NAME.matches(name)) name else "-")
        if (!file.exists()) throw Trouble("notfound", "The downloaded version is no longer there. Aerogram loads it again.")
        val installer = app.packageManager.packageInstaller
        session = -1
        installer.mySessions.forEach { quietly { installer.abandonSession(it.sessionId) } } // from a try that led nowhere
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply { setAppPackageName(app.packageName); setSize(size); setInstallReason(PackageManager.INSTALL_REASON_USER) }
        val number = try { installer.createSession(params) } catch (e: IOException) { throw full() }
        try {
            installer.openSession(number).use { s ->
                val hash = MessageDigest.getInstance("SHA-512"); var all = 0L
                s.openWrite("base.apk", 0, size).use { to ->
                    file.inputStream().use { from -> val buffer = ByteArray(PIECE); while (true) { val got = from.read(buffer); if (got < 0) break; hash.update(buffer, 0, got); all += got; to.write(buffer, 0, got) } }
                    s.fsync(to)
                }
                if (all != size || text(hash) != o.optString("sha512")) { file.delete(); throw Trouble("refused", "The downloaded version was damaged. Aerogram loads it again.") }
                session = number
                app.prefs.edit().putString(WAITING, o.optString("version")).apply()
                val back = PendingIntent.getBroadcast(app, number, Intent(app, Installed::class.java), PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0) // Android writes its answer into it
                s.commit(back.intentSender)
            }
        } catch (e: Exception) {
            quietly { installer.abandonSession(number) }; session = -1
            throw if (e is IOException) full() else e
        }
    }

    /** Android's answer: first "ask the person", later how it went. After a success this process is gone. Main thread. */
    fun heard(app: App, answer: Intent) {
        if (session < 0 || answer.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -2) != session) return
        fun ended(code: String, words: String) { session = -1; app.prefs.edit().remove(WAITING).apply(); app.engine.tell("update-ended", mapOf("code" to code, "message" to words)) }
        val status = answer.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val question = IntentCompat.getParcelableExtra(answer, Intent.EXTRA_INTENT, Intent::class.java); val screen = app.screen?.takeIf { it.shown }
                if (question == null || screen == null) { val number = session; ended("cancelled", ""); quietly { app.packageManager.packageInstaller.abandonSession(number) } } else screen.startActivity(question)
            }
            PackageInstaller.STATUS_SUCCESS -> {}
            PackageInstaller.STATUS_FAILURE_ABORTED -> ended("cancelled", "")
            PackageInstaller.STATUS_FAILURE_STORAGE -> ended("quota", full().message.orEmpty())
            else -> { app.log("error", "update: Android answered $status"); ended("server", "Android did not accept the new version. This version goes on working, and nothing is lost.") }
        }
    }

    companion object {
        private val NAME = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\\.apk$")
        private const val WAITING = "updating"
        private const val TRY_LATER = "The new version could not be loaded. Aerogram tries again later."
        private fun text(hash: MessageDigest) = Base64.encodeToString(hash.digest(), Base64.NO_WRAP)
        private fun hashOf(file: File): String { val hash = MessageDigest.getInstance("SHA-512"); file.inputStream().use { val b = ByteArray(PIECE); while (true) { val got = it.read(b); if (got < 0) break; hash.update(b, 0, got) } }; return text(hash) }

        /** Google Play updates its own copies, and allows nothing else for them. */
        @Suppress("DEPRECATION")
        fun fromPlay(c: Context) = BuildConfig.PLAY || runCatching { if (Build.VERSION.SDK_INT >= 30) c.packageManager.getInstallSourceInfo(c.packageName).installingPackageName else c.packageManager.getInstallerPackageName(c.packageName) }.getOrNull() == "com.android.vending"

        /** The new version runs for the first time. Android closed the app for it and does not open it again. */
        fun arrived(app: App) {
            val wanted = app.prefs.getString(WAITING, null) ?: return
            app.prefs.edit().remove(WAITING).apply()
            if (wanted == BuildConfig.VERSION_NAME) app.notices.show(JSONObject().put("id", "updated").put("title", app.getString(R.string.updated, wanted)).put("body", app.getString(R.string.updated_text)))
        }
    }
}

class Installed : BroadcastReceiver() { override fun onReceive(context: Context, intent: Intent) = context.app.updater.heard(context.app, intent) }
