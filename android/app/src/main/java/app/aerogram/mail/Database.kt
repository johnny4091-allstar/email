package app.aerogram.mail

import androidx.sqlite.SQLiteConnection
import androidx.sqlite.SQLiteException
import androidx.sqlite.SQLiteStatement
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import androidx.sqlite.execSQL
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * The mail database. SQLite comes with the app: the phone's own copy differs per Android version and may lack FTS5.
 * Everything runs on one thread, the owner of this object sees to that.
 */
class Database(private val file: File) {
    private companion object { val SHAPE = Regex("^\\s*(ALTER|DROP)\\b", RegexOption.IGNORE_CASE) }
    private var open: SQLiteConnection? = null
    private val prepared = object : LinkedHashMap<String, SQLiteStatement>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, SQLiteStatement>): Boolean = (size > 200).also { if (it) eldest.value.close() }
    }

    private fun connection(): SQLiteConnection = open ?: run {
        file.parentFile?.mkdirs()
        BundledSQLiteDriver().open(file.path).also {
            for (p in listOf("journal_mode = WAL", "synchronous = FULL", "foreign_keys = OFF", "busy_timeout = 5000")) it.execSQL("PRAGMA $p")
            open = it
        }
    }
    private fun statement(sql: String) = prepared.getOrPut(sql) { connection().prepare(sql) }

    /** `[{ sql, params }]` in one transaction -> the text of `[{ rows, changes, lastId }]`. */
    fun run(statements: JSONArray): Raw = guarded {
        val out = StringBuilder("[")
        fun all() { for (i in 0 until statements.length()) { if (i > 0) out.append(','); one(statements.getJSONObject(i), out) } }
        if (statements.length() == 1) all() else {
            val db = connection()
            db.execSQL("BEGIN IMMEDIATE")
            try { all(); db.execSQL("COMMIT") } catch (e: Throwable) { quietly { db.execSQL("ROLLBACK") }; throw e }
        }
        // Other columns now: what was prepared before would still count the old ones.
        if ((0 until statements.length()).any { SHAPE.containsMatchIn(statements.getJSONObject(it).getString("sql")) }) forget()
        Raw(out.append(']').toString())
    }

    /** For Kotlin's own reading (widget, names of channels): rows of plain values. Empty when the engine has not made the tables yet. */
    fun read(sql: String, vararg params: Any): List<List<Any?>> {
        if (open == null && !file.exists()) return emptyList()
        return try { guarded { val s = statement(sql); try { bind(s, params.toList()); buildList { while (s.step()) add(List(s.getColumnCount()) { value(s, it) }) } } finally { s.reset(); s.clearBindings() } } } catch (_: Trouble) { emptyList() } catch (_: SQLiteException) { emptyList() }
    }

    private fun forget() { prepared.values.forEach { quietly { it.close() } }; prepared.clear() }
    fun close() { forget(); open?.close(); open = null }

    private fun one(o: JSONObject, out: StringBuilder) {
        val s = statement(o.getString("sql")); val params = o.optJSONArray("params")
        try {
            bind(s, List(params?.length() ?: 0) { params!!.at(it) })
            val columns = s.getColumnCount()
            out.append("{\"rows\":[")
            if (columns == 0) {
                while (s.step()) { /* nothing to read */ }
                out.append("],\"changes\":").append(number("SELECT changes()")).append(",\"lastId\":").append(number("SELECT last_insert_rowid()")).append('}')
                return
            }
            val names = List(columns) { json(s.getColumnName(it)) + ":" }
            var first = true
            while (s.step()) {
                if (!first) out.append(','); first = false
                for (i in 0 until columns) { out.append(if (i == 0) '{' else ','); out.append(names[i]).append(json(value(s, i))) }
                out.append('}')
            }
            out.append("],\"changes\":0,\"lastId\":0}")
        } finally { s.reset(); s.clearBindings() }
    }
    private fun number(sql: String): Long { val s = statement(sql); try { s.step(); return s.getLong(0) } finally { s.reset() } }
    private fun bind(s: SQLiteStatement, params: List<Any?>) = params.forEachIndexed { i, v ->
        when (v) {
            null -> s.bindNull(i + 1)
            is String -> s.bindText(i + 1, v)
            is Int -> s.bindLong(i + 1, v.toLong())
            is Long -> s.bindLong(i + 1, v)
            is Boolean -> s.bindLong(i + 1, if (v) 1 else 0)
            is Number -> s.bindDouble(i + 1, v.toDouble())
            is ByteArray -> s.bindBlob(i + 1, v)
            is JSONObject -> s.bindBlob(i + 1, bytesOf(v) ?: throw Trouble("invalid", "A value cannot be saved."))
            else -> throw Trouble("invalid", "A value cannot be saved.")
        }
    }
    private fun value(s: SQLiteStatement, i: Int): Any? = when (s.getColumnType(i)) {
        androidx.sqlite.SQLITE_DATA_INTEGER -> s.getLong(i)
        androidx.sqlite.SQLITE_DATA_FLOAT -> s.getDouble(i)
        androidx.sqlite.SQLITE_DATA_BLOB -> s.getBlob(i)
        androidx.sqlite.SQLITE_DATA_NULL -> null
        else -> s.getText(i)
    }

    /** SQLite's own words are for the log; a person is told what to do. */
    private fun <T> guarded(job: () -> T): T = try { job() } catch (e: SQLiteException) {
        val m = e.message.orEmpty()
        throw when {
            m.contains("full", true) || m.contains("disk I/O", true) && (file.parentFile?.usableSpace ?: Long.MAX_VALUE) < 5_000_000 -> Trouble("quota", "This phone has no free space left. Please delete something, then try again.", e)
            m.contains("malformed", true) || m.contains("not a database", true) -> Trouble("broken", "The mailbox file on this phone is damaged. Your mail on the server is not affected.", e)
            else -> Trouble("server", "Something went wrong while saving. Please try again.", e)
        }
    }
}
