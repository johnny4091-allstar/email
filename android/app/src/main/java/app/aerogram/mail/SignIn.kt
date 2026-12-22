package app.aerogram.mail

import android.accounts.Account
import android.accounts.AccountManager
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.pm.PackageManager
import android.net.Uri
import android.util.Base64
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import com.google.android.gms.auth.api.identity.AuthorizationClient
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.ClearTokenRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.AccountPicker
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.CommonStatusCodes
import com.google.android.gms.common.api.Scope
import org.json.JSONObject
import java.security.MessageDigest

typealias Answer = (Any?, Throwable?) -> Unit

/**
 * Signing in on the provider's own page, in the phone's browser and never in our WebView. The page comes back through `Door`.
 * Android may stop the app meanwhile: what was asked is kept, and the answer then reaches a new engine as `signed-in`.
 * Main thread only.
 */
class SignIn(private val app: App) {
    private class Waiting(val redirect: String, val answer: Answer, val tab: Boolean) { var left = false }
    private var waiting: Waiting? = null
    private val late = Runnable { finish(null, Trouble("timeout", "Signing in took too long. Please try again.")) }

    /** msauth://<package>/<hash of the signing certificate>, as Microsoft writes it for Android; for all others a scheme only this app has. */
    fun redirectFor(provider: String): String = if (provider == "microsoft") "msauth://${app.packageName}/${Uri.encode(hash())}" else "${app.packageName}:/oauth/${provider.filter { it.isLetterOrDigit() }.lowercase()}"

    private fun hash(): String {
        val info = app.packageManager.getPackageInfo(app.packageName, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo
        val first = info?.let { if (it.hasMultipleSigners()) it.apkContentsSigners else it.signingCertificateHistory }?.lastOrNull() ?: return ""
        return Base64.encodeToString(MessageDigest.getInstance("SHA-1").digest(first.toByteArray()), Base64.NO_WRAP)
    }

    fun start(screen: MainActivity, url: String, redirect: String, answer: Answer) {
        finish(null, Trouble("cancelled", "Signing in was started again."))
        val page = Uri.parse(url)
        if (page.scheme != "https" || page.host.isNullOrEmpty()) return answer(null, Trouble("refused", "This address does not use a secure connection."))
        val tab = CustomTabsClient.getPackageName(app, null) != null
        waiting = Waiting(redirect, answer, tab)
        app.prefs.edit().putString(ASKED, redirect).putLong(SINCE, System.currentTimeMillis()).commit() // now, not later: the app may be stopped any moment
        app.main.postDelayed(late, TIME)
        try { CustomTabsIntent.Builder().setShowTitle(true).setShareState(CustomTabsIntent.SHARE_STATE_OFF).build().launchUrl(screen, page) }
        catch (_: ActivityNotFoundException) { finish(null, Trouble("unsupported", "Signing in needs a browser. There is none on this phone.")) }
    }
    fun cancel() = finish(null, Trouble("cancelled", "Signing in was stopped."))

    /** The browser came back with an address. Whether it is the right answer is for the engine to check (`state`). */
    fun returned(url: Uri) {
        val asked = app.prefs.getString(ASKED, null); val since = app.prefs.getLong(SINCE, 0)
        if (asked == null || !matches(url, Uri.parse(asked)) || System.currentTimeMillis() - since !in 0..TIME) return app.log("warn", "sign-in: an answer nobody asked for")
        if (waiting != null) return finish(url.toString(), null)
        forget()
        app.engine.forFace("signed-in", mapOf("url" to url.toString()))
    }

    /** Back in the app without an answer: the page was closed. A short wait, because the answer and the app may come in either order. */
    fun paused() { waiting?.left = true }
    fun resumed() { val w = waiting ?: return; if (w.left && w.tab) app.main.postDelayed({ if (waiting === w) cancel() }, 1500) }

    private fun finish(url: String?, e: Throwable?) { val w = waiting ?: return; waiting = null; app.main.removeCallbacks(late); forget(); w.answer(url, e) }
    private fun forget() = app.prefs.edit().remove(ASKED).remove(SINCE).apply()

    companion object {
        private const val ASKED = "sign-in"; private const val SINCE = "sign-in-since"; private const val TIME = 10 * 60_000L
        fun matches(url: Uri, asked: Uri) = url.scheme.equals(asked.scheme, true) && url.host.orEmpty().equals(asked.host.orEmpty(), true) && url.path.orEmpty() == asked.path.orEmpty()
    }
}

/**
 * Google accounts of this phone. Google gives an access token that lasts an hour and stays with Play services;
 * we ask again each time and keep nothing. Main thread only.
 */
class Google(private val app: App) {
    fun token(o: JSONObject, answer: Answer) {
        val scopes = o.strings("scopes").filter { it.isNotBlank() }; val ask = o.optBoolean("ask"); val email = o.textOrNull("email")?.trim().orEmpty()
        if (scopes.isEmpty()) return answer(null, Trouble("invalid", "Nothing to ask Google for."))
        if (GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(app) != ConnectionResult.SUCCESS) return answer(null, Trouble("unsupported", "Signing in with Google needs Google Play services, which this phone does not have or has not updated. You can connect Gmail with an app password instead."))
        val client = Identity.getAuthorizationClient(app)
        val go = { if (email.isNotEmpty()) authorize(client, email, scopes, ask, ask, answer) else if (ask) choose(null) { name -> if (name == null) answer(null, stopped()) else authorize(client, name, scopes, true, false, answer) } else answer(null, signIn()) }
        val refused = o.textOrNull("refused")
        if (refused.isNullOrEmpty()) go() else client.clearToken(ClearTokenRequest.builder().setToken(refused).build()).addOnCompleteListener { go() }
    }

    private fun authorize(client: AuthorizationClient, email: String, scopes: List<String>, ask: Boolean, mayChoose: Boolean, answer: Answer) {
        val request = AuthorizationRequest.builder().setRequestedScopes(scopes.map(::Scope)).setAccount(Account(email, GOOGLE)).build()
        client.authorize(request).addOnSuccessListener { r ->
            val wait = r.pendingIntent
            if (!r.hasResolution() || wait == null) return@addOnSuccessListener give(r, email, scopes, answer)
            val screen = app.screen?.takeIf { ask && it.shown } ?: return@addOnSuccessListener answer(null, signIn())
            screen.launch(wait.intentSender) { code, data ->
                if (code != Activity.RESULT_OK) answer(null, stopped())
                else try { give(client.getAuthorizationResultFromIntent(data), email, scopes, answer) } catch (e: ApiException) { answer(null, trouble(e)) }
            }
        }.addOnFailureListener { e ->
            // Most likely this address is not among the phone's accounts: let the person pick or add it.
            if (mayChoose && (e as? ApiException)?.statusCode != CommonStatusCodes.NETWORK_ERROR) choose(email) { name -> if (name == null) answer(null, stopped()) else authorize(client, name, scopes, true, false, answer) }
            else answer(null, trouble(e))
        }
    }
    private fun give(r: AuthorizationResult, email: String, scopes: List<String>, answer: Answer) {
        val token = r.accessToken
        if (token == null) return answer(null, signIn())
        if (!r.grantedScopes.containsAll(scopes)) return answer(null, Trouble("signin", "Google did not give Aerogram access to everything it needs. Please sign in again and leave every box ticked."))
        // Google does not say how old a token from its store is. Asking again is quick and local, so ours counts as fresh for five minutes.
        answer(mapOf("accessToken" to token, "email" to email, "expires" to System.currentTimeMillis() + 5 * 60_000), null)
    }
    private fun choose(email: String?, done: (String?) -> Unit) {
        val screen = app.screen?.takeIf { it.shown } ?: return done(null)
        val options = AccountPicker.AccountChooserOptions.Builder().setAllowableAccountsTypes(listOf(GOOGLE)).setAlwaysShowAccountPicker(true)
        if (email != null) options.setSelectedAccount(Account(email, GOOGLE))
        screen.launch(AccountPicker.newChooseAccountIntent(options.build())) { code, data -> done(data?.getStringExtra(AccountManager.KEY_ACCOUNT_NAME)?.takeIf { code == Activity.RESULT_OK }) }
    }
    private fun signIn() = Trouble("signin", "Google asks you to sign in again.")
    private fun stopped() = Trouble("cancelled", "Signing in was stopped.")
    private fun trouble(e: Exception): Trouble {
        val code = (e as? ApiException)?.statusCode
        app.log("warn", "google: ${code ?: e.javaClass.simpleName}")
        return when (code) {
            CommonStatusCodes.NETWORK_ERROR, CommonStatusCodes.TIMEOUT -> Trouble("offline", "Could not reach Google.", e)
            CommonStatusCodes.CANCELED -> stopped()
            CommonStatusCodes.SIGN_IN_REQUIRED, CommonStatusCodes.INVALID_ACCOUNT, CommonStatusCodes.RESOLUTION_REQUIRED -> signIn()
            CommonStatusCodes.DEVELOPER_ERROR -> Trouble("unsupported", "Google does not know this version of Aerogram. You can connect Gmail with an app password instead.", e)
            else -> Trouble("server", "Google could not sign you in. Please try again.", e)
        }
    }
    private companion object { const val GOOGLE = "com.google" }
}
