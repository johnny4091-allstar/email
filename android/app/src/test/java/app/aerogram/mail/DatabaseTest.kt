package app.aerogram.mail

import org.json.JSONArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.File

@RunWith(RobolectricTestRunner::class)
class DatabaseTest {
    @get:Rule val folder = TemporaryFolder()
    private val file by lazy { File(folder.root, "mail/mail.db") }
    private val db by lazy { Database(file) }
    @After fun close() = db.close()

    private fun run(vararg statements: Pair<String, List<Any?>>): JSONArray = JSONArray(db.run(JSONArray(json(statements.map { mapOf("sql" to it.first, "params" to it.second) }))).text)
    private fun rows(sql: String, vararg params: Any?) = run(sql to params.toList()).getJSONObject(0).getJSONArray("rows")

    @Test fun `every kind of value comes back as it was`() {
        val bytes = ByteArray(300) { it.toByte() }; val text = "Grüße 你好 \"quoted\" \\ \n\t\u0001\u2028 😀"
        val made = run("CREATE TABLE t (id INTEGER PRIMARY KEY, a, b, c, d, e)" to listOf(), "INSERT INTO t (a, b, c, d, e) VALUES (?, ?, ?, ?, ?)" to listOf(text, 9007199254740991, 1.5, null, bytes)).getJSONObject(1)
        assertEquals(1, made.getInt("changes")); assertEquals(1, made.getInt("lastId")); assertEquals(0, made.getJSONArray("rows").length())
        val r = rows("SELECT * FROM t").getJSONObject(0)
        assertEquals(listOf("id", "a", "b", "c", "d", "e"), r.keys().asSequence().toList())
        assertEquals(text, r.getString("a")); assertEquals(9007199254740991, r.getLong("b")); assertEquals(1.5, r.getDouble("c"), 0.0); assertTrue(r.isNull("d"))
        assertTrue(bytes.contentEquals(bytesOf(r.get("e"))))
    }
    @Test fun `finds words with FTS5, without accents and by their beginning`() {
        run("CREATE VIRTUAL TABLE s USING fts5(subject, body, tokenize = \"unicode61 remove_diacritics 2\")" to listOf(), "INSERT INTO s VALUES (?, ?)" to listOf("Grüße aus Zürich", "Der Zug fährt um acht"), "INSERT INTO s VALUES (?, ?)" to listOf("Invoice", "for December"))
        assertEquals("Grüße aus Zürich", rows("SELECT subject FROM s WHERE s MATCH ? ORDER BY rank", "zuri* fahrt").getJSONObject(0).getString("subject"))
        assertEquals(1, rows("SELECT count(*) AS n FROM s WHERE s MATCH 'dec*'").getJSONObject(0).getInt("n"))
    }
    @Test fun `all or nothing`() {
        run("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT NOT NULL)" to listOf())
        assertThrows(Trouble::class.java) { run("INSERT INTO t (a) VALUES (?)" to listOf("one"), "INSERT INTO t (a) VALUES (?)" to listOf(null)) }
        assertEquals(0, rows("SELECT * FROM t").length())
        run("INSERT INTO t (a) VALUES (?)" to listOf("two")) // and it goes on working
        assertEquals(1, rows("SELECT * FROM t").length())
    }
    @Test fun `errors say nothing about the content`() {
        val e = assertThrows(Trouble::class.java) { run("SELECT * FROM missing WHERE x = 'secret'" to listOf()) }
        assertEquals("server", e.code); assertTrue(!e.message!!.contains("secret"))
    }
    @Test fun `stays on the phone and new columns are seen`() {
        run("CREATE TABLE t (a)" to listOf(), "INSERT INTO t VALUES (1)" to listOf()); assertEquals(1, rows("SELECT * FROM t").getJSONObject(0).length())
        run("ALTER TABLE t ADD COLUMN b DEFAULT 2" to listOf())
        assertEquals(2, rows("SELECT * FROM t").getJSONObject(0).getInt("b"))
        db.close()
        assertEquals(2, rows("SELECT * FROM t").getJSONObject(0).getInt("b"))
        assertEquals("wal", rows("PRAGMA journal_mode").getJSONObject(0).getString("journal_mode"))
    }
    @Test fun `reads for the widget, also before there is anything`() {
        assertEquals(emptyList<Any>(), db.read("SELECT * FROM messages")); assertTrue(!file.exists())
        run("CREATE TABLE messages (id TEXT, account TEXT, folder TEXT, date INTEGER, unread INTEGER, snoozed INTEGER, deleted INTEGER, json TEXT)" to listOf())
        for (i in 1..8) run("INSERT INTO messages VALUES (?, 'a1', ?, ?, ?, NULL, ?, ?)" to listOf("m$i", if (i == 8) "sent" else "inbox", i * 1000, i % 2, if (i == 7) 1 else 0, """{"from":{"name":"","email":"p$i@example.com"},"subject":"S$i"}"""))
        val (unread, list) = Widget.newest(db)
        assertEquals(3, unread); assertEquals(listOf("m6", "m5", "m4", "m3", "m2"), list.map { it.id })
        assertEquals("p6@example.com", list[0].from); assertEquals(listOf(false, true, false, true, false), list.map { it.unread })
    }
}
