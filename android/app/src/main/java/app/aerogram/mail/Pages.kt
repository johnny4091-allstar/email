package app.aerogram.mail

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerController
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.ProfileStore
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.ByteArrayInputStream
import java.io.IOException

/** The two pages of the app: how they are loaded and what they may not do. */
object Pages {
    const val UI = "https://ui.aerogram.localhost"
    const val ENGINE = "https://engine.aerogram.localhost"
    private val TYPES = mapOf(
        "html" to "text/html", "js" to "text/javascript", "mjs" to "text/javascript", "css" to "text/css", "json" to "application/json", "svg" to "image/svg+xml",
        "png" to "image/png", "jpg" to "image/jpeg", "webp" to "image/webp", "gif" to "image/gif", "woff2" to "font/woff2", "woff" to "font/woff", "ttf" to "font/ttf", "wasm" to "application/wasm", "txt" to "text/plain",
    )
    /** On top of the policy inside the page. */
    private val HEADERS = mapOf("X-Content-Type-Options" to "nosniff", "Cache-Control" to "no-store", "Referrer-Policy" to "no-referrer", "Content-Security-Policy" to "connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'")

    private const val OLDEST = 123 // the first with light-dark(), which gives the interface its colours
    /** What is wrong with this phone's WebView, in words, or null. */
    fun problem(context: Context): String? {
        val have = runCatching { WebViewCompat.getCurrentWebViewPackage(context) }.getOrNull() ?: return "Aerogram needs \"Android System WebView\". It is switched off or missing on this phone."
        val needs = listOf(WebViewFeature.WEB_MESSAGE_LISTENER, WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER, WebViewFeature.DOCUMENT_START_SCRIPT)
        val chromium = runCatching { Regex("Chrome/(\\d+)").find(WebSettings.getDefaultUserAgent(context))?.groupValues?.get(1)?.toInt() }.getOrNull() ?: 0
        return if (chromium >= OLDEST && needs.all { WebViewFeature.isFeatureSupported(it) }) null else "\"Android System WebView\" on this phone is too old (${have.versionName}). Please update it, then open Aerogram again."
    }

    private var closed = false
    /** Neither page ever loads anything from the network: all of it goes to a proxy that is not there. Applies to the whole process. */
    fun closeNetwork(context: Context) {
        if (closed) return
        closed = true
        if (WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) quietly {
            ProxyController.getInstance().setProxyOverride(ProxyConfig.Builder().addProxyRule("127.0.0.1:9").removeImplicitRules().build(), Runnable::run) {}
        }
        quietly { ServiceWorkerController.getInstance().serviceWorkerWebSettings.run { blockNetworkLoads = true; allowContentAccess = false; allowFileAccess = false } }
        CookieManager.getInstance().setAcceptCookie(false)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        context.app.log("info", "webview ${WebViewCompat.getCurrentWebViewPackage(context)?.versionName}")
    }

    /** `folder` is the part of the app's assets this page is made of. Everything else is refused. */
    @SuppressLint("SetJavaScriptEnabled") // our own pages, and nothing but them
    fun set(view: WebView, origin: String, folder: String, profile: String, client: Client.() -> Unit = {}) {
        // A profile of its own also means a process of its own: the page that shows mail and the engine share nothing.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) quietly { ProfileStore.getInstance().getOrCreateProfile(profile).cookieManager.setAcceptCookie(false); WebViewCompat.setProfile(view, profile) }
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false; allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_NO_CACHE
            setSupportZoom(false); builtInZoomControls = false; displayZoomControls = false
            setSupportMultipleWindows(false); javaScriptCanOpenWindowsAutomatically = false
            setGeolocationEnabled(false); mediaPlaybackRequiresUserGesture = true
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false)
        view.webViewClient = Client(view.context.applicationContext, origin, folder).apply(client)
    }

    class Client(context: Context, private val origin: String, private val folder: String) : WebViewClient() {
        /** Someone tapped a link. */
        var onLink: (Uri) -> Unit = {}
        /** The process that drew this page is gone. Always handled, else Android would end the app. */
        var onGone: (WebView, crashed: Boolean) -> Unit = { _, _ -> }
        var onLoaded: () -> Unit = {}
        private val loader = WebViewAssetLoader.Builder().setDomain(Uri.parse(origin).host!!).addPathHandler("/") { path -> asset(context, path) }.build()

        private fun asset(context: Context, path: String): WebResourceResponse? {
            val clean = path.ifEmpty { "index.html" }
            if (clean.split('/').any { it == ".." || it.isEmpty() }) return null
            val type = TYPES[clean.substringAfterLast('.').lowercase()] ?: return null
            val text = type.startsWith("text/") || type == "application/json" || type == "image/svg+xml"
            return try { WebResourceResponse(type, if (text) "utf-8" else null, 200, "OK", HEADERS, context.assets.open("$folder/$clean")) } catch (_: IOException) { null }
        }
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (request.url.scheme == "data" || request.url.scheme == "blob") return null
            return loader.shouldInterceptRequest(request.url) ?: WebResourceResponse("text/plain", "utf-8", 403, "Refused", HEADERS, ByteArrayInputStream(ByteArray(0)))
        }
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url
            if ("${url.scheme}://${url.host}" == origin && url.port == -1) return false
            if (request.isForMainFrame && (request.hasGesture() || request.isRedirect.not())) onLink(url)
            return true
        }
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean { onGone(view, detail.didCrash()); return true }
        override fun onPageFinished(view: WebView, url: String) = onLoaded()
    }
}
