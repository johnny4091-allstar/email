package app.aerogram.mail

import android.app.ActivityManager
import android.app.AlarmManager
import android.app.PendingIntent
import android.app.usage.UsageStatsManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.PowerManager
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import org.json.JSONObject
import java.util.concurrent.CancellationException
import java.util.concurrent.TimeUnit

/**
 * What happens while the app is closed: a check for mail every 15 minutes at the earliest, and the engine's own time (scheduled
 * mail, snoozes, reminders). There is no lasting connection and no foreground service, see docs/ANDROID-BUILD.md for why.
 */
object Background {
    private const val AT = "alarm"; private const val DEAD = "runs-without-page"
    /** Did the hidden page start in this background run? Counted, because Android does not promise it on every phone. */
    fun page(app: App, started: Boolean) = app.prefs.edit().putInt(DEAD, if (started) 0 else app.prefs.getInt(DEAD, 0) + 1).apply()
    /** Three runs in a row without a page: on this phone the engine works only while the app is open. */
    fun pageless(c: Context) = c.app.prefs.getInt(DEAD, 0) >= 3
    /** The shortest time Android allows between two checks. Doing it again keeps the rhythm that runs. */
    fun plan(app: App) {
        val work = PeriodicWorkRequestBuilder<Check>(15, TimeUnit.MINUTES).setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()).setInputData(Data.Builder().putString("reason", "mail").build()).build()
        runCatching { WorkManager.getInstance(app).enqueueUniquePeriodicWork("mail", ExistingPeriodicWorkPolicy.UPDATE, work) }.onFailure { app.log("error", "background: ${it.javaClass.simpleName}") }
    }

    private fun now(app: App, name: String, policy: ExistingWorkPolicy, data: Data) {
        val work = OneTimeWorkRequestBuilder<Check>().setInputData(data).setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST).setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
        WorkManager.getInstance(app).enqueueUniqueWork(name, policy, work)
    }
    fun wake(app: App) = now(app, "alarm", ExistingWorkPolicy.KEEP, Data.Builder().putString("reason", "alarm").build())
    /** One after the other, none lost. Not bound to the network: the engine saves the wish and carries it out when it can. */
    fun press(app: App, message: String, account: String, action: String, text: String?, key: String) = now(app, "button-$key", ExistingWorkPolicy.KEEP,
        Data.Builder().putString("reason", "notification").putString("message", message).putString("account", account).putString("action", action).putString("text", text?.take(4000)).putString("key", key).build())

    // --- one alarm -------------------------------------------------------------------------------------------
    fun alarm(app: App, at: Long) { app.prefs.edit().putLong(AT, at).apply(); set(app, at) }
    /** After a restart of the phone, an update of the app or a change of the clock: Android has forgotten the alarm. */
    fun again(app: App) { app.prefs.getLong(AT, 0).takeIf { it > 0 }?.let { set(app, it) } }
    fun rang(app: App) { app.prefs.edit().remove(AT).apply(); set(app, 0); wake(app) }

    private fun set(app: App, at: Long) {
        val clock = app.getSystemService(AlarmManager::class.java)
        fun intent(n: Int) = PendingIntent.getBroadcast(app, n, Intent(app, Alarm::class.java), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val one = intent(1); val two = intent(2)
        clock.cancel(one); clock.cancel(two)
        if (at <= 0) return
        // To the minute: always up to Android 11, later only when the person has lifted the battery limits. We do not ask for the special alarm permission.
        if (Build.VERSION.SDK_INT < 31 || power(app).isIgnoringBatteryOptimizations(app.packageName)) {
            try { return clock.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, one) } catch (_: SecurityException) { /* then as below */ }
        }
        // Otherwise the closest Android allows: within ten minutes while the phone is awake, and one that also works while it sleeps. The first cancels the other.
        clock.setWindow(AlarmManager.RTC_WAKEUP, at, 10 * 60_000L, one)
        clock.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, two)
    }
    private fun power(c: Context) = c.getSystemService(PowerManager::class.java)

    /** 'blocked': the engine does not run in the background. 'saving': the normal case, Android decides when. 'free': the person lifted the limits. */
    fun freedom(c: Context): String {
        val manager = c.getSystemService(ActivityManager::class.java)
        val bucket = runCatching { c.getSystemService(UsageStatsManager::class.java).appStandbyBucket }.getOrDefault(0)
        return when {
            pageless(c) || manager.isBackgroundRestricted || Build.VERSION.SDK_INT >= 30 && bucket == UsageStatsManager.STANDBY_BUCKET_RESTRICTED -> "blocked"
            power(c).isIgnoringBatteryOptimizations(c.packageName) -> "free"
            else -> "saving"
        }
    }
}

class Alarm : BroadcastReceiver() { override fun onReceive(context: Context, intent: Intent) = Background.rang(context.app) }

/** The phone started, the app was updated, or the clock changed. WorkManager looks after its own plans. */
class Again : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action in setOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, Intent.ACTION_TIME_CHANGED, Intent.ACTION_TIMEZONE_CHANGED)) Background.again(context.app)
        if (intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) Updater.arrived(context.app)
    }
}

/** One background run: starts the engine page if there is none, waits for its `done`. */
class Check(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext.app; val reason = inputData.getString("reason") ?: "mail"
        if (reason == "mail") {
            if (app.visible) return Result.success() // the engine is connected and hears of new mail itself
            if (runCatching { app.accounts() }.getOrDefault(emptyList()).isEmpty()) return Result.success()
        }
        val events = if (reason != "notification") emptyList() else listOf("notification" to listOf("message", "account", "action", "text", "key").associateWith { inputData.getString(it) })
        val ran = app.engine.run(reason, events)
        if (ran == Ran.WHOLE) Peek.over(app) else if (ran == Ran.NO_PAGE && reason == "mail") runCatching { Peek(app).look() }.onFailure { if (it is CancellationException) throw it; app.log("warn", "peek: ${it.javaClass.simpleName}") }
        Widget.refresh(app)
        if (ran == Ran.WHOLE || reason == "mail") return Result.success()
        if (runAttemptCount < 5) return Result.retry()
        // Say what was not done, and hand back words someone typed. The next start of the app catches up with what was due.
        val text = inputData.getString("text"); val key = inputData.getString("key")
        val note = if (key == null) JSONObject().put("id", Peek.LATE).put("title", app.getString(R.string.due_late)).put("body", app.getString(R.string.due_late_text))
            else JSONObject().put("id", "send-lost-$key").put("title", app.getString(if (text.isNullOrBlank()) R.string.tap_lost else R.string.reply_lost)).put("body", text.orEmpty().ifBlank { app.getString(R.string.tap_lost_text) }).put("message", inputData.getString("message")).put("account", inputData.getString("account"))
        app.notices.show(note)
        return Result.failure()
    }
    /** Android 10 and 11 run urgent work as a short foreground service, which needs something to show. */
    override suspend fun getForegroundInfo(): ForegroundInfo = applicationContext.app.notices.checking().let { if (Build.VERSION.SDK_INT >= 34) ForegroundInfo(7, it, ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE) else ForegroundInfo(7, it) }
}
