package app.aerogram.mail

import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/** The script in the interface page. It is JavaScript, so Node runs its checks. */
class ShellTest {
    @Test fun `the interface gets the object it expects`() {
        assumeTrue("Node is there", runCatching { ProcessBuilder("node", "--version").start().waitFor() == 0 }.getOrDefault(false))
        val app = File(System.getProperty("aerogram.root")!!, "android/app/src")
        val p = ProcessBuilder("node", "$app/test/node/shell.mjs", "$app/main/assets/shell/shell.js").redirectErrorStream(true).start()
        val words = p.inputStream.bufferedReader().readText(); assertEquals(words, 0, p.waitFor())
    }
}
