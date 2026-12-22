package app.aerogram.mail

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.text.format.DateUtils
import android.view.View
import android.widget.RemoteViews
import org.json.JSONObject

/** The home screen: how many messages are unread and the newest five. Read from the database, so it is right without starting the engine. */
class Widget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) { val wait = goAsync(); draw(context.app, ids) { wait.finish() } }
    override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) = onUpdate(context, manager, intArrayOf(id))

    companion object {
        private val ROWS = intArrayOf(R.id.row1, R.id.row2, R.id.row3, R.id.row4, R.id.row5)
        class Item(val id: String, val account: String, val unread: Boolean, val from: String, val subject: String, val date: Long)

        fun refresh(app: App) {
            val ids = runCatching { AppWidgetManager.getInstance(app).getAppWidgetIds(ComponentName(app, Widget::class.java)) }.getOrNull() ?: return
            if (ids.isNotEmpty()) draw(app, ids) {}
        }
        fun newest(db: Database): Pair<Int, List<Item>> {
            val unread = (db.read("SELECT COUNT(*) FROM messages WHERE folder = 'inbox' AND unread = 1 AND deleted = 0").firstOrNull()?.get(0) as? Long ?: 0L).toInt()
            val list = db.read("SELECT id, account, unread, date, json FROM messages WHERE folder = 'inbox' AND deleted = 0 AND snoozed IS NULL ORDER BY date DESC LIMIT 5").map { (id, account, new, date, j) ->
                val o = JSONObject(j as String); val from = o.optJSONObject("from")
                Item(id as String, account as String, new == 1L, from?.optString("name").orEmpty().ifBlank { from?.optString("email").orEmpty() }, o.optString("subject"), date as Long)
            }
            return unread to list
        }
        private fun draw(app: App, ids: IntArray, done: () -> Unit) = app.dbThread.execute {
            try {
                val (unread, list) = newest(app.database); val manager = AppWidgetManager.getInstance(app)
                for (id in ids) manager.updateAppWidget(id, views(app, unread, list, manager.getAppWidgetOptions(id).getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 180)))
            } catch (e: Exception) { app.log("warn", "widget: ${e.javaClass.simpleName}") } finally { done() }
        }
        fun views(app: Context, unread: Int, list: List<Item>, height: Int): RemoteViews {
            fun go(i: Intent, n: String) = PendingIntent.getActivity(app, 0, i.setData(Uri.fromParts("widget", n, null)), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val v = RemoteViews(app.packageName, R.layout.widget)
            v.setTextViewText(R.id.count, if (unread == 0) app.getString(R.string.widget_none) else app.resources.getQuantityString(R.plurals.widget_unread, unread, unread))
            v.setOnClickPendingIntent(R.id.head, go(MainActivity.show(app, "", ""), "open"))
            v.setOnClickPendingIntent(R.id.write, go(MainActivity.write(app), "write"))
            val room = ((height - 56) / 46).coerceIn(0, ROWS.size)
            v.setViewVisibility(R.id.empty, if (list.isEmpty()) View.VISIBLE else View.GONE)
            ROWS.forEachIndexed { i, row ->
                val m = list.getOrNull(i)?.takeIf { i < room }
                v.setViewVisibility(row, if (m == null) View.GONE else View.VISIBLE)
                v.removeAllViews(row)
                if (m == null) return@forEachIndexed
                val line = RemoteViews(app.packageName, if (m.unread) R.layout.widget_unread else R.layout.widget_read)
                line.setTextViewText(R.id.from, m.from.take(80)); line.setTextViewText(R.id.subject, m.subject.take(120).ifBlank { app.getString(R.string.no_subject) })
                line.setTextViewText(R.id.time, DateUtils.formatDateTime(app, m.date, if (DateUtils.isToday(m.date)) DateUtils.FORMAT_SHOW_TIME else DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH or DateUtils.FORMAT_NO_YEAR))
                v.addView(row, line)
                v.setOnClickPendingIntent(row, go(MainActivity.show(app, m.id, m.account), "row$i"))
            }
            return v
        }
    }
}
