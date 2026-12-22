package app.aerogram.mail

/** Names of files from strangers: no paths, no control or direction characters, not too long, never empty. */
fun safeName(name: String?): String {
    var n = (name ?: "").map { c -> if (c in "/\\:*?\"<>|" || c.isISOControl() || c.category == CharCategory.FORMAT || c.category == CharCategory.LINE_SEPARATOR || c.category == CharCategory.PARAGRAPH_SEPARATOR) '_' else c }.joinToString("")
    n = n.trim().trimEnd('.', ' ').trimStart('.', ' ')
    if (n.length > 120) { // keep the ending, it says what the file is
        val dot = n.lastIndexOf('.').takeIf { it > n.length - 16 } ?: n.length
        n = n.substring(0, 120 - (n.length - dot)).trimEnd('.', ' ') + n.substring(dot)
    }
    // Cutting must not leave half a character behind.
    n = n.filterIndexed { i, c -> when { c.isHighSurrogate() -> i + 1 < n.length && n[i + 1].isLowSurrogate(); c.isLowSurrogate() -> i > 0 && n[i - 1].isHighSurrogate(); else -> true } }
    return n.ifEmpty { "file" }
}

/** Files that install or run something on a phone. They can be saved and passed on, never opened from the app. */
private val RUNS = Regex("""\.(apk|apks|apkm|xapk|aab|apex|dex|jar|odex|oat|vdex|so|sh|bat|cmd|exe|msi|scr|com|js|vbs|ps1|lnk|desktop|mobileconfig|crt|cer|der|p12|pfx|p7b)$""", RegexOption.IGNORE_CASE)
private val RUNS_TYPE = Regex("""android\.package|android\.dex|java-archive|x-sharedlib|x-sh\b|x-msdownload|x-x509|x-pkcs|pkix-cert""", RegexOption.IGNORE_CASE)
fun runsSomething(name: String, type: String?): Boolean = RUNS.containsMatchIn(name.trimEnd('.', ' ')) || type != null && RUNS_TYPE.containsMatchIn(type)

private val TYPE = Regex("""^[a-z0-9][a-z0-9!#$&^_.+-]{0,60}/[a-z0-9][a-z0-9!#$&^_.+*-]{0,90}$""")
/** The type for the system: what the name says, else what the message says, else plain bytes. */
fun fileType(name: String, given: String?, lookup: (String) -> String?): String =
    name.substringAfterLast('.', "").lowercase().takeIf { it.isNotEmpty() }?.let(lookup)
        ?: given?.substringBefore(';')?.trim()?.lowercase()?.takeIf { TYPE.matches(it) }
        ?: "application/octet-stream"

/** A mailto link (RFC 6068). A plus sign is a plus sign here, unlike in web forms. Files named in a link are ignored: a page must not be able to add them. */
fun mailto(link: String): Map<String, Any>? {
    if (!link.startsWith("mailto:", ignoreCase = true)) return null
    val rest = link.substring(7).substringBefore('#'); val to = mutableListOf<String>(); val cc = mutableListOf<String>(); val bcc = mutableListOf<String>()
    var subject = ""; var body = ""
    fun list(s: String) = s.split(',').map { oneLine(unescape(it)) }.filter { it.isNotEmpty() }.take(200)
    to += list(rest.substringBefore('?'))
    for (part in rest.substringAfter('?', "").split('&')) {
        val value = part.substringAfter('=', "")
        when (unescape(part.substringBefore('=')).lowercase()) {
            "to" -> to += list(value); "cc" -> cc += list(value); "bcc" -> bcc += list(value)
            "subject" -> subject = oneLine(unescape(value))
            "body" -> body = (if (body.isEmpty()) "" else "$body\n") + unescape(value).replace("\r\n", "\n").replace('\r', '\n')
        }
    }
    return mapOf("to" to to, "cc" to cc, "bcc" to bcc, "subject" to subject, "body" to body)
}
/** Nothing from outside may start a new header line. */
fun oneLine(s: String) = s.map { if (it.isISOControl()) ' ' else it }.joinToString("").trim().take(2000)

private fun unescape(s: String): String {
    if ('%' !in s) return s
    val out = java.io.ByteArrayOutputStream(); var i = 0
    while (i < s.length) {
        val b = if (s[i] == '%' && i + 2 < s.length) s.substring(i + 1, i + 3).takeIf { h -> h.all { it.isLetterOrDigit() } }?.toIntOrNull(16) else null
        if (b != null) { out.write(b); i += 3 } else { val n = if (s[i].isHighSurrogate() && i + 1 < s.length) 2 else 1; out.write(s.substring(i, i + n).toByteArray()); i += n }
    }
    return out.toString("UTF-8")
}
