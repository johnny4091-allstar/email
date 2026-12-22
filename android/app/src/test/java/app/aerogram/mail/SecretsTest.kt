package app.aerogram.mail

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.File
import java.security.KeyStoreException
import java.security.UnrecoverableKeyException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

@RunWith(RobolectricTestRunner::class)
class SecretsTest {
    @get:Rule val folder = TemporaryFolder()
    private val file by lazy { File(folder.root, "secrets.json") }
    /** Stands for the phone's Keystore. */
    private class Pocket : Keys {
        var key: SecretKey? = null; var trouble: Exception? = null; var times = 0
        override fun get(): SecretKey? { trouble?.let { if (times-- > 0) throw it }; return key }
        override fun make(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also { key = it }
    }
    private val keys = Pocket()
    private fun fresh() = Secrets(file, keys)

    @Test fun `keeps a password over a restart, locked`() {
        fresh().run { set("imap a1", "pässword 🔑"); set("two", "2"); remove("two") }
        assertEquals("pässword 🔑", fresh().get("imap a1")); assertNull(fresh().get("two")); assertNull(fresh().get("never"))
        assertTrue(!file.readText().contains("ssword"))
        val before = JSONObject(file.readText()).getString("imap a1"); fresh().set("imap a1", "pässword 🔑")
        assertTrue("never the same twice", before != JSONObject(file.readText()).getString("imap a1"))
    }
    @Test fun `a lost key means signing in again, and saving works at once`() {
        fresh().set("a", "1"); keys.key = null
        fresh().run { assertNull(get("a")); set("a", "2"); assertEquals("2", get("a")) }
        fresh().set("b", "3"); keys.make()
        fresh().run { assertNull(get("a")); set("a", "4"); assertEquals("4", get("a")); assertNull(get("b")) }
    }
    @Test fun `a key that comes back opens everything again`() {
        fresh().set("a", "1"); val key = keys.key; keys.key = null
        assertNull(fresh().get("a")); keys.key = key
        assertEquals("1", fresh().get("a"))
    }
    @Test fun `a busy Keystore is asked again, and forgets nothing`() {
        fresh().set("a", "1"); keys.trouble = KeyStoreException("busy"); keys.times = 2
        assertEquals("1", fresh().get("a"))
        keys.times = 99
        assertEquals("busy", assertThrows(Trouble::class.java) { fresh().get("a") }.code)
        keys.times = 0; assertEquals("1", fresh().get("a"))
        keys.trouble = UnrecoverableKeyException(); keys.times = 99; assertNull(fresh().get("a"))
    }
    @Test fun `an entry opens under its own name only`() {
        fresh().run { set("mine", "1"); set("yours", "2") }
        val o = JSONObject(file.readText()); file.writeText(JSONObject().put("mine", o.get("yours")).put("yours", o.get("mine")).toString())
        assertNull(fresh().get("mine")); assertNull(fresh().get("yours"))
    }
    @Test fun `a damaged file does not stop the app`() { file.writeText("{ half"); fresh().run { assertNull(get("a")); set("a", "1") }; assertEquals("1", fresh().get("a")) }
}
