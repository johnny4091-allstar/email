package app.aerogram.mail

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.UiModeManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.IntentSender
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.graphics.Insets
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import java.io.File
import java.util.UUID

/** The app's one screen: the interface page, and what it needs from Android. */
class MainActivity : ComponentActivity(), Face {
    /** `ours`: our own file, filled by the camera. */
    class Picked(val uri: Uri, val ours: Boolean)

    /** On the screen right now. */
    var shown = false
        private set
    private lateinit var root: FrameLayout
    private var view: WebView? = null
    private var link: JavaScriptReplyProxy? = null
    private var shell: Shell? = null
    private var loaded = false
    private var behindBars = false
    private var bars = Insets.NONE
    private var kept: String? = null

    // --- questions to other screens; Android may stop us while they are open ---------------------------------
    private var onPick: ((List<Picked>) -> Unit)? = null
    private var onSave: ((Uri?) -> Unit)? = null
    private var onResult: ((Int, Intent?) -> Unit)? = null
    private var onAsked: (() -> Unit)? = null
    private var camera: String? = null
    private val picker = registerForActivityResult(ActivityResultContracts.StartActivityForResult(), ::picked)
    private val saver = registerForActivityResult(object : ActivityResultContracts.CreateDocument("application/octet-stream") {
        override fun createIntent(context: Context, input: String): Intent = super.createIntent(context, input.substringAfter('\n')).setType(input.substringBefore('\n'))
    }) { uri -> onSave.also { onSave = null }?.invoke(uri) }
    private val sender = registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { r -> onResult.also { onResult = null }?.invoke(r.resultCode, r.data) }
    private val starter = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r -> onResult.also { onResult = null }?.invoke(r.resultCode, r.data) }
    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { onAsked.also { onAsked = null }?.invoke() }

    fun pick(multiple: Boolean, images: Boolean, done: (List<Picked>) -> Unit) {
        onPick?.invoke(emptyList()); onPick = done
        val files = Intent(Intent.ACTION_GET_CONTENT).setType(if (images) "image/*" else "*/*").addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
        val chooser = Intent.createChooser(files, getString(R.string.add_files))
        // The camera app takes the picture, so Aerogram needs no camera permission.
        val photo = File(File(cacheDir, "camera").apply { mkdirs() }, "Photo ${java.text.SimpleDateFormat("yyyy-MM-dd HH.mm.ss", java.util.Locale.ROOT).format(java.util.Date())}.jpg")
        val to = FileProvider.getUriForFile(this, PhoneJobs.FILES, photo)
        camera = to.toString()
        chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, to).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION).apply { clipData = android.content.ClipData.newRawUri(null, to) }))
        try { picker.launch(chooser) } catch (_: ActivityNotFoundException) { onPick = null; done(emptyList()); say(getString(R.string.no_app)) }
    }
    private fun picked(r: ActivityResult) {
        val data = r.data; val photo = camera?.let(Uri::parse); camera = null
        val chosen = if (r.resultCode != Activity.RESULT_OK) emptyList() else (data?.clipData?.let { c -> List(c.itemCount) { c.getItemAt(it).uri } } ?: listOfNotNull(data?.data)).filterNotNull().map { Picked(it, false) }
            .ifEmpty { listOfNotNull(photo?.takeIf { File(File(cacheDir, "camera"), it.lastPathSegment.orEmpty()).length() > 0 }?.let { Picked(it, true) }) }
        val waiting = onPick; onPick = null
        if (waiting != null) return waiting(chosen)
        // Android had stopped the app while the camera was open. The letter is among the drafts; the pictures start a new one instead of getting lost.
        if (chosen.isNotEmpty()) take(chosen, emptyMap())
    }
    fun save(name: String, type: String, done: (Uri?) -> Unit) {
        onSave?.invoke(null); onSave = done
        try { saver.launch("$type\n$name") } catch (_: ActivityNotFoundException) { onSave = null; done(null); say(getString(R.string.no_app)) }
    }
    fun launch(sender0: IntentSender, done: (Int, Intent?) -> Unit) { onResult?.invoke(RESULT_CANCELED, null); onResult = done; sender.launch(IntentSenderRequest.Builder(sender0).build()) }
    fun launch(intent: Intent, done: (Int, Intent?) -> Unit) { onResult?.invoke(RESULT_CANCELED, null); onResult = done; try { starter.launch(intent) } catch (_: ActivityNotFoundException) { onResult = null; done(RESULT_CANCELED, null) } }
    fun askNotifications(done: () -> Unit) {
        val asked = app.prefs.getBoolean(ASKED, false)
        if (app.notices.allowed()) return done()
        // Android shows its question twice at most. After that, or before Android 13, only its settings help.
        if (Build.VERSION.SDK_INT < 33 || asked && !shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) { page("notifications"); return done() }
        app.prefs.edit().putBoolean(ASKED, true).apply()
        onAsked = done; permission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }
    fun say(words: String) = Toast.makeText(this, words, Toast.LENGTH_LONG).show()

    // --- life --------------------------------------------------------------------------------------------------
    override fun onCreate(savedInstanceState: Bundle?) {
        val splash = installSplashScreen()
        super.onCreate(savedInstanceState)
        colours()
        kept = savedInstanceState?.getString("kept"); camera = savedInstanceState?.getString("camera")
        root = FrameLayout(this).apply { setBackgroundResource(R.drawable.night) }
        setContentView(root, ViewGroup.LayoutParams(-1, -1))
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, all -> bars(all) }
        onBackPressedDispatcher.addCallback(this, back)
        val wrong = Pages.problem(this)
        if (wrong != null) return broken(wrong)
        app.screen = this
        val start = android.os.SystemClock.uptimeMillis()
        splash.setKeepOnScreenCondition { !loaded && android.os.SystemClock.uptimeMillis() - start < 4000 }
        open()
        app.engine.attach(this)
        // A letter from outside is taken once, not again when Android brings the app back from its list.
        if (savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) came(intent)
    }
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); came(intent) }
    override fun onStart() { super.onStart(); shown = true; view?.onResume(); app.engine.tell("resume") }
    override fun onResume() { super.onResume(); app.signIn.resumed(); Peek.over(app); shell?.event("settings", null); limits() }
    override fun onPause() { super.onPause(); app.signIn.paused(); shell?.event("leaving", null) }
    override fun onStop() { super.onStop(); shown = false; view?.onPause() }
    override fun onSaveInstanceState(outState: Bundle) { super.onSaveInstanceState(outState); outState.putString("kept", kept); outState.putString("camera", camera) }
    override fun onDestroy() {
        if (app.screen === this) app.screen = null
        app.engine.detach(this)
        onPick?.invoke(emptyList()); onSave?.invoke(null); onResult?.invoke(RESULT_CANCELED, null)
        view?.let { root.removeView(it); it.destroy() }; view = null
        super.onDestroy()
    }
    /** Turning the phone, a new size, another language or look never start this screen again: a letter being written stays as it is. */
    override fun onConfigurationChanged(newConfig: Configuration) {
        theme.applyStyle(R.style.Theme_Aerogram, true)
        super.onConfigurationChanged(newConfig)
        view?.settings?.textZoom = (newConfig.fontScale * 100).toInt()
        colours()
    }

    // --- the page ------------------------------------------------------------------------------------------------
    @SuppressLint("RequiresFeature") // Pages.problem asked for it
    private fun open() {
        Pages.closeNetwork(this)
        val v = WebView(this); view = v; loaded = false; behindBars = false; sheet = false to false; link = null
        Pages.set(v, Pages.UI, "ui", "interface") {
            onLink = { PhoneJobs.browse(app, it.toString()) }
            onLoaded = { loaded = true }
            onGone = { gone, _ -> app.log("error", "interface stopped"); if (gone === view) { root.removeView(gone); gone.destroy(); view = null; app.engine.quiet(this@MainActivity); if (!isDestroyed) open() } }
        }
        v.settings.textZoom = (resources.configuration.fontScale * 100).toInt()
        v.setBackgroundColor(Color.TRANSPARENT) // the night of the window shows until the page has drawn its own
        v.overScrollMode = WebView.OVER_SCROLL_NEVER
        v.isVerticalScrollBarEnabled = false
        val s = Shell(this); shell = s
        val origin = setOf(Pages.UI)
        WebViewCompat.addWebMessageListener(v, "AerogramLink", origin) { _, message, _, mainFrame, reply -> if (mainFrame) message.data?.let { link = reply; app.engine.fromFace(reply, it) } }
        WebViewCompat.addWebMessageListener(v, "AerogramShell", origin) { _, message, _, mainFrame, reply -> if (mainFrame) message.data?.let { s.heard(reply, it) } }
        WebViewCompat.addDocumentStartJavaScript(v, assets.open("shell/shell.js").use { String(it.readBytes()) }, origin)
        v.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(w: WebView, done: ValueCallback<Array<Uri>>, p: FileChooserParams): Boolean {
                pick(p.mode == FileChooserParams.MODE_OPEN_MULTIPLE, p.acceptTypes.isNotEmpty() && p.acceptTypes.all { it.startsWith("image/") }) { l -> done.onReceiveValue(l.map { it.uri }.toTypedArray()) }
                return true
            }
            override fun onPermissionRequest(request: PermissionRequest) = request.deny()
            override fun onConsoleMessage(m: ConsoleMessage): Boolean { if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) app.log("error", "interface: ${m.message().take(500)} (${m.sourceId().substringAfterLast('/')}:${m.lineNumber()})"); return true }
        }
        root.addView(v, FrameLayout.LayoutParams(-1, -1))
        v.loadUrl("${Pages.UI}/index.html")
    }
    @SuppressLint("RequiresFeature") override fun post(text: String) { link?.postMessage(text) }
    override fun reload() { link = null; view?.loadUrl("${Pages.UI}/index.html") }
    override fun broken(words: String) {
        if (isFinishing || isDestroyed) return
        loaded = true
        AlertDialog.Builder(this).setTitle(R.string.app_name).setMessage(words).setCancelable(false)
            .setPositiveButton(R.string.update_webview) { _, _ -> page("webview"); finishAndRemoveTask() }.setNegativeButton(R.string.close) { _, _ -> finishAndRemoveTask() }.show()
    }

    // --- bars, keyboard, look ---------------------------------------------------------------------------------------
    private fun bars(all: WindowInsetsCompat): WindowInsetsCompat {
        bars = all.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
        val keys = all.getInsets(WindowInsetsCompat.Type.ime()).bottom
        // The keyboard always makes the page smaller. The bars do so until the page says that it draws behind them.
        if (behindBars) root.setPadding(0, 0, 0, keys) else root.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, keys))
        val d = resources.displayMetrics.density
        shell?.event("insets", if (behindBars) mapOf("top" to bars.top / d, "right" to bars.right / d, "bottom" to (if (keys > 0) 0f else bars.bottom / d), "left" to bars.left / d) else mapOf("top" to 0, "right" to 0, "bottom" to 0, "left" to 0))
        // Told as zero, not as "used up": newer WebViews follow the keyboard themselves and would otherwise keep an old gap.
        val none = WindowInsetsCompat.Builder(all)
        for (t in intArrayOf(WindowInsetsCompat.Type.systemBars(), WindowInsetsCompat.Type.displayCutout(), WindowInsetsCompat.Type.ime())) none.setInsets(t, Insets.NONE)
        return none.build()
    }
    fun drawBehindBars() { behindBars = true; colours(); ViewCompat.requestApplyInsets(root) }

    fun look(look: String) {
        app.prefs.edit().putString(LOOK, look).apply()
        // The start screen and the page's "system" look follow what Android knows about this app.
        if (Build.VERSION.SDK_INT >= 31) getSystemService(UiModeManager::class.java).setApplicationNightMode(when (look) { "dark" -> UiModeManager.MODE_NIGHT_YES; "light" -> UiModeManager.MODE_NIGHT_NO; else -> UiModeManager.MODE_NIGHT_AUTO })
        colours()
    }
    /** What lies behind the bars now: the night of the frame in every look, or a white sheet the page has drawn over it ('day'). */
    fun behind(top: String, bottom: String) { sheet = (top == "day") to (bottom == "day"); colours() }
    private var sheet = false to false
    private fun colours() {
        fun style(day: Boolean) = if (day) SystemBarStyle.light(Color.TRANSPARENT, 0x80000000.toInt()) else SystemBarStyle.dark(Color.TRANSPARENT)
        enableEdgeToEdge(style(sheet.first && behindBars), style(sheet.second && behindBars))
        window.isNavigationBarContrastEnforced = false
    }

    // --- Back ----------------------------------------------------------------------------------------------------------
    private var asking = 0
    private val back = object : OnBackPressedCallback(true) { override fun handleOnBackPressed() {
        val s = shell ?: return leave()
        val n = ++asking
        if (!s.event("back", null, n)) return leave()
        root.postDelayed({ if (asking == n) { asking++; leave() } }, 700) // a page that does not answer must not lock people in
    } }
    fun backAnswered(n: Int, handled: Boolean) { if (n != asking) return; asking++; if (!handled) leave() }
    fun canGoBack(yes: Boolean) { back.isEnabled = yes }
    /** To the background, not closed: coming back is instant. */
    private fun leave() { if (!moveTaskToBack(true)) finish() }

    fun keep(text: String?) { kept = text?.takeIf { it.length <= 100_000 } }
    fun kept(): String? = kept

    // --- from outside ----------------------------------------------------------------------------------------------------
    private fun came(i: Intent) {
        when (i.action) {
            Door.ACTION -> {
                @Suppress("DEPRECATION") val sent = runCatching { i.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) }.getOrNull() ?: return
                take(Share.sent(sent).map { Picked(it, false) }, Share.fields(sent))
            }
            WRITE -> app.engine.forFace("compose", emptyMap<String, Any>())
            SEARCH -> shell?.event("search", null, keep = true)
            SHOW -> i.getStringExtra("message")?.takeIf { ID.matches(it) }?.let { app.engine.forFace("open", mapOf("message" to it, "account" to i.getStringExtra("account").orEmpty().filter { c -> c.isLetterOrDigit() || c in "-_" })) }
        }
    }
    /** Files are copied while we still may read them, then the letter opens with what could be read. */
    private fun take(from: List<Picked>, fields: Map<String, Any>) {
        if (from.isEmpty()) return app.engine.forFace("compose", fields)
        val app = app
        app.threads.execute {
            var lost = 0
            val files = from.mapNotNull { try { app.store.take(app.contentResolver, it.uri, it.ours) } catch (e: Trouble) { lost++; null } }
            app.main.post { app.engine.forFace("compose", fields + ("files" to files)); if (lost > 0) say(resources.getQuantityString(R.plurals.files_lost, lost, lost)) }
        }
    }

    // --- asked at a sensible moment -----------------------------------------------------------------------------------------
    /** Mail has come in and the person is looking at it: now it is clear what notifications are for. Asked once. */
    fun mailArrived() {
        if (!shown || Build.VERSION.SDK_INT < 33 || app.notices.allowed() || app.prefs.getBoolean(ASKED, false)) return
        app.threads.execute { if (runCatching { app.accounts() }.getOrDefault(emptyList()).isNotEmpty()) app.main.post { if (shown && !app.prefs.getBoolean(ASKED, false)) askNotifications {} } }
    }
    /** The phone keeps the app from working in the background: say what that means and where to change it. Again only after a month. */
    private fun limits() {
        if (Background.freedom(this) != "blocked" || System.currentTimeMillis() - app.prefs.getLong(WARNED, 0) < 30 * 86_400_000L) return
        app.threads.execute {
            if (runCatching { app.accounts() }.getOrDefault(emptyList()).isEmpty()) return@execute
            app.main.post {
                if (!shown || isFinishing) return@post
                app.prefs.edit().putLong(WARNED, System.currentTimeMillis()).apply()
                val pageless = Background.pageless(this)
                AlertDialog.Builder(this).setTitle(R.string.limits_title).setMessage(if (pageless) R.string.pageless_text else R.string.limits_text).setPositiveButton(if (pageless) R.string.update_webview else R.string.limits_open) { _, _ -> page(if (pageless) "webview" else "battery") }.setNegativeButton(R.string.not_now, null).show()
            }
        }
    }
    /** Pages of Android's settings. */
    fun page(name: String) {
        val own = Uri.fromParts("package", packageName, null)
        val details = Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, own)
        val want = when (name) {
            "notifications" -> Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, packageName)
            "links" -> if (Build.VERSION.SDK_INT >= 31) Intent(android.provider.Settings.ACTION_APP_OPEN_BY_DEFAULT_SETTINGS, own) else details
            "webview" -> Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=${WebViewCompat.getCurrentWebViewPackage(this)?.packageName ?: "com.google.android.webview"}"))
            else -> details // the battery page of an app has no address of its own; it is one tap away from here
        }
        for (i in listOf(want, details)) try { return startActivity(i) } catch (_: ActivityNotFoundException) { /* the next one */ } catch (_: SecurityException) { /* the next one */ }
    }

    companion object {
        const val WRITE = "app.aerogram.mail.NEW"; const val SEARCH = "app.aerogram.mail.SEARCH"; const val SHOW = "app.aerogram.mail.SHOW"
        const val LOOK = "look"; const val ASKED = "asked-notifications"; private const val WARNED = "warned-limits"
        private val ID = Regex("^[\\w.:@-]{1,200}$")
        fun show(c: Context, message: String, account: String): Intent = Intent(c, MainActivity::class.java).setAction(SHOW).putExtra("message", message.ifEmpty { null }).putExtra("account", account).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        fun write(c: Context): Intent = Intent(c, MainActivity::class.java).setAction(WRITE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
}
