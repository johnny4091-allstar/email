package app.aerogram.mail

import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject

// Text for the two pages. Maps, lists, strings, numbers, booleans and null; bytes become { "$b": "base64" }.

fun json(value: Any?): String = StringBuilder().also { put(it, value) }.toString()
fun event(name: String, data: Any? = null) = json(mapOf("event" to name, "data" to data))

/** A piece that is JSON already. */
class Raw(val text: String)

private fun put(out: StringBuilder, value: Any?) {
    when (value) {
        null, JSONObject.NULL -> out.append("null")
        is Raw -> out.append(value.text)
        is String -> quote(out, value)
        is Boolean -> out.append(value)
        is Double -> if (value.isNaN() || value.isInfinite()) out.append("null") else out.append(value)
        is Float -> put(out, value.toDouble())
        is Number -> out.append(value)
        is ByteArray -> out.append("{\"\$b\":\"").append(Base64.encodeToString(value, Base64.NO_WRAP)).append("\"}")
        is Map<*, *> -> {
            out.append('{'); var first = true
            for ((k, v) in value) { if (!first) out.append(','); first = false; quote(out, k.toString()); out.append(':'); put(out, v) }
            out.append('}')
        }
        is Iterable<*> -> {
            out.append('['); var first = true
            for (v in value) { if (!first) out.append(','); first = false; put(out, v) }
            out.append(']')
        }
        is JSONObject, is JSONArray -> out.append(value)
        else -> throw IllegalArgumentException("No JSON for ${value.javaClass.simpleName}")
    }
}

private fun quote(out: StringBuilder, s: String) {
    out.append('"')
    for (c in s) when {
        c == '"' || c == '\\' -> out.append('\\').append(c)
        c == '\n' -> out.append("\\n")
        c == '\r' -> out.append("\\r")
        c == '\t' -> out.append("\\t")
        c < ' ' || c == '\u2028' || c == '\u2029' -> out.append("\\u").append(c.code.toString(16).padStart(4, '0'))
        else -> out.append(c)
    }
    out.append('"')
}

fun JSONArray.at(i: Int): Any? = opt(i).takeIf { it != JSONObject.NULL }
fun JSONArray.text(i: Int): String = at(i) as? String ?: throw Trouble("invalid", "Something is missing in this request.")
fun JSONArray.obj(i: Int): JSONObject = optJSONObject(i) ?: JSONObject()
fun JSONObject.textOrNull(k: String): String? = opt(k) as? String
fun JSONObject.strings(k: String): List<String> = optJSONArray(k)?.let { a -> List(a.length()) { a.optString(it) } } ?: emptyList()

/** `"text"` or `{ "$b": "…" }` */
fun bytesOf(value: Any?): ByteArray? = when (value) {
    null, JSONObject.NULL -> null
    is String -> value.toByteArray()
    is JSONObject -> value.textOrNull("\$b")?.let { try { Base64.decode(it, Base64.DEFAULT) } catch (_: IllegalArgumentException) { throw Trouble("invalid", "These bytes are damaged.") } }
    else -> null
}
