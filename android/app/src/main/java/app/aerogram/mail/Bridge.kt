package app.aerogram.mail

import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate
import java.util.concurrent.Executor
import java.util.concurrent.ExecutorService

/** What only Android itself can do: notifications, dialogs, sign-in, alarms. Answers may come much later. */
interface Phone {
    val version: String
    fun services(): Any
    fun online(): Boolean
    fun ask(name: String, args: JSONArray, answer: (Any?, Throwable?) -> Unit)
    fun order(name: String, args: JSONArray)
    /** `{ how, system, arch }` for new versions of the app, or null when this copy knows none. */
    fun update(): Map<String, String>? = null
    fun metered(): Boolean = false
}

/**
 * Everything the engine page may ask for: docs/ANDROID-BRIDGE.md. `text` and `frame` must be called from one thread, in the
 * order the page sent them; whatever takes time moves to another thread there.
 */
class Bridge(
    private val out: Out, private val phone: Phone, private val threads: ExecutorService, private val dbThread: Executor, private val keyThread: Executor,
    private val database: Database, private val secrets: Secrets, private val store: Store, private val web: Web, private val dns: Dns,
    private val lines: Lines, private val transfers: Transfers, private val updater: Updater, private val background: () -> Boolean,
    private val ready: (online: Boolean) -> Unit, private val ui: (String, Int) -> Unit, private val done: () -> Unit,
) {
    /** Every question gets an answer, also one that makes no sense: the engine would wait for ever. */
    fun text(text: String) {
        val m = JSONObject(text)
        Call(m.optLong("id"), m.optString("name"), m.optJSONArray("args") ?: JSONArray()).run { try { act() } catch (e: Throwable) { fail(e) } }
    }

    private inner class Call(private val id: Long, private val name: String, private val args: JSONArray) {
        private fun answer(value: Any?) { if (id != 0L) out.text(json(mapOf("id" to id, "result" to value))) }
        fun fail(e: Throwable) {
            val (code, words) = when (e) { is Trouble -> e.code to e.message; is LineTrouble -> e.code to e.code; else -> "server" to "Something went wrong on this phone. Please try again." }
            if (e !is Trouble && e !is LineTrouble) phone.order("log", JSONArray(listOf("error", "$name: ${e.javaClass.simpleName} ${e.stackTrace.firstOrNull()}")))
            if (id != 0L) out.text(json(mapOf("id" to id, "error" to mapOf("code" to code, "message" to words))))
        }
        private fun now(job: () -> Any?) = try { val v = job(); answer(if (v == Unit) null else v) } catch (e: Throwable) { fail(e) }
        private fun soon(on: Executor = threads, job: () -> Any?) = on.execute { now(job) }

        /** Work that answers for itself, maybe before it ends. */
        private fun work(job: () -> Unit) = threads.execute { try { job() } catch (e: Throwable) { fail(e) } }

        fun act(): Unit = when (name) {
            "hello" -> {
                lines.closeAll(); transfers.closeAll()
                val online = phone.online()
                answer(mapOf("version" to phone.version, "services" to phone.services(), "online" to online, "background" to background(), "today" to LocalDate.now().toString(), "update" to phone.update()))
                ready(online)
            }
            "db" -> soon(dbThread) { database.run(args.optJSONArray(0) ?: throw Trouble("invalid", "Nothing to save.")) }

            "connect" -> work { args.obj(0).let { o -> lines.connect(o.optString("host"), o.optInt("port"), o.optBoolean("tls"), o.textOrNull("servername")) { n -> answer(mapOf("socket" to n)) } } }
            "start-tls" -> lines.startTls(args.optInt(0), args.text(1)) { e -> if (e == null) answer(null) else fail(e) }
            "end" -> lines.end(args.optInt(0))
            "destroy" -> lines.destroy(args.optInt(0))
            "pause" -> now { lines.hold(args.optInt(0), true) }
            "resume" -> now { lines.hold(args.optInt(0), false) }
            "seen" -> { lines.seen(args.optInt(0), args.optLong(1)); transfers.seen(args.optInt(0), args.optLong(1)) } // a number belongs to one of the two

            "http" -> work {
                val r = web.request(args.obj(0)); val small = r.body.bytes
                val (body, then) = if (small != null) small to null else transfers.send(r.body::open, r.body::finish).let { (n, go) -> mapOf("\$t" to n) to go }
                answer(mapOf("status" to r.status, "headers" to r.headers, "body" to body)); then?.invoke()
            }
            "resolve" -> soon { dns.resolve(args.text(0), args.text(1)) }

            "secret-get" -> soon(keyThread) { secrets.get(args.text(0)) }
            "secret-set" -> soon(keyThread) { secrets.set(args.text(0), args.text(1)) }
            "secret-remove" -> soon(keyThread) { secrets.remove(args.text(0)) }

            "file-read" -> work {
                val f = store.existing(args.text(0))
                if (f.length() <= LIMIT) answer(f.readBytes()) else transfers.send(f::inputStream).let { (n, go) -> answer(mapOf("\$t" to n)); go() }
            }
            "file-write" -> { val id0 = args.text(0); val bytes = bytesOf(args.at(1)); soon { store.write(id0, bytes ?: throw Trouble("invalid", "Nothing to save.")) } }
            "file-remove" -> soon { store.remove(args.text(0)) }
            "file-stream" -> if (args.text(1) == "write") answer(mapOf("transfer" to transfers.take(store, args.text(0))))
                else { val f = store.existing(args.text(0)); val (n, go) = transfers.send(f::inputStream); answer(mapOf("transfer" to n)); go() }

            "metered" -> soon { phone.metered() }
            "update-download" -> {
                val job = updater.job(); var part = -1L
                work { val o = args.obj(0); val all = o.optLong("size").coerceAtLeast(1); answer(mapOf("file" to updater.download(job, o) { bytes -> (bytes * 100 / all).let { if (it != part) { part = it; out.text(event("update-progress", mapOf("bytes" to bytes))) } } })) }
            }
            "update-stop" -> updater.stop()
            "update-hold" -> { val keep = args.at(0) as? String; soon { updater.hold(keep) } }

            "ui" -> ui(args.text(0), args.optInt(1))
            "done" -> done()
            "notify", "dismiss", "badge", "browse", "log", "alarm", "sign-in-cancel" -> now { phone.order(name, args) }
            "file-pick", "file-save", "file-open", "file-share", "sign-in", "redirect-for", "google-token", "update-install" ->
                phone.ask(name, args) { value, e -> if (e == null) answer(value) else fail(e) }
            else -> fail(Trouble("unsupported", "This phone app does not know \"${safeName(name)}\"."))
        }
    }

    fun frame(data: ByteArray) {
        if (data.size < HEAD) return
        val n = frameNumber(data)
        when (val kind = data[4].toInt()) {
            0 -> lines.write(n, data.copyOfRange(HEAD, data.size))
            1, 2 -> transfers.part(n, kind, data)
        }
    }
}
