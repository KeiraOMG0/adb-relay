package xyz.idlesys.adbbridge

import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.TimeUnit

object RootShell {
    class Result(val code: Int, val output: String) {
        val ok get() = code == 0
    }

    /** Runs [script] as root via `su` (KernelSU must grant this app root). */
    fun run(script: String, timeoutSec: Long = 20): Result {
        return try {
            val p = ProcessBuilder("su").redirectErrorStream(true).start()
            val out = StringBuilder()
            val reader = Thread {
                try {
                    p.inputStream.bufferedReader().forEachLine { out.appendLine(it) }
                } catch (_: IOException) {
                }
            }.apply { start() }
            p.outputStream.bufferedWriter().use { it.write(script); it.write("\nexit\n") }
            if (!p.waitFor(timeoutSec, TimeUnit.SECONDS)) {
                p.destroyForcibly()
                return Result(-1, "su timed out")
            }
            reader.join(1000)
            Result(p.exitValue(), out.toString().trim())
        } catch (e: IOException) {
            Result(-1, "su unavailable: ${e.message}")
        }
    }
}

/**
 * Settings pushed by `adb-bridge setup` on the PC. /data/local/tmp is only writable by the
 * shell user (i.e. over ADB) and root, so other apps can't plant a config that redirects ADB.
 */
object SetupImport {
    const val PATH = "/data/local/tmp/adbbridge-setup.json"

    /** Reads and deletes the setup file; returns its JSON, or null if absent/untrusted. */
    fun take(): String? {
        val r = RootShell.run(
            """
            f=$PATH
            [ -f "${'$'}f" ] || exit 3
            owner=${'$'}(stat -c %u "${'$'}f")
            [ "${'$'}owner" = 2000 ] || [ "${'$'}owner" = 0 ] || { rm -f "${'$'}f"; exit 4; }
            cat "${'$'}f"
            rm -f "${'$'}f"
            """.trimIndent()
        )
        return if (r.ok && r.output.isNotBlank()) r.output else null
    }
}

/** Makes adbd listen on a fixed local TCP port (legacy `adb tcpip`) using root. */
object Adbd {
    fun isListening(port: Int): Boolean = try {
        Socket().use { it.connect(InetSocketAddress("127.0.0.1", port), 500); true }
    } catch (_: IOException) {
        false
    }

    fun waitListening(port: Int, timeoutMs: Long = 6000): Boolean {
        val end = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < end) {
            if (isListening(port)) return true
            Thread.sleep(300)
        }
        return false
    }

    /** iptables rules that drop connections to adbd's port from anything but loopback. */
    private fun firewall(port: Int, add: Boolean) = buildString {
        for (t in listOf("iptables", "ip6tables")) {
            append("while $t -w -D INPUT -p tcp --dport $port ! -i lo -j DROP 2>/dev/null; do :; done\n")
            if (add) append("$t -w -I INPUT -p tcp --dport $port ! -i lo -j DROP\n")
        }
    }

    // enable/disable are serialized so a quick stop -> start can't interleave adbd restarts.
    @Synchronized
    fun enable(port: Int, firewall: Boolean, pkg: String): RootShell.Result {
        val r = RootShell.run(
            """
            id -u | grep -qx 0 || { echo "not root"; exit 1; }
            ${firewall(port, firewall)}
            settings put global adb_enabled 1
            if [ "$(getprop service.adb.tcp.port)" != "$port" ]; then
              setprop service.adb.tcp.port $port
              setprop ctl.restart adbd
            fi
            dumpsys deviceidle whitelist +$pkg >/dev/null 2>&1
            exit 0
            """.trimIndent()
        )
        if (!r.ok || waitListening(port)) return r
        // adbd didn't come up on the port; force a full restart once.
        RootShell.run("stop adbd; sleep 1; start adbd")
        waitListening(port)
        return r
    }

    @Synchronized
    fun disable(port: Int) {
        RootShell.run(
            """
            setprop service.adb.tcp.port -1
            setprop ctl.restart adbd
            sleep 1
            ${firewall(port, false)}
            """.trimIndent()
        )
    }
}
