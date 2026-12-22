package app.aerogram.mail

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.print.PrintAttributes
import android.print.PrintManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import org.json.JSONArray
import org.json.JSONObject

/** The second line to the interface: bars, Back, printing, system pages. Never mail. See `window.aerogram.shell` in docs/ANDROID-BRIDGE.md. */
class Shell(private val screen: MainActivity) {
    private var page: JavaScriptReplyProxy? = null
    private val waiting = mutableListOf<String>()

    /** False when the page is not there yet. `keep`: then tell it as soon as it is. */
    @SuppressLint("RequiresFeature")
    fun event(name: String, data: Any?, ask: Int = 0, keep: Boolean = false): Boolean {
        val text = json(buildMap { put("event", name); put("data", data); if (ask != 0) put("ask", ask) })
        val p = page ?: run { if (keep || name == "insets") { if (name == "insets") waiting.removeAll { "\"insets\"" in it }; waiting += text }; return false }
        p.postMessage(text); return true
    }

    @SuppressLint("RequiresFeature")
    fun heard(from: JavaScriptReplyProxy, text: String) {
        if (page !== from) { page = from; waiting.forEach(from::postMessage); waiting.clear() }
        val m = runCatching { JSONObject(text) }.getOrNull() ?: return
        if (m.has("answer")) return screen.backAnswered(m.optInt("answer"), m.optBoolean("handled"))
        val id = m.optLong("id"); val args = m.optJSONArray("args") ?: JSONArray()
        fun answer(value: Any?) { if (id != 0L) from.postMessage(json(mapOf("id" to id, "result" to value))) }
        when (m.optString("name")) {
            "look" -> args.optString(0).takeIf { it in setOf("dark", "light", "system") }?.let(screen::look)
            "get" -> answer(state())
            "print" -> print(args.optString(0), args.optString(1), ::answer)
            "can-go-back" -> screen.canGoBack(args.optBoolean(0, true))
            "behind-bars" -> screen.drawBehindBars()
            "keep" -> screen.keep(args.optString(0))
            "kept" -> answer(screen.kept())
            "bars" -> screen.behind(args.optString(0), args.optString(1))
            "ask-notifications" -> screen.askNotifications { answer(if (screen.app.notices.allowed()) "on" else "off") }
            "open-page" -> args.optString(0).takeIf { it in setOf("notifications", "battery", "app", "links") }?.let(screen::page)
        }
    }
    private fun state() = mapOf(
        "version" to BuildConfig.VERSION_NAME, "webview" to WebViewCompat.getCurrentWebViewPackage(screen)?.versionName, "look" to screen.app.prefs.getString(MainActivity.LOOK, "dark"),
        "notifications" to if (screen.app.notices.allowed()) "on" else if (Build.VERSION.SDK_INT >= 33 && !screen.app.prefs.getBoolean(MainActivity.ASKED, false)) "ask" else "off",
        "background" to Background.freedom(screen),
    )

    private var paper: WebView? = null // kept until the printer has it
    /** A page of its own without scripts, files or network. */
    private fun print(html: String, title: String, done: (Any?) -> Unit) {
        val v = WebView(screen); paper = v
        v.settings.apply { javaScriptEnabled = false; allowFileAccess = false; allowContentAccess = false; blockNetworkLoads = true }
        v.webViewClient = object : WebViewClient() {
            private var once = false
            override fun onPageFinished(view: WebView, url: String?) {
                if (once) return; once = true
                val name = safeName(title)
                (screen.getSystemService(Context.PRINT_SERVICE) as PrintManager).print(name, v.createPrintDocumentAdapter(name), PrintAttributes.Builder().build())
                done(true)
            }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
            /** A letter that is too much for the page must not take the app with it. */
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean { view.destroy(); paper = null; if (!once) done(false); once = true; return true }
        }
        v.loadDataWithBaseURL(null, "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:\">$html", "text/html", "utf-8", null)
    }
}
