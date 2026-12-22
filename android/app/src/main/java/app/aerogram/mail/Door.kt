package app.aerogram.mail

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Bundle

/**
 * Where everything from outside comes in: mailto links, shared texts and files, and the browser after signing in.
 * It shows nothing and hands over to the one activity, so there is never a second interface in another app's task.
 */
class Door : Activity() {
    override fun onCreate(saved: Bundle?) {
        super.onCreate(saved)
        val came = intent ?: Intent(); val url = came.data
        val to = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (url != null && url.scheme?.lowercase() in setOf("msauth", packageName)) app.signIn.returned(url)
        else if (came.action in setOf(Intent.ACTION_VIEW, Intent.ACTION_SENDTO, Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE)) {
            to.setAction(ACTION).putExtra(Intent.EXTRA_INTENT, Share.clean(came))
            // The right to read shared files belongs to the activity that got them: pass it on.
            val files = Share.files(came)
            if (files.isNotEmpty()) { to.clipData = ClipData.newRawUri(null, files[0]).apply { files.drop(1).forEach { addItem(ClipData.Item(it)) } }; to.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        }
        try { startActivity(to) } catch (e: SecurityException) { // files we may not read ourselves
            app.log("warn", "share: no right to a file"); to.clipData = null; to.flags = to.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION.inv(); startActivity(to)
        }
        finish()
    }
    companion object { const val ACTION = "app.aerogram.mail.WRITE" }
}

/** What other apps share, as the fields of a new message. All of it is a stranger's text: one line where one line belongs, limits everywhere. */
object Share {
    private const val MOST = 50
    @Suppress("DEPRECATION") // the typed calls crash on Android 13 for some senders
    fun files(i: Intent): List<Uri> {
        val given = when (i.action) {
            Intent.ACTION_SEND -> listOfNotNull(i.extras?.get(Intent.EXTRA_STREAM) as? Uri)
            Intent.ACTION_SEND_MULTIPLE -> (i.extras?.get(Intent.EXTRA_STREAM) as? List<*>)?.filterIsInstance<Uri>().orEmpty()
            else -> emptyList()
        }
        val clip = if (given.isEmpty() && i.action in setOf(Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE)) i.clipData?.let { c -> List(c.itemCount) { c.getItemAt(it).uri }.filterNotNull() }.orEmpty() else emptyList()
        return (given + clip).filter { it.scheme == "content" }.distinct().take(MOST)
    }
    /** Only what `read` needs, so nothing else travels on. */
    fun clean(i: Intent): Intent = Intent(i.action).apply {
        if (i.data?.scheme.equals("mailto", true)) data = i.data
        for (k in listOf(Intent.EXTRA_EMAIL, Intent.EXTRA_CC, Intent.EXTRA_BCC)) list(i, k).takeIf { it.isNotEmpty() }?.let { putExtra(k, it.toTypedArray()) }
        putExtra(Intent.EXTRA_SUBJECT, (text(i, Intent.EXTRA_SUBJECT) ?: text(i, Intent.EXTRA_TITLE)).orEmpty().take(2000))
        putExtra(Intent.EXTRA_TEXT, text(i, Intent.EXTRA_TEXT).orEmpty().take(100_000))
        putExtra(Intent.EXTRA_STREAM, ArrayList(files(i)))
    }
    @Suppress("DEPRECATION")
    fun sent(i: Intent): List<Uri> = (i.extras?.get(Intent.EXTRA_STREAM) as? List<*>)?.filterIsInstance<Uri>().orEmpty()
    private fun text(i: Intent, k: String): String? = runCatching { i.getCharSequenceExtra(k)?.toString() }.getOrNull()
    private fun list(i: Intent, k: String): List<String> = runCatching { i.getStringArrayExtra(k)?.toList() ?: i.getStringArrayListExtra(k)?.toList() ?: i.getStringExtra(k)?.split(',') }.getOrNull().orEmpty().map(::oneLine).filter { it.isNotEmpty() }.take(200)

    /** The fields of the letter, without its files. */
    fun fields(i: Intent): Map<String, Any> {
        val link = i.dataString?.let(::mailto)
        @Suppress("UNCHECKED_CAST") fun people(key: String, extra: String) = ((link?.get(key) as? List<String>).orEmpty() + list(i, extra)).distinct()
        fun first(key: String, extra: String) = (link?.get(key) as? String)?.takeIf { it.isNotEmpty() } ?: text(i, extra).orEmpty()
        return mapOf("to" to people("to", Intent.EXTRA_EMAIL), "cc" to people("cc", Intent.EXTRA_CC), "bcc" to people("bcc", Intent.EXTRA_BCC), "subject" to oneLine(first("subject", Intent.EXTRA_SUBJECT)), "body" to first("body", Intent.EXTRA_TEXT))
    }
}
