package xyz.idlesys.adbbridge

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject

class MainActivity : Activity() {
    private lateinit var prefs: Prefs
    private lateinit var status: TextView
    private lateinit var relay: EditText
    private lateinit var lanRelay: EditText
    private lateinit var token: EditText
    private lateinit var device: EditText
    private lateinit var port: EditText
    private lateinit var firewall: CheckBox
    private lateinit var keepAwake: CheckBox
    private lateinit var lowLatency: CheckBox
    private lateinit var boot: CheckBox
    private lateinit var toggle: Button
    private lateinit var log: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        prefs = Prefs(this)
        status = findViewById(R.id.status)
        relay = findViewById(R.id.relay)
        lanRelay = findViewById(R.id.lanRelay)
        token = findViewById(R.id.token)
        device = findViewById(R.id.device)
        port = findViewById(R.id.port)
        firewall = findViewById(R.id.firewall)
        keepAwake = findViewById(R.id.keepAwake)
        lowLatency = findViewById(R.id.lowLatency)
        boot = findViewById(R.id.boot)
        toggle = findViewById(R.id.toggle)
        log = findViewById(R.id.log)

        relay.setText(prefs.relayUrl)
        lanRelay.setText(prefs.lanRelayUrl)
        token.setText(prefs.token)
        device.setText(prefs.device)
        port.setText(prefs.adbPort.toString())
        firewall.isChecked = prefs.firewall
        keepAwake.isChecked = prefs.keepAwake
        lowLatency.isChecked = prefs.lowLatencyWifi
        boot.isChecked = prefs.startOnBoot
        boot.setOnCheckedChangeListener { _, checked -> prefs.startOnBoot = checked }

        toggle.setOnClickListener {
            if (BridgeState.running) stopBridge() else if (save()) startBridge()
        }
        if (savedInstanceState == null) handleImport(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleImport(intent)
    }

    private fun startBridge() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        BridgeService.start(this)
    }

    private fun stopBridge() {
        prefs.enabled = false
        stopService(Intent(this, BridgeService::class.java))
    }

    /** `adb-bridge setup` launches us with --ez import true after pushing a settings file. */
    private fun handleImport(intent: Intent?) {
        if (intent?.getBooleanExtra("import", false) != true) return
        intent.removeExtra("import")
        Thread {
            val json = SetupImport.take()
            runOnUiThread { applyImport(json) }
        }.start()
    }

    private fun applyImport(json: String?) {
        val o = try {
            JSONObject(json ?: "")
        } catch (_: Exception) {
            BridgeState.log("Setup import: no settings file found (or root denied)")
            Toast.makeText(this, "No setup file found. Run `adb-bridge setup` on the PC.", Toast.LENGTH_LONG).show()
            return
        }
        val before = listOf(prefs.relayUrl, prefs.lanRelayUrl, prefs.lanPin, prefs.token, prefs.device, prefs.adbPort)
        relay.setText(o.optString("relay", prefs.relayUrl))
        lanRelay.setText(o.optString("lanRelay", prefs.lanRelayUrl))
        if (o.has("lanPin")) prefs.lanPin = o.getString("lanPin")
        token.setText(o.optString("token", prefs.token))
        device.setText(o.optString("device", prefs.device))
        port.setText(o.optInt("port", prefs.adbPort).toString())
        if (o.has("startOnBoot")) boot.isChecked = o.getBoolean("startOnBoot")
        if (!save()) return
        val changed = before != listOf(prefs.relayUrl, prefs.lanRelayUrl, prefs.lanPin, prefs.token, prefs.device, prefs.adbPort)
        BridgeState.log("Settings imported from PC" + if (changed) "" else " (unchanged)")
        Toast.makeText(this, "Settings imported from PC", Toast.LENGTH_SHORT).show()
        when {
            !BridgeState.running -> startBridge()
            changed -> {
                // Restart so the service picks up the new settings.
                stopBridge()
                Handler(Looper.getMainLooper()).postDelayed({ startBridge() }, 2000)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        BridgeState.listener = ::render
        render()
    }

    override fun onPause() {
        BridgeState.listener = null
        super.onPause()
    }

    private fun save(): Boolean {
        val url = relay.text.toString().trim()
        val lan = lanRelay.text.toString().trim()
        val tok = token.text.toString().trim()
        val dev = device.text.toString().trim()
        val p = port.text.toString().toIntOrNull()
        val error = when {
            !url.startsWith("wss://") && !url.startsWith("ws://") -> "Relay URL must start with wss://"
            lan.isNotEmpty() && !lan.startsWith("wss://") -> "LAN relay URL must start with wss://"
            tok.isEmpty() -> "Enter the relay token"
            !Regex("[A-Za-z0-9_-]{1,64}").matches(dev) -> "Device name: letters, digits, - and _ only"
            p == null || p !in 1..65535 -> "Invalid adbd port"
            else -> null
        }
        if (error != null) {
            Toast.makeText(this, error, Toast.LENGTH_LONG).show()
            return false
        }
        if (url.startsWith("ws://")) {
            Toast.makeText(this, "Warning: ws:// sends the token unencrypted", Toast.LENGTH_LONG).show()
        }
        prefs.relayUrl = url
        prefs.lanRelayUrl = lan
        prefs.token = tok
        prefs.device = dev
        prefs.adbPort = p!!
        prefs.firewall = firewall.isChecked
        prefs.keepAwake = keepAwake.isChecked
        prefs.lowLatencyWifi = lowLatency.isChecked
        return true
    }

    private fun render() {
        val running = BridgeState.running
        status.text = BridgeState.status
        log.text = BridgeState.logText()
        toggle.text = if (running) "Stop bridge" else "Start bridge"
        for (v in listOf(relay, lanRelay, token, device, port, firewall, keepAwake, lowLatency)) v.isEnabled = !running
    }
}
