package xyz.idlesys.adbbridge

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.net.Uri
import android.view.View
import android.widget.LinearLayout
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit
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
    private lateinit var pairedInfo: TextView
    private lateinit var pairForm: LinearLayout
    private lateinit var pairServer: EditText
    private lateinit var pairCode: EditText
    private lateinit var pairButton: Button
    private lateinit var unpairButton: Button
    private lateinit var strictPeer: CheckBox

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
        pairedInfo = findViewById(R.id.pairedInfo)
        pairForm = findViewById(R.id.pairForm)
        pairServer = findViewById(R.id.pairServer)
        pairCode = findViewById(R.id.pairCode)
        pairButton = findViewById(R.id.pairButton)
        unpairButton = findViewById(R.id.unpairButton)
        strictPeer = findViewById(R.id.strictPeer)
        pairServer.setText(prefs.server.ifEmpty { DEFAULT_SERVER })
        strictPeer.isChecked = prefs.strictPeer
        strictPeer.setOnCheckedChangeListener { _, checked -> prefs.strictPeer = checked }
        pairButton.setOnClickListener {
            confirmPair(pairServer.text.toString().trim(), pairCode.text.toString().trim())
        }
        unpairButton.setOnClickListener { confirmUnpair() }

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
        if (savedInstanceState == null) { handleImport(intent); handlePairLink(intent) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleImport(intent)
        handlePairLink(intent)
    }

    // ---- hosted-account pairing ------------------------------------------------

    /** adbbridge://pair?server=...&code=... from the website. Never pairs without an explicit confirmation. */
    private fun handlePairLink(intent: Intent?) {
        val uri: Uri = intent?.data ?: return
        if (intent.action != Intent.ACTION_VIEW || uri.scheme != "adbbridge" || uri.host != "pair") return
        intent.data = null
        val server = uri.getQueryParameter("server").orEmpty()
        val code = uri.getQueryParameter("code").orEmpty()
        pairServer.setText(server)
        pairCode.setText(code)
        confirmPair(server, code)
    }

    private fun confirmPair(serverIn: String, code: String) {
        val server = serverIn.trimEnd('/')
        val host = Uri.parse(server).host.orEmpty()
        val error = when {
            host.isEmpty() || !(server.startsWith("https://") || (BuildConfig.DEBUG && server.startsWith("http://"))) ->
                "The server must be an https:// address"
            !Regex("[0-9A-Za-z]{5}-?[0-9A-Za-z]{5}").matches(code.replace(" ", "")) -> "Enter the 10-character phone code from the website"
            else -> null
        }
        if (error != null) {
            Toast.makeText(this, error, Toast.LENGTH_LONG).show()
            return
        }
        AlertDialog.Builder(this)
            .setTitle("Pair with $host?")
            .setMessage(
                "This gives the account that created code $code ADB access to this phone " +
                    "(on a rooted phone that means full control).\n\nOnly continue if you started this " +
                    "pairing yourself, from your own account on $host." +
                    if (prefs.token.isNotEmpty()) "\n\nYour current relay settings will be replaced." else ""
            )
            .setPositiveButton("Pair") { _, _ -> pair(server, code) }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun pair(server: String, code: String) {
        pairButton.isEnabled = false
        BridgeState.log("Pairing with $server...")
        Thread {
            val result = runCatching {
                val keys = E2e.generateStatic()
                val body = JSONObject().put("code", code).put("kind", "phone").put("publicKey", keys.pubB64).toString()
                val client = OkHttpClient.Builder().callTimeout(20, TimeUnit.SECONDS).build()
                val req = Request.Builder().url("$server/api/pair").post(body.toRequestBody("application/json".toMediaType())).build()
                client.newCall(req).execute().use { res ->
                    val json = JSONObject(res.body?.string().orEmpty().ifEmpty { "{}" })
                    if (!res.isSuccessful) throw IllegalStateException(json.optString("error", "server answered ${res.code}"))
                    Pair(json, keys)
                }
            }
            runOnUiThread {
                pairButton.isEnabled = true
                result.onSuccess { (json, keys) -> applyPairing(server, json, keys) }
                    .onFailure {
                        BridgeState.log("Pairing failed: ${it.message}")
                        Toast.makeText(this, "Pairing failed: ${it.message}", Toast.LENGTH_LONG).show()
                    }
            }
        }.start()
    }

    private fun applyPairing(server: String, json: JSONObject, keys: E2e.StaticKey) {
        val relayUrl = json.optString("relay")
        val tok = json.optString("token")
        val dev = json.optString("device")
        val relayOk = relayUrl.startsWith("wss://") || (BuildConfig.DEBUG && relayUrl.startsWith("ws://"))
        if (!relayOk || tok.isEmpty() || dev.isEmpty()) {
            Toast.makeText(this, "Pairing failed: unexpected answer from the server", Toast.LENGTH_LONG).show()
            return
        }
        prefs.hosted = true
        prefs.server = server
        prefs.deviceName = json.optString("name", dev)
        prefs.e2ePriv = keys.privB64
        prefs.e2ePub = keys.pubB64
        prefs.e2ePeer = if (json.isNull("peer")) "" else json.optString("peer")
        prefs.lanPin = ""
        relay.setText(relayUrl)
        lanRelay.setText("")
        token.setText(tok)
        device.setText(dev)
        pairCode.setText("")
        if (!save()) return
        BridgeState.log("Paired as \"${prefs.deviceName}\" on $server")
        Toast.makeText(this, "Paired", Toast.LENGTH_SHORT).show()
        if (BridgeState.running) {
            stopBridge()
            Handler(Looper.getMainLooper()).postDelayed({ startBridge() }, 2000)
        } else {
            startBridge()
        }
        render()
    }

    private fun confirmUnpair() {
        AlertDialog.Builder(this)
            .setTitle("Unpair this phone?")
            .setMessage("The bridge stops and the account can no longer reach this phone. You can pair again with a new code.")
            .setPositiveButton("Unpair") { _, _ ->
                stopBridge()
                prefs.hosted = false
                prefs.token = ""
                prefs.relayUrl = ""
                prefs.e2ePriv = ""
                prefs.e2ePub = ""
                prefs.e2ePeer = ""
                prefs.deviceName = ""
                relay.setText("")
                token.setText("")
                BridgeState.log("Unpaired")
                render()
            }
            .setNegativeButton("Cancel", null)
            .show()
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
        if (!prefs.hosted && (url != prefs.relayUrl || tok != prefs.token)) {
            // Manual settings: drop any hosted-account state.
            prefs.e2ePeer = ""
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
        val hosted = prefs.hosted
        for (v in listOf(relay, lanRelay, token, device)) if (hosted) v.isEnabled = false
        pairForm.visibility = if (hosted) View.GONE else View.VISIBLE
        unpairButton.visibility = if (hosted) View.VISIBLE else View.GONE
        strictPeer.visibility = if (hosted) View.VISIBLE else View.GONE
        pairedInfo.text = if (hosted) {
            val code = if (prefs.e2ePeer.isNotEmpty()) E2e.safetyCode(prefs.e2ePeer, prefs.e2ePub) else "appears once the PC is paired"
            "Paired as \"${prefs.deviceName}\" on ${Uri.parse(prefs.server).host}\nEnd-to-end encrypted. Safety code: $code\n" +
                "It must match the code on the website and in `adb-bridge status` on your PC."
        } else {
            "Get a code from the website's dashboard (Add phone), or scan its QR code with the camera."
        }
    }

    companion object {
        const val DEFAULT_SERVER = "https://bridge.idlesys.xyz"
    }
}
