package app.aerogram.mail

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import androidx.core.content.FileProvider
import org.json.JSONArray
import java.io.File
import java.util.UUID

/** The engine's wishes that need Android itself. Called on the bridge thread, works on the main thread. */
class PhoneJobs(private val app: App) : Phone {
    override val version: String get() = BuildConfig.VERSION_NAME
    override fun online() = app.connected()
    override fun metered() = app.getSystemService(ConnectivityManager::class.java)?.isActiveNetworkMetered == true
    override fun update() = mapOf("how" to if (Updater.fromPlay(app)) "store" else "self", "system" to Build.VERSION.SDK_INT.toString(), "arch" to Build.SUPPORTED_ABIS.first())
    /** Client ids for signing in: packed by tools/build.mjs. A debug build takes a file of its own first, for the test provider. */
    override fun services(): Any {
        if (BuildConfig.DEBUG) runCatching { File(app.filesDir, "services.json").readText() }.getOrNull()?.let { return Raw(it) }
        return runCatching { Raw(app.assets.open("engine/services.json").use { String(it.readBytes()) }) }.getOrDefault(emptyMap<String, Any>())
    }

    override fun order(name: String, args: JSONArray) {
        if (name == "log") return app.log(args.optString(0), args.optString(1))
        app.main.post {
            when (name) {
                "notify" -> app.notices.show(args.obj(0))
                "dismiss" -> app.notices.dismiss(args.optString(0))
                "badge" -> app.notices.count(args.optInt(0))
                "browse" -> browse(app, args.optString(0))
                "alarm" -> Background.alarm(app, args.optLong(0))
                "sign-in-cancel" -> app.signIn.cancel()
            }
        }
    }

    override fun ask(name: String, args: JSONArray, answer: (Any?, Throwable?) -> Unit) {
        if (name == "redirect-for") return answer(app.signIn.redirectFor(args.optString(0)), null)
        app.main.post {
            if (name == "google-token") return@post app.google.token(args.obj(0), answer)
            val screen = app.screen?.takeIf { it.shown } ?: return@post answer(null, Trouble("unsupported", "Please open Aerogram for this."))
            when (name) {
                "update-install" -> app.threads.execute { try { app.updater.install(app, args.obj(0)); answer(null, null) } catch (e: Throwable) { answer(null, e) } }
                "sign-in" -> app.signIn.start(screen, args.optString(0), args.optString(1), answer)
                "file-pick" -> args.obj(0).let { o -> screen.pick(o.optBoolean("multiple", true), o.optBoolean("images")) { uris ->
                    app.threads.execute { try { answer(uris.map { app.store.take(app.contentResolver, it.uri, it.ours) }, null) } catch (e: Throwable) { answer(null, e) } }
                } }
                else -> app.threads.execute { try { file(screen, name, args.text(0), safeName(args.optString(1)), args.optString(2), answer) } catch (e: Throwable) { answer(null, e) } }
            }
        }
    }

    private fun file(screen: MainActivity, job: String, id: String, name: String, given: String, answer: (Any?, Throwable?) -> Unit) {
        val from = app.store.existing(id); val type = fileType(name, given, Store::known)
        if (job == "file-save") return app.main.post {
            screen.save(name, type) { to ->
                if (to == null) return@save answer(mapOf("saved" to false), null)
                app.threads.execute {
                    try {
                        (app.contentResolver.openOutputStream(to, "wt") ?: throw java.io.IOException()).use { out -> from.inputStream().use { it.copyTo(out) } }
                        answer(mapOf("saved" to true, "name" to name), null)
                    } catch (e: Exception) { answer(null, Trouble("quota", "The file could not be saved there. Is there free space?", e)) }
                }
            }
        }.let {}
        if (job == "file-open" && runsSomething(name, given)) return answer(mapOf("opened" to false, "reason" to "This kind of file can install or run something, so Aerogram does not open it. You can save it instead."), null)
        // Another app gets a copy under a safe name, and only the right to read this one file.
        val copy = File(File(Store.shown(app), UUID.randomUUID().toString()).apply { mkdirs() }, name)
        from.copyTo(copy)
        val uri = FileProvider.getUriForFile(app, FILES, copy)
        app.main.post {
            if (job == "file-share") {
                val send = Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION).apply { clipData = ClipData.newRawUri(name, uri) }
                screen.startActivity(Intent.createChooser(send, name)); return@post answer(mapOf("shared" to true), null)
            }
            try {
                screen.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, type).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION).addCategory(Intent.CATEGORY_DEFAULT))
                answer(mapOf("opened" to true), null)
            } catch (_: ActivityNotFoundException) { answer(mapOf("opened" to false, "reason" to "No app on this phone opens this kind of file. You can save it instead."), null) } catch (e: RuntimeException) { answer(null, e) }
        }
    }

    companion object {
        const val FILES = "app.aerogram.mail.files"
        /** Links open in the browser, or in the app that belongs to them. Nothing but the web, mail and phone numbers. */
        fun browse(app: App, address: String) {
            val url = Uri.parse(address.trim())
            when (url.scheme?.lowercase()) {
                "mailto" -> mailto(address.trim())?.let { app.engine.forFace("compose", it) }
                "https", "http", "tel" -> {
                    val act = if (url.scheme.equals("tel", true)) Intent(Intent.ACTION_DIAL, url) else Intent(Intent.ACTION_VIEW, url.normalizeScheme()).addCategory(Intent.CATEGORY_BROWSABLE)
                    val from = app.screen?.takeIf { it.shown } ?: return
                    try { from.startActivity(act) } catch (_: ActivityNotFoundException) { from.say("There is no browser on this phone to open this link.") } catch (_: SecurityException) { from.say("This link could not be opened.") }
                }
                else -> app.log("warn", "refused to open an address")
            }
        }
    }
}
