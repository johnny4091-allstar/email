package app.aerogram.mail

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationChannelGroup
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import org.json.JSONObject
import java.util.UUID

/**
 * Notifications. Each account has a channel of its own, so people choose sound and silence per account in Android's settings.
 * New mail of one account forms a group; on the lock screen only "New message" shows unless the person allows more.
 */
class Notices(private val app: App) {
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val post = NotificationManagerCompat.from(app)

    /** Channels follow the accounts: new ones appear, renamed ones change, removed ones go. Not on the main thread. */
    fun prepare() {
        manager.createNotificationChannelGroup(NotificationChannelGroup(ACCOUNTS, app.getString(R.string.channel_group)))
        channel(REMIND, R.string.channel_reminders, NotificationManager.IMPORTANCE_HIGH)
        channel(TROUBLE, R.string.channel_trouble, NotificationManager.IMPORTANCE_DEFAULT)
        channel(QUIET, R.string.channel_checking, NotificationManager.IMPORTANCE_MIN)
        val accounts = runCatching { app.accounts() }.getOrDefault(emptyList())
        for ((id, name) in accounts) mail(id, name)
        if (accounts.isNotEmpty()) manager.notificationChannels.filter { it.id.startsWith(MAIL) && accounts.none { a -> MAIL + a.first == it.id } }.forEach { manager.deleteNotificationChannel(it.id) }
    }
    private fun channel(id: String, name: Int, importance: Int) = manager.createNotificationChannel(NotificationChannel(id, app.getString(name), importance).apply { if (importance == NotificationManager.IMPORTANCE_MIN) setShowBadge(false) })
    private fun mail(id: String, name: String) = manager.createNotificationChannel(NotificationChannel(MAIL + id, name, NotificationManager.IMPORTANCE_DEFAULT).apply { group = ACCOUNTS; lockscreenVisibility = Notification.VISIBILITY_PRIVATE; enableLights(true); lightColor = COLOR })

    /** `{ id, title, body, account, message, event, start, actions: [{ id, title }], silent }` */
    fun show(o: JSONObject) {
        val id = o.optString("id"); if (id.isEmpty()) return
        app.threads.execute {
            val account = o.optString("account"); val message = o.optString("message"); // `send-…`: a letter that could not be sent. It must not look like new mail, nor disappear in its group.
            val isMail = (message.isNotEmpty() || id.startsWith(Peek.ID)) && account.isNotEmpty() && !id.startsWith("send-")
            val name = if (account.isEmpty()) "" else runCatching { app.accounts() }.getOrNull()?.firstOrNull { it.first == account }?.second ?: o.optString("accountName")
            val channel = if (isMail) MAIL + account else if (account.isEmpty() || o.optString("event").isNotEmpty()) REMIND else TROUBLE // a calendar reminder names its account too
            if (isMail && manager.getNotificationChannel(channel) == null) mail(account, name.ifEmpty { app.getString(R.string.app_name) })
            app.main.post { build(o, id, account, message, isMail, name, channel) }
        }
    }
    private fun build(o: JSONObject, id: String, account: String, message: String, isMail: Boolean, name: String, channel: String) {
        if (!allowed()) return
        val group = MAIL + account
        // Android shows about 50 notifications of an app and drops the rest: keep the newest, the summary counts them all.
        if (isMail) mine(group).sortedBy { it.postTime }.dropLast(MOST - 1).forEach { post.cancel(it.tag, ONE) }
        val title = o.optString("title").take(200); val body = o.optString("body").take(1000)
        val b = NotificationCompat.Builder(app, channel).setSmallIcon(R.drawable.ic_notice).setColor(COLOR).setContentTitle(title).setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body)).setAutoCancel(true).setSilent(o.optBoolean("silent")).setWhen(System.currentTimeMillis()).setShowWhen(true)
            .setContentIntent(open(id, message, account, o.optString("event"), o.optLong("start"))).setCategory(if (isMail) NotificationCompat.CATEGORY_EMAIL else if (channel == REMIND) NotificationCompat.CATEGORY_REMINDER else NotificationCompat.CATEGORY_ERROR)
        if (isMail) {
            b.setSubText(name).setGroup(group).setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN).setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setPublicVersion(NotificationCompat.Builder(app, channel).setSmallIcon(R.drawable.ic_notice).setColor(COLOR).setContentTitle(app.getString(R.string.new_message)).setContentText(name).build())
        }
        o.optJSONArray("actions")?.let { a -> for (i in 0 until minOf(a.length(), 3)) a.optJSONObject(i)?.let { x -> b.addAction(action(id, message, account, x.optString("id"), x.optString("title"))) } }
        put(id, b.build())
        if (isMail) summary(account, name, channel)
    }
    private fun summary(account: String, name: String, channel: String) {
        val group = MAIL + account
        put("$SUMMARY$account", NotificationCompat.Builder(app, channel).setSmallIcon(R.drawable.ic_notice).setColor(COLOR).setGroup(group).setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN).setSubText(name).setAutoCancel(true).setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setNumber(app.prefs.getInt(UNREAD, 0)).setContentIntent(open("$SUMMARY$account", "", account)).build())
    }
    private fun action(note: String, message: String, account: String, id: String, title: String): NotificationCompat.Action {
        val i = Intent(app, NoticeButton::class.java).setData(Uri.fromParts("notice", "$note/$id", null)).putExtra("note", note).putExtra("message", message).putExtra("account", account).putExtra("action", id)
        val reply = id == "reply"
        // Only the reply has to be changeable: Android adds the typed text to it.
        val go = PendingIntent.getBroadcast(app, 0, i, PendingIntent.FLAG_UPDATE_CURRENT or if (reply && Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else if (reply) 0 else PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Action.Builder(0, title.take(40), go).setShowsUserInterface(false).setAuthenticationRequired(id != "read").apply {
            if (reply) addRemoteInput(RemoteInput.Builder(REPLY).setLabel(title).build()).setAllowGeneratedReplies(false).setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
            when (id) { "archive" -> setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_ARCHIVE); "delete", "trash" -> setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_DELETE); "read" -> setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ) }
        }.build()
    }
    private fun open(id: String, message: String, account: String, event: String = "", start: Long = 0): PendingIntent = PendingIntent.getActivity(app, 0, MainActivity.show(app, message, account, event, start).setData(Uri.fromParts("notice", id, null)), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

    @Suppress("MissingPermission") // `allowed` has just looked
    private fun put(tag: String, n: Notification) { if (allowed()) runCatching { post.notify(tag, ONE, n) }.onFailure { app.log("warn", "notification: ${it.javaClass.simpleName}") } }
    private fun mine(group: String) = manager.activeNotifications.filter { it.notification.group == group && it.tag?.startsWith(SUMMARY) != true }

    fun dismiss(id: String) {
        val group = manager.activeNotifications.firstOrNull { it.tag == id }?.notification?.group
        post.cancel(id, ONE)
        if (group != null && mine(group).none { it.tag != id }) post.cancel(SUMMARY + group.removePrefix(MAIL), ONE)
    }
    fun dismissAll(start: String) = manager.activeNotifications.mapNotNull { it.tag }.filter { it.startsWith(start) }.forEach(::dismiss)
    /** Android has no number of its own for an app: launchers take it from the notifications, the widget shows it. */
    fun count(unread: Int) {
        val before = app.prefs.getInt(UNREAD, -1)
        app.prefs.edit().putInt(UNREAD, unread).apply()
        if (unread == 0 && before != 0) manager.activeNotifications.filter { it.tag?.startsWith(SUMMARY) == true }.forEach { if (mine(it.notification.group ?: "").isEmpty()) post.cancel(it.tag, ONE) }
        Widget.refresh(app)
    }

    fun allowed() = post.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 33 || app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
    /** While Android 10 and 11 check for mail on time they want something to be visible. */
    fun checking(): Notification = NotificationCompat.Builder(app, QUIET).setSmallIcon(R.drawable.ic_notice).setColor(COLOR).setContentTitle(app.getString(R.string.checking)).setSilent(true).setOngoing(true).build()

    companion object {
        const val REPLY = "text"; const val UNREAD = "unread"
        private const val ACCOUNTS = "accounts"; private const val MAIL = "mail/"; private const val SUMMARY = "summary/"; private const val REMIND = "reminders"; private const val TROUBLE = "trouble"; private const val QUIET = "checking"
        private const val ONE = 1; private const val MOST = 24; private const val COLOR = 0xFF0E8F7E.toInt()
    }
}

/** A button in a notification: Archive, Delete, Mark as read, or a reply typed right there. */
class NoticeButton : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.app; val action = intent.getStringExtra("action") ?: return; val message = intent.getStringExtra("message") ?: return
        val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(Notices.REPLY)?.toString()
        if (action == "reply" && text.isNullOrBlank()) return
        app.notices.dismiss(intent.getStringExtra("note").orEmpty())
        // Kept by WorkManager until the engine has done it, also when the phone is switched off now. The key lets the engine see that it had it before.
        Background.press(app, message, intent.getStringExtra("account").orEmpty(), action, text, UUID.randomUUID().toString())
    }
}
