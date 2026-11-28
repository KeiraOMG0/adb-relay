package xyz.idlesys.adbbridge

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val prefs = Prefs(context)
        val shouldStart = when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED -> prefs.enabled && prefs.startOnBoot
            Intent.ACTION_MY_PACKAGE_REPLACED -> prefs.enabled
            else -> false
        }
        if (shouldStart) BridgeService.start(context)
    }
}
