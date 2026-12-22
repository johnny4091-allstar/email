package app.aerogram.mail

import android.os.SystemClock
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.net.Socket

/** What a mailbox says about its inbox: the number the next message will get, and how many are unread. */
class Inbox(val next: Long, val unread: Long)
/** The server did not accept the login. It is not tried again until the app was open: many wrong tries can lock a mailbox. */
class Refused : Exception()

/**
 * Looks for new mail when the engine page does not start in the background (Android promises nothing about hidden pages there).
 * It signs in, asks for two numbers and leaves. It opens no folder and changes nothing on the server or in the database;
 * all it can say is that there is new mail. Accounts with a token are left out: only the engine may renew tokens.
 */
class Peek(private val app: App, private val reach: Reach = Reach.normal(app), private val secret: (String) -> String? = app.secrets::get) {
    class Mailbox(val id: String, val name: String, val host: String, val port: Int, val direct: Boolean, val user: String, val known: Long)

    /** Returns the accounts it told the person about. */
    suspend fun look(): List<String> = coroutineScope {
        if (!app.notices.allowed()) return@coroutineScope emptyList()
        mailboxes().map { b -> async(Dispatchers.IO) { b.id.takeIf { one(b) } } }.awaitAll().filterNotNull()
    }

    private fun one(b: Mailbox): Boolean {
        try {
            val password = secret("${b.id}/password") ?: return false
            val now = ask(reach, b, password); val before = maxOf(b.known, app.prefs.getLong(NEXT + b.id, 0))
            app.prefs.edit().putLong(NEXT + b.id, now.next).apply()
            if (before == 0L || now.next <= before || now.unread == 0L) return false // nothing to compare with, nothing new, or read on another device
        } catch (_: Refused) { app.prefs.edit().putBoolean(OFF + b.id, true).apply(); app.log("warn", "peek: login refused"); return false
        } catch (e: Exception) { app.log("warn", "peek: ${(e as? LineTrouble)?.code ?: e.javaClass.simpleName}"); return false }
        app.notices.show(JSONObject().put("id", ID + b.id).put("account", b.id).put("title", app.getString(R.string.peek_title, b.name)).put("body", app.getString(R.string.peek_text)))
        return true
    }

    /** Accounts with a password, unless their owner does not want to hear of new mail. */
    private fun mailboxes(): List<Mailbox> = app.dbThread.submit<List<Mailbox>> { mailboxes(app.database) { app.prefs.getBoolean(OFF + it, false) } }.get()

    private class Answer(val ok: Boolean, val text: String)
    /** Orders and answers. No server can hold it for longer than 40 seconds or fill the memory. */
    private class Talk(private val socket: Socket) {
        private val end = SystemClock.elapsedRealtime() + 40_000
        private val input = BufferedInputStream(socket.getInputStream()); private var n = 0; private var size = 0
        val more get() = input.available() > 0
        fun line(): String {
            val b = ByteArrayOutputStream()
            while (true) {
                val left = end - SystemClock.elapsedRealtime()
                if (left <= 0 || size++ > 100_000) throw LineTrouble("ETIMEDOUT")
                socket.soTimeout = minOf(left, 20_000).toInt()
                val c = input.read()
                if (c < 0) throw LineTrouble("ECONNRESET")
                if (c == '\n'.code) return b.toString().trimEnd('\r')
                b.write(c)
            }
        }
        /** `then` is sent when the server asks to go on, once. */
        fun order(text: String, then: String? = null): Answer {
            val tag = "p${++n}"; val all = StringBuilder(); var rest = then
            write("$tag $text")
            while (true) {
                val l = line()
                if (l.startsWith("$tag ")) return Answer(l.startsWith("$tag OK", ignoreCase = true), all.append(l).toString())
                if (l.startsWith("+")) { write(rest ?: "*"); rest = null } else all.append(l).append('\n') // "*" ends a sign-in that asks for more than we have
            }
        }
        private fun write(s: String) { socket.getOutputStream().run { write("$s\r\n".toByteArray()); flush() } }
    }

    companion object {
        const val ID = "peek-"; const val LATE = "due-late"
        private const val NEXT = "peek-next-"; private const val OFF = "peek-off-"
        /** The engine has looked itself, or the app is open: what was only a hint goes away, and a login that was refused may be tried again. */
        fun over(app: App) {
            app.notices.dismissAll(ID); app.notices.dismissAll(LATE)
            app.prefs.all.keys.filter { it.startsWith(OFF) }.takeIf { it.isNotEmpty() }?.let { old -> app.prefs.edit().apply { old.forEach(::remove) }.apply() }
        }

        /** What the engine wrote down about its accounts. `off`: not to be asked now. */
        fun mailboxes(db: Database, off: (String) -> Boolean = { false }): List<Mailbox> {
            val all = db.read("SELECT v FROM meta WHERE k = 'settings'").firstOrNull()?.get(0) as? String
            if (all != null && !JSONObject(all).optBoolean("notifications", true)) return emptyList()
            val known = db.read("SELECT account, uidnext FROM folders WHERE role = 'inbox'").associate { (a, n) -> a as String to (n as? Long ?: 0L) }
            return db.read("SELECT id, json, private FROM accounts ORDER BY pos").mapNotNull { (id, open, hidden) ->
                val a = JSONObject(open as String); val p = JSONObject(hidden as String); val s = p.optJSONObject("imap") ?: return@mapNotNull null
                val wanted = p.optString("auth") == "password" && !a.optBoolean("muted") && a.optBoolean("notifications", true) && !off(id as String)
                val secure = s.optString("security"); val user = s.optString("user").ifEmpty { p.optString("user") }
                if (!wanted || secure !in setOf("SSL/TLS", "STARTTLS") || user.isEmpty()) return@mapNotNull null
                Mailbox(id, a.optString("label").ifBlank { a.optString("email") }, s.getString("host"), s.getInt("port"), secure == "SSL/TLS", user, known[id] ?: 0)
            }
        }

        /** One short IMAP visit. The password leaves the phone only after the certificate was checked. */
        fun ask(reach: Reach, b: Mailbox, password: String): Inbox {
            val plain = reach.dial(b.host, b.port); var socket: Socket = plain
            try {
                if (b.direct) socket = reach.secure(plain, b.host, b.port)
                var talk = Talk(socket)
                if (!talk.line().startsWith("* OK", ignoreCase = true)) throw LineTrouble("ECONNRESET") // busy, or not what we expect
                if (!b.direct) {
                    if (!talk.order("STARTTLS").ok || talk.more) throw LineTrouble("ERR_SSL_PROTOCOL_ERROR") // text after the OK was put there by somebody else
                    socket = reach.secure(plain, b.host, b.port); talk = Talk(socket)
                }
                val can = talk.order("CAPABILITY").text.uppercase()
                val login = when {
                    "AUTH=PLAIN" in can -> talk.order("AUTHENTICATE PLAIN", Base64.encodeToString("\u0000${b.user}\u0000$password".toByteArray(), Base64.NO_WRAP))
                    "LOGINDISABLED" in can || !plainText(b.user + password) -> throw LineTrouble("EPIPE")
                    else -> talk.order("LOGIN ${quoted(b.user)} ${quoted(password)}")
                }
                if (!login.ok) { if ("[UNAVAILABLE]" in login.text || "[INUSE]" in login.text) throw LineTrouble("ECONNRESET") else throw Refused() }
                val said = talk.order("STATUS INBOX (UIDNEXT UNSEEN)")
                fun number(what: String) = Regex("\\b$what (\\d{1,10})\\b", RegexOption.IGNORE_CASE).find(said.text)?.groupValues?.get(1)?.toLong()
                quietly { talk.order("LOGOUT") }
                return Inbox(number("UIDNEXT").takeIf { said.ok } ?: throw LineTrouble("ECONNRESET"), number("UNSEEN") ?: 1)
            } finally { quietly { socket.close() }; quietly { plain.close() } }
        }
        private fun plainText(s: String) = s.all { it in ' '..'~' }
        private fun quoted(s: String) = "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\""
    }
}
