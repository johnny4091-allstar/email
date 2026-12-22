package app.aerogram.mail

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NamesTest {
    @Test fun `file names from strangers`() {
        for ((given, want) in listOf(
            "report.pdf" to "report.pdf", "../../etc/passwd" to "_.._etc_passwd", "C:\\temp\\a.txt" to "C__temp_a.txt", "a\u202Egnp.exe" to "a_gnp.exe", "a\u0000b\nc.txt" to "a_b_c.txt", "" to "file", ".." to "file", "..." to "file",
            ".htaccess" to "htaccess", " name. " to "name", "Grüße 你好 😀.txt" to "Grüße 你好 😀.txt", "a?b*c|d\"e<f>.txt" to "a_b_c_d_e_f_.txt", null to "file",
        )) assertEquals(want, safeName(given))
        val long = safeName("x".repeat(500) + ".pdf"); assertEquals(120, long.length); assertTrue(long.endsWith("x.pdf"))
        val cut = safeName("a" + "😀".repeat(100)); assertTrue(cut.length <= 120); assertFalse(cut.last().isHighSurrogate())
    }
    @Test fun `what is never opened`() {
        for (n in listOf("app.apk", "APP.APK", "app.apk ", "app.apk.", "bundle.xapk", "x.jar", "run.sh", "setup.exe", "ca.crt", "me.p12")) assertTrue(n, runsSomething(n, null))
        assertTrue(runsSomething("photo.jpg", "application/vnd.android.package-archive")); assertTrue(runsSomething("x", "application/x-x509-ca-cert"))
        for (n in listOf("photo.jpg", "apk.pdf", "report.docx", "song.mp3", "page.html", "")) assertFalse(n, runsSomething(n, "application/octet-stream"))
    }
    @Test fun `the name says what a file is, then the message`() {
        val known = { e: String -> mapOf("pdf" to "application/pdf")[e] }
        assertEquals("application/pdf", fileType("a.PDF", "text/html", known)); assertEquals("text/html", fileType("a", "Text/HTML; charset=x", known)); assertEquals("application/octet-stream", fileType("a", "nonsense\r\nX: y", known)); assertEquals("application/octet-stream", fileType("a", null, known))
    }

    private fun link(s: String) = mailto(s)!!
    @Test fun `mailto links`() {
        val m = link("mailto:a@example.com,%22Doe%2C%20Jane%22%20%3Cjane@example.com%3E?cc=c@example.com&BCC=d@example.com&subject=Caf%C3%A9%20%26%20more&body=One%0D%0ATwo+three&to=e@example.com")
        assertEquals(listOf("a@example.com", "\"Doe, Jane\" <jane@example.com>", "e@example.com"), m["to"]); assertEquals(listOf("c@example.com"), m["cc"]); assertEquals(listOf("d@example.com"), m["bcc"])
        assertEquals("Café & more", m["subject"]); assertEquals("One\nTwo+three", m["body"])
        assertEquals(listOf("a+b@example.com"), link("MAILTO:a+b@example.com")["to"]) // a plus sign belongs to the address
        assertEquals(emptyList<String>(), link("mailto:?subject=x")["to"]); assertEquals("100% %zz", link("mailto:?subject=100%%20%zz")["subject"])
    }
    @Test fun `a link cannot add headers or files`() {
        val m = link("mailto:a@example.com?subject=Hi%0D%0ABcc:%20x@example.com&attach=/data/secret&attachment=file:///x&from=boss@example.com&in-reply-to=x")
        assertEquals("Hi  Bcc: x@example.com", m["subject"]); assertEquals(setOf("to", "cc", "bcc", "subject", "body"), m.keys); assertEquals(emptyList<String>(), m["bcc"])
        assertNull(mailto("https://example.com")); assertNull(mailto(""))
    }
}
