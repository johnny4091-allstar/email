package app.aerogram.mail

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import android.util.Log
import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import java.io.File
import java.time.Instant
import java.util.concurrent.Executor
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** One process, one of everything. */
class App : Application() {
    val main = Handler(Looper.getMainLooper())
    val threads: ExecutorService = Executors.newCachedThreadPool { Thread(it, "aerogram").apply { isDaemon = true } }
    val dbThread: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "database") }
    val keyThread: Executor = Executors.newSingleThreadExecutor { Thread(it, "secrets") }
    private val logThread = Executors.newSingleThreadExecutor()

    /** Mail, files and passwords: a folder Android never puts into a backup. */
    val private: File by lazy { File(noBackupFilesDir, "mail") }
    val prefs: SharedPreferences by lazy { getSharedPreferences("shell", Context.MODE_PRIVATE) }
    val database by lazy { Database(File(private, "mail.db")) }
    val store by lazy { Store(File(private, "files")) }
    val secrets by lazy { Secrets(File(private, "secrets.json"), PhoneKeys) { log("warn", it) } }
    val http: OkHttpClient by lazy { OkHttpClient.Builder().cookieJar(CookieJar.NO_COOKIES).cache(null).connectionPool(ConnectionPool(5, 1, TimeUnit.MINUTES)).connectTimeout(15, TimeUnit.SECONDS).pingInterval(30, TimeUnit.SECONDS).build() }
    val web by lazy { Web(http, File(cacheDir, "spool"), "Aerogram/${BuildConfig.VERSION_NAME}", { log("warn", it) }) { connected() } }
    val updater by lazy { Updater(File(noBackupFilesDir, "updates"), http) { connected() } }

    val engine by lazy { Engine(this) }
    val signIn by lazy { SignIn(this) }
    val google by lazy { Google(this) }
    val notices by lazy { Notices(this) }
    /** The visible part, while there is one. Main thread only. */
    var screen: MainActivity? = null
    val visible get() = screen?.shown == true

    @Volatile var online = true
        private set

    override fun onCreate() {
        super.onCreate()
        threads.execute { quietly { Store.tidy(this) }; notices.prepare(); Background.plan(this) }
        watchNetwork()
    }

    private val net by lazy { getSystemService(ConnectivityManager::class.java) }
    private fun can(n: Network?) = n != null && net?.getNetworkCapabilities(n)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    private var current: Network? = null; private var able = true
    private var blocked = false // Android gives this app no network for now, as it does in the background
    private fun now() { val yes = able && !blocked; if (online != yes) { online = yes; if (yes) fresh("online") else engine.tell("offline") } }

    private fun watchNetwork() {
        val net = net ?: return
        able = can(net.activeNetwork); online = able
        runCatching {
            net.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(n: Network) { val other = current != null && current != n; current = n; if (other) { blocked = false; if (online) fresh("resume") } }
                override fun onCapabilitiesChanged(n: Network, c: NetworkCapabilities) { able = c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET); now() }
                override fun onBlockedStatusChanged(n: Network, yes: Boolean) { blocked = yes; now() }
                override fun onLost(n: Network) { able = false; now() }
            }, main)
        }.onFailure { log("warn", "network: ${it.javaClass.simpleName}") }
    }

    /** Android's news about the network can come late or not at all. Before anybody gives up for want of a connection, we look ourselves. Any thread. */
    fun connected(): Boolean {
        if (online) return true
        if (!runCatching { can(net?.activeNetwork) }.getOrDefault(false)) return false // Android names no network either while it holds this app back
        main.post { able = true; blocked = false; now() }
        return true
    }
    /** The app comes to the front: what was missed meanwhile is made up for. Main thread. */
    fun awake() { connected(); fresh("resume") }

    /** Lines that lie open from before may be dead without anybody having noticed. They go first, then the engine hears of it. Any thread. */
    fun fresh(news: String) = threads.execute { quietly { http.connectionPool.evictAll() }; engine.tell(news) }

    /** Technical lines only, never addresses, content or secrets. A small file, for when something has to be looked into. */
    fun log(level: String, text: String) {
        if (BuildConfig.DEBUG) Log.println(if (level == "error") Log.ERROR else Log.INFO, "Aerogram", text)
        logThread.execute {
            quietly {
                val f = File(private, "log.txt")
                private.mkdirs()
                if (f.length() > 500_000) f.renameTo(File(private, "log.old.txt"))
                f.appendText("${Instant.now()} $level ${text.take(2000)}\n")
            }
        }
    }

    /** `[{ id, name }]` of the accounts, as the engine saved them. */
    fun accounts(): List<Pair<String, String>> = dbThread.submit<List<Pair<String, String>>> {
        database.read("SELECT id, json FROM accounts ORDER BY pos").map { (id, j) -> val o = org.json.JSONObject(j as String); id as String to (o.optString("label").ifBlank { o.optString("email") }).ifBlank { "Mail" } }
    }.get()
}
val Context.app get() = applicationContext as App
