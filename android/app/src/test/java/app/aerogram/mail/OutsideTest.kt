package app.aerogram.mail

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import java.io.File

/** What other apps send us. */
@RunWith(RobolectricTestRunner::class)
class OutsideTest {
    @get:Rule val folder = TemporaryFolder()
    private val context get() = ApplicationProvider.getApplicationContext<Context>()
    class Photos : ContentProvider() {
        override fun onCreate() = true
        override fun query(u: Uri, p: Array<String>?, s: String?, a: Array<String>?, o: String?): Cursor = MatrixCursor(arrayOf(OpenableColumns.DISPLAY_NAME)).apply { addRow(arrayOf(NAME)) }
        override fun getType(u: Uri) = "image/png"
        override fun openFile(u: Uri, mode: String): ParcelFileDescriptor = File(context!!.cacheDir, "photo").apply { writeBytes(ByteArray(SIZE) { it.toByte() }) }.let { ParcelFileDescriptor.open(it, ParcelFileDescriptor.MODE_READ_ONLY) }
        override fun insert(u: Uri, v: ContentValues?) = null
        override fun delete(u: Uri, s: String?, a: Array<String>?) = 0
        override fun update(u: Uri, v: ContentValues?, s: String?, a: Array<String>?) = 0
        companion object { var NAME = "../holiday"; var SIZE = 100_000 }
    }
    private val photo = Uri.parse("content://photos/1")

    @Test fun `shared text and files`() {
        val i = Intent(Intent.ACTION_SEND_MULTIPLE).setType("image/*").putExtra(Intent.EXTRA_SUBJECT, "Look\r\nBcc: x@example.com").putExtra(Intent.EXTRA_TEXT, "Two\nlines").putExtra(Intent.EXTRA_EMAIL, arrayOf("a@example.com"))
            .putExtra(Intent.EXTRA_STREAM, arrayListOf(photo, Uri.parse("file:///data/data/app.aerogram.mail/no_backup/mail/secrets.json"), photo)).putExtra("other", "x")
        val clean = Share.clean(i)
        assertEquals(listOf(photo), Share.sent(clean)); assertFalse(clean.hasExtra("other"))
        val f = Share.fields(clean); assertEquals("Look  Bcc: x@example.com", f["subject"]); assertEquals("Two\nlines", f["body"]); assertEquals(listOf("a@example.com"), f["to"])
    }
    @Test fun `mailto with extras of the sender`() {
        val f = Share.fields(Share.clean(Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:a@example.com?subject=S")).putExtra(Intent.EXTRA_CC, arrayOf("b@example.com")).putExtra(Intent.EXTRA_SUBJECT, "other").putExtra(Intent.EXTRA_TEXT, "text")))
        assertEquals(mapOf("to" to listOf("a@example.com"), "cc" to listOf("b@example.com"), "bcc" to emptyList<String>(), "subject" to "S", "body" to "text"), f)
        assertTrue(Share.files(Intent(Intent.ACTION_VIEW, photo).putExtra(Intent.EXTRA_STREAM, photo)).isEmpty()) // a link brings no files
    }
    @Test fun `copies a file under a safe name`() {
        Robolectric.buildContentProvider(Photos::class.java).create("photos")
        val store = Store(File(folder.root, "files")); val got = store.take(context.contentResolver, photo)
        assertEquals("_holiday", (got["name"] as String).substringBefore('.')); assertEquals("image/png", got["type"]); assertEquals(100_000L, got["size"]); assertEquals(100_000, store.read(got["id"] as String).size)
        assertEquals("toobig", assertThrows(Trouble::class.java) { store.take(context.contentResolver, photo, most = 1000) }.code); assertEquals(1, File(folder.root, "files").list()!!.size)
    }
    @Test fun `nobody gets at our own files through a share`() {
        val store = Store(File(folder.root, "files"))
        for (u in listOf("content://app.aerogram.mail.files/shown/x", "content://0@app.aerogram.mail.files/shown/x", "file:///etc/hosts", "https://example.com")) assertEquals(u, "refused", assertThrows(Trouble::class.java) { store.take(context.contentResolver, Uri.parse(u)) }.code)
        for (id in listOf("../x", "", "a/b", "a.b", "x".repeat(121))) assertEquals("invalid", assertThrows(Trouble::class.java) { store.file(id) }.code)
    }
    @Test fun `sign-in answers`() {
        val ms = Uri.parse("msauth://app.aerogram.mail/abc%2Fd%3D"); val own = Uri.parse("app.aerogram.mail:/oauth/yahoo")
        assertTrue(SignIn.matches(Uri.parse("msauth://app.aerogram.mail/abc%2Fd%3D?code=1&state=2"), ms)); assertTrue(SignIn.matches(Uri.parse("app.aerogram.mail:/oauth/yahoo?code=1"), own))
        for (u in listOf("msauth://app.aerogram.mail/other?code=1", "msauth://evil/abc%2Fd%3D", "app.aerogram.mail:/oauth/yahoo?code=1")) assertFalse(u, SignIn.matches(Uri.parse(u), ms))
        assertFalse(SignIn.matches(Uri.parse("app.aerogram.mail:/oauth/other?code=1"), own))
    }
}
