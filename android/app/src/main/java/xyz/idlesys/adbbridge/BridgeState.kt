package xyz.idlesys.adbbridge

import android.os.Handler
import android.os.Looper
import android.util.Log
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Process-wide status + log shared between the service and the UI. */
object BridgeState {
    private val main = Handler(Looper.getMainLooper())
    private val lines = ArrayDeque<String>()
    private val fmt = SimpleDateFormat("HH:mm:ss", Locale.US)

    @Volatile var status: String = "Stopped"
        private set
    @Volatile var running = false
        set(v) { field = v; notifyUi() }

    /** Set/cleared by MainActivity; only touched on the main thread. */
    var listener: (() -> Unit)? = null

    fun setStatus(s: String) {
        status = s
        log(s)
    }

    fun log(msg: String) {
        Log.i("AdbBridge", msg)
        synchronized(lines) {
            lines.addLast("${fmt.format(Date())}  $msg")
            while (lines.size > 200) lines.removeFirst()
        }
        notifyUi()
    }

    fun logText(): String = synchronized(lines) { lines.reversed().joinToString("\n") }

    private fun notifyUi() {
        main.post { listener?.invoke() }
    }
}
