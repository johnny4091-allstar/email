package app.aerogram.mail

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Where the key lives that locks the passwords. In the app this is the phone's Keystore, which never hands the key out. */
interface Keys {
    fun get(): SecretKey?
    fun make(): SecretKey
}
object PhoneKeys : Keys {
    private const val NAME = "aerogram-secrets"; private const val STORE = "AndroidKeyStore"
    override fun get(): SecretKey? = KeyStore.getInstance(STORE).apply { load(null) }.getKey(NAME, null) as SecretKey?
    override fun make(): SecretKey = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE).run {
        init(KeyGenParameterSpec.Builder(NAME, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
        generateKey()
    }
}

/**
 * Passwords and tokens, each locked with AES-GCM and bound to its name, in one small file outside every backup.
 * When the phone has lost the key (it happens after some repairs and system updates) `get` says null, and the engine asks the
 * person to sign in again. Nothing is thrown away for that: some phones find their key again, or open an entry at the next try.
 */
class Secrets(private val file: File, private val keys: Keys, private val waits: LongArray = longArrayOf(0, 100, 400, 1500), private val log: (String) -> Unit = {}) {
    private val store = AtomicFile(file)
    private var known: MutableMap<String, String>? = null

    @Synchronized fun get(name: String): String? {
        val sealed = all()[name] ?: return null
        var last: Exception? = null
        for (wait in waits) {
            if (wait > 0) Thread.sleep(wait)
            val key = present() ?: run { log("secrets: the key is gone"); return null }
            try { return open(key, name, sealed) } catch (e: Exception) { last = e }
        }
        if (!hopeless(last!!)) throw busy(last)
        log("secrets: an entry cannot be opened (${last.javaClass.simpleName})")
        return null
    }
    @Synchronized fun set(name: String, value: String) {
        // A new key takes the place of the old one, and with that every other entry is lost. So only when the old one is gone for certain.
        val key = present() ?: steady { keys.make() }!!
        val sealed = try { seal(key, name, value) } catch (_: KeyPermanentlyInvalidatedException) { seal(steady { keys.make() }!!, name, value) } catch (e: Exception) { throw busy(e) }
        all()[name] = sealed; save()
    }
    @Synchronized fun remove(name: String) { if (all().remove(name) != null) save() }

    private fun hopeless(e: Exception) = e is AEADBadTagException || e is KeyPermanentlyInvalidatedException || e.cause is AEADBadTagException
    private fun busy(e: Exception) = Trouble("busy", "The phone could not open its password store. Please try again.", e)
    /** The key. When something was locked with it before, a phone that says it has none is asked again: some say so while they are busy. */
    private fun present(): SecretKey? {
        steady { keys.get() }?.let { return it }
        if (all().isEmpty()) return null
        for (wait in waits.drop(1)) { Thread.sleep(wait); steady { keys.get() }?.let { log("secrets: the key was found at a later try"); return it } }
        return null
    }
    /** The Keystore of some phones is busy right after a start. That is no reason to forget a password. */
    private fun steady(job: () -> SecretKey?): SecretKey? {
        var last: Exception? = null
        for (wait in waits) {
            if (wait > 0) Thread.sleep(wait)
            try { return job() } catch (e: Exception) { last = e }
        }
        if (last is UnrecoverableKeyException) return null // it is there but damaged: the same as gone
        throw busy(last!!)
    }
    private fun all(): MutableMap<String, String> = known ?: run {
        val o = try { JSONObject(String(store.readFully())) } catch (_: FileNotFoundException) { JSONObject() } catch (_: org.json.JSONException) { log("secrets: file unreadable"); JSONObject() }
        o.keys().asSequence().associateWithTo(LinkedHashMap()) { o.getString(it) }.also { known = it }
    }
    private fun save() {
        file.parentFile?.mkdirs()
        val to = store.startWrite()
        try { to.write(json(known).toByteArray()); store.finishWrite(to) } catch (e: Exception) { store.failWrite(to); known = null; throw Trouble("quota", "The phone could not save the password. Is there free space?", e) }
    }
    private fun seal(key: SecretKey, name: String, value: String): String {
        val c = Cipher.getInstance(KIND); c.init(Cipher.ENCRYPT_MODE, key); c.updateAAD(name.toByteArray())
        return Base64.encodeToString(byteArrayOf(c.iv.size.toByte()) + c.iv + c.doFinal(value.toByteArray()), Base64.NO_WRAP)
    }
    private fun open(key: SecretKey, name: String, sealed: String): String {
        val b = Base64.decode(sealed, Base64.NO_WRAP); val n = b[0].toInt()
        val c = Cipher.getInstance(KIND); c.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, b, 1, n)); c.updateAAD(name.toByteArray())
        return String(c.doFinal(b, 1 + n, b.size - 1 - n))
    }
    private companion object { const val KIND = "AES/GCM/NoPadding" }
}
