package xyz.idlesys.adbbridge

import android.content.Context

class Prefs(context: Context) {
    private val sp = context.getSharedPreferences("bridge", Context.MODE_PRIVATE)

    var relayUrl: String
        get() = sp.getString("relayUrl", "")!!
        set(v) = sp.edit().putString("relayUrl", v).apply()
    var token: String
        get() = sp.getString("token", "")!!
        set(v) = sp.edit().putString("token", v).apply()
    var device: String
        get() = sp.getString("device", "phone")!!
        set(v) = sp.edit().putString("device", v).apply()
    /** Optional direct relay URL on the LAN (wss://<pc-ip>:8789), tried before relayUrl. */
    var lanRelayUrl: String
        get() = sp.getString("lanRelayUrl", "")!!
        set(v) = sp.edit().putString("lanRelayUrl", v).apply()
    /** SHA-256 (hex) of the LAN relay's self-signed certificate; LAN is only used when set. */
    var lanPin: String
        get() = sp.getString("lanPin", "")!!
        set(v) = sp.edit().putString("lanPin", v).apply()
    var lowLatencyWifi: Boolean
        get() = sp.getBoolean("lowLatencyWifi", false)
        set(v) = sp.edit().putBoolean("lowLatencyWifi", v).apply()
    var adbPort: Int
        get() = sp.getInt("adbPort", 5555)
        set(v) = sp.edit().putInt("adbPort", v).apply()
    var firewall: Boolean
        get() = sp.getBoolean("firewall", true)
        set(v) = sp.edit().putBoolean("firewall", v).apply()
    var keepAwake: Boolean
        get() = sp.getBoolean("keepAwake", true)
        set(v) = sp.edit().putBoolean("keepAwake", v).apply()
    var startOnBoot: Boolean
        get() = sp.getBoolean("startOnBoot", false)
        set(v) = sp.edit().putBoolean("startOnBoot", v).apply()

    /** True while the user wants the bridge running (survives reboots / app updates). */
    var enabled: Boolean
        get() = sp.getBoolean("enabled", false)
        set(v) = sp.edit().putBoolean("enabled", v).apply()
}
