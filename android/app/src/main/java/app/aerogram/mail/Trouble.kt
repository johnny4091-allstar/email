package app.aerogram.mail

import java.io.EOFException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertPathBuilderException
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLPeerUnverifiedException

/** An error that goes back to the engine. `code` as in `MailError` (engine/src/util.js), `message` fit to show to a person. */
class Trouble(val code: String, message: String, cause: Throwable? = null) : Exception(message, cause)

/** Socket errors carry the codes the mail libraries know from Node. The text holds no address and nothing the server said. */
class LineTrouble(val code: String, cause: Throwable? = null) : Exception(code, cause)

/** For steps whose failure changes nothing: closing, tidying up. */
inline fun quietly(job: () -> Unit) { try { job() } catch (_: Exception) { } }

private fun causes(e: Throwable) = generateSequence(e) { it.cause?.takeIf { c -> c !== it } }.take(12)

fun lineTrouble(e: Throwable, online: Boolean = true, handshake: Boolean = false): LineTrouble {
    if (e is LineTrouble) return e
    val all = causes(e).toList()
    fun has(vararg words: String) = all.any { x -> words.any { x.message?.contains(it, ignoreCase = true) == true } }
    val code = when {
        all.any { it is CertificateExpiredException || it is CertificateNotYetValidException } || has("certificate expired", "notafter") -> "CERT_HAS_EXPIRED"
        all.any { it is SSLPeerUnverifiedException } || has("subjectAltName", "subject alternative", "No name matching") -> "ERR_TLS_CERT_ALTNAME_INVALID"
        all.any { it is CertPathValidatorException || it is CertPathBuilderException || it is CertificateException } -> "UNABLE_TO_VERIFY_LEAF_SIGNATURE"
        all.any { it is UnknownHostException } -> if (online) "ENOTFOUND" else "ENETUNREACH"
        all.any { it is SocketTimeoutException } || has("ETIMEDOUT", "timed out") -> "ETIMEDOUT"
        all.any { it is NoRouteToHostException } || has("ENETUNREACH", "EHOSTUNREACH", "unreachable") -> "ENETUNREACH"
        has("ECONNREFUSED", "refused") -> "ECONNREFUSED"
        has("EPIPE", "Broken pipe") -> "EPIPE"
        all.any { it is EOFException } || has("ECONNRESET", "reset", "ECONNABORTED", "connection abort", "connection closed", "closed by peer", "closed connection", "terminated the handshake", "terminated during the handshake") -> "ECONNRESET"
        all.any { it is SSLException } -> if (handshake) "ERR_SSL_PROTOCOL_ERROR" else "ECONNRESET"
        all.any { it is ConnectException } -> if (online) "ECONNREFUSED" else "ENETUNREACH"
        all.any { it is SocketException } -> "ECONNRESET"
        else -> if (handshake) "ERR_SSL_PROTOCOL_ERROR" else "ECONNRESET"
    }
    return LineTrouble(code, e)
}

/** A web request that never left the phone. The codes tell the engine that it may be made again without fear, also when it sends a message. */
fun neverLeft(e: Throwable, host: String, online: Boolean): Trouble = when {
    !online -> Trouble("ENETUNREACH", "There is no internet connection.", e)
    causes(e).any { it is UnknownHostException } -> Trouble("ENOTFOUND", "This phone could not find $host. Check its internet connection, and a VPN or private DNS if you use one.", e)
    else -> Trouble("ENETUNREACH", "This phone could not connect to $host. Check its internet connection, and a VPN if you use one.", e)
}

/** The same for web requests, in the words and codes of engine/host/node.js. */
fun webTrouble(e: Throwable, host: String, online: Boolean): Trouble = when {
    e is Trouble -> e
    causes(e).any { it is java.io.InterruptedIOException } -> Trouble("timeout", "$host did not answer in time.", e)
    causes(e).any { it is CertificateException || it is CertPathValidatorException || it is SSLPeerUnverifiedException } -> Trouble("tls", "The certificate of $host is not valid.", e)
    !online -> Trouble("offline", "There is no internet connection.", e)
    else -> Trouble("offline", "The connection to $host broke off.", e)
}
