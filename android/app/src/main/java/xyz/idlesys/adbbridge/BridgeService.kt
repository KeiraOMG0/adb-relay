package xyz.idlesys.adbbridge

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.net.InetAddress
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.SocketFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class BridgeService : Service() {
    companion object {
        const val ACTION_STOP = "xyz.idlesys.adbbridge.STOP"
        private const val CHANNEL = "bridge"
        private const val NOTIF_ID = 1
        private const val SEND_QUEUE_LIMIT = 2L * 1024 * 1024
        private const val LAN_PROBE_MS = 60_000L

        fun start(ctx: Context) {
            ctx.startForegroundService(Intent(ctx, BridgeService::class.java))
        }
    }

    // All connection state below is only touched on `exec`.
    private val exec = Executors.newSingleThreadScheduledExecutor()
    private val streamPool = Executors.newCachedThreadPool()
    private var control: WebSocket? = null
    private var reconnect: ScheduledFuture<*>? = null
    private var backoffMs = 1000L
    private var lastNetwork: Network? = null
    private var online = false
    private var lanProbe: ScheduledFuture<*>? = null
    private var probing: WebSocket? = null
    private var lowLatencyOn = false

    /** Relay the control connection is using; data streams follow it. */
    private class Route(val base: String, val client: OkHttpClient, val lan: Boolean)
    @Volatile private var route: Route? = null

    @Volatile private var running = false
    private val activeStreams = AtomicInteger()
    private val openSockets: MutableSet<Socket> = ConcurrentHashMap.newKeySet()

    private lateinit var prefs: Prefs
    private lateinit var http: OkHttpClient
    private var lanHttp: OkHttpClient? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var netCallbackRegistered = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        http = OkHttpClient.Builder()
            .socketFactory(NoDelaySocketFactory)
            .pingInterval(20, TimeUnit.SECONDS)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .build()
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, "ADB Bridge", NotificationManager.IMPORTANCE_LOW)
        )
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            prefs.enabled = false
            stopSelf()
            return START_NOT_STICKY
        }
        val n = buildNotification("Starting…")
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIF_ID, n)
        }
        if (!running) {
            running = true
            BridgeState.running = true
            prefs.enabled = true
            acquireLocks()
            exec.execute { setup() }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        BridgeState.running = false
        if (netCallbackRegistered) {
            try {
                getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(netCallback)
            } catch (_: Exception) {
            }
        }
        exec.execute {
            reconnect?.cancel(false)
            lanProbe?.cancel(false)
            probing?.cancel()
            control?.close(1000, "stopping")
            control = null
        }
        exec.shutdown()
        openSockets.forEach { closeQuietly(it) }
        wakeLock?.let { if (it.isHeld) it.release() }
        wifiLock?.let { if (it.isHeld) it.release() }
        val port = prefs.adbPort
        val restoreWifi = lowLatencyOn
        Thread {
            Adbd.disable(port)
            if (restoreWifi) RootShell.run("cmd wifi force-low-latency-mode disabled")
        }.start()
        BridgeState.setStatus("Stopped")
        super.onDestroy()
    }

    // ---- setup / relay control connection ----------------------------------

    private fun setup() {
        if (prefs.token.isBlank()) return fatal("No relay token set")
        if (prefs.relayUrl.isBlank()) return fatal("No relay URL set")
        BridgeState.setStatus("Configuring adbd on 127.0.0.1:${prefs.adbPort} (root)…")
        val r = Adbd.enable(prefs.adbPort, prefs.firewall, packageName)
        if (!r.ok) {
            BridgeState.log("su: ${r.output.ifBlank { "exit ${r.code}" }}")
            // Without root we can still bridge an adbd that already listens on the port (emulators,
            // or adbd configured by other means), just without the firewall rule.
            if (!Adbd.isListening(prefs.adbPort)) return fatal("Root denied: grant ADB Bridge root in the KernelSU / Magisk manager")
            BridgeState.log("Root denied, but adbd already listens on :${prefs.adbPort}: continuing without the firewall rule")
        }
        if (!Adbd.isListening(prefs.adbPort)) BridgeState.log("Warning: adbd is not listening on :${prefs.adbPort} yet")
        if (prefs.lowLatencyWifi) {
            val w = RootShell.run("cmd wifi force-low-latency-mode enabled")
            lowLatencyOn = w.ok
            BridgeState.log(if (w.ok) "Wi-Fi low-latency mode on" else "Wi-Fi low-latency mode failed: ${w.output}")
        }
        lanHttp = buildLanClient()
        connectControl()
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(netCallback)
        netCallbackRegistered = true
    }

    private fun fatal(msg: String) {
        BridgeState.setStatus(msg)
        prefs.enabled = false
        stopSelf()
    }

    private fun endpoint(base: String, path: String) =
        base.trim().trimEnd('/') + path + "?device=" + URLEncoder.encode(prefs.device, "UTF-8")

    private fun publicRoute() = Route(prefs.relayUrl, http, false)
    private fun lanRoute() = lanHttp?.let { Route(prefs.lanRelayUrl, it, true) }

    /**
     * Client for the LAN relay: trusts exactly one self-signed certificate (by SHA-256 pin)
     * and nothing else, so the hostname check is unnecessary. Short connect timeout so that
     * off-LAN we fall back to the public relay quickly.
     */
    private fun buildLanClient(): OkHttpClient? {
        val url = prefs.lanRelayUrl.trim()
        val pin = prefs.lanPin.trim().lowercase()
        if (!url.startsWith("wss://") || !Regex("[0-9a-f]{64}").matches(pin)) return null
        val tm = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) =
                throw CertificateException("not a server")

            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                val got = MessageDigest.getInstance("SHA-256").digest(chain[0].encoded)
                    .joinToString("") { "%02x".format(it) }
                if (got != pin) throw CertificateException("LAN relay certificate does not match the pin")
            }

            override fun getAcceptedIssuers() = arrayOf<X509Certificate>()
        }
        val ctx = SSLContext.getInstance("TLS").apply { init(null, arrayOf(tm), null) }
        return http.newBuilder()
            .sslSocketFactory(ctx.socketFactory, tm)
            .hostnameVerifier { _, _ -> true }
            .connectTimeout(2500, TimeUnit.MILLISECONDS)
            .build()
    }

    private fun request(url: String) =
        Request.Builder().url(url).header("Authorization", "Bearer ${prefs.token}").build()

    /** Connects the control socket: LAN relay first when configured, else/then the public one. */
    private fun connectControl(tryLan: Boolean = true) {
        if (!running) return
        reconnect?.cancel(false)
        reconnect = null
        lanProbe?.cancel(false)
        lanProbe = null
        probing?.cancel()
        probing = null
        control?.cancel()
        val r = (if (tryLan) lanRoute() else null) ?: publicRoute()
        setOnline(false, if (r.lan) "Connecting to relay (LAN)…" else "Connecting to relay…")
        control = openControl(r, probe = false)
    }

    /** While on the public relay, periodically check whether the LAN relay became reachable. */
    private fun scheduleLanProbe() {
        if (lanHttp == null || lanProbe != null) return
        lanProbe = exec.schedule({
            lanProbe = null
            if (running && route?.lan == false && probing == null) {
                lanRoute()?.let { probing = openControl(it, probe = true) }
            }
        }, LAN_PROBE_MS, TimeUnit.MILLISECONDS)
    }

    private fun openControl(r: Route, probe: Boolean): WebSocket =
        r.client.newWebSocket(request(endpoint(r.base, "/phone/control")), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = exec.execute {
                if (probe) {
                    if (probing !== webSocket) return@execute
                    // The relay replaces our old (public) control socket with this one.
                    probing = null
                    val old = control
                    control = webSocket
                    old?.close(1000, "switching to LAN")
                    BridgeState.log("LAN relay reachable again, switched to it")
                } else if (control !== webSocket) return@execute
                backoffMs = 1000
                route = r
                setOnline(true, if (r.lan) "Online via LAN" else if (prefs.hosted) "Online (end-to-end encrypted)" else "Online via relay")
                if (!r.lan) scheduleLanProbe()
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                try {
                    val msg = JSONObject(text)
                    if (msg.optString("type") == "open") {
                        val peer = if (msg.optBoolean("e2e", false)) msg.optString("peer", "") else ""
                        openStream(msg.getString("id"), peer)
                    }
                } catch (e: Exception) {
                    BridgeState.log("Bad relay message: ${e.message}")
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) =
                lost(webSocket, "closed ($code ${reason.ifBlank { "" }})".replace(" )", ")"))

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val why = when (response?.code) {
                    401 -> "relay rejected the token (401)"
                    null -> t.message ?: t.javaClass.simpleName
                    else -> "HTTP ${response.code}"
                }
                exec.execute {
                    if (probe) {
                        if (probing === webSocket) {
                            probing = null
                            scheduleLanProbe()
                        }
                        return@execute
                    }
                    if (r.lan && control === webSocket && route !== r) {
                        // LAN relay not reachable (never opened): go straight to the public one.
                        control = null
                        BridgeState.log("LAN relay unreachable ($why), using the public relay")
                        connectControl(tryLan = false)
                        return@execute
                    }
                    lost(webSocket, why)
                }
            }
        })

    private fun lost(ws: WebSocket, why: String) = exec.execute {
        if (control !== ws) return@execute
        control = null
        route = null
        BridgeState.log("Relay connection lost: $why")
        scheduleReconnect()
    }

    private fun scheduleReconnect() {
        if (!running || reconnect != null) return
        setOnline(false, "Offline: retrying in ${backoffMs / 1000}s")
        reconnect = exec.schedule({ reconnect = null; connectControl() }, backoffMs, TimeUnit.MILLISECONDS)
        backoffMs = (backoffMs * 2).coerceAtMost(30_000)
    }

    private val netCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = exec.execute {
            val changed = lastNetwork != null && lastNetwork != network
            lastNetwork = network
            if (!running) return@execute
            if (changed || control == null) {
                BridgeState.log(if (changed) "Network changed, reconnecting" else "Network available, reconnecting")
                backoffMs = 1000
                connectControl()
            }
        }
    }

    // ---- per-ADB-connection streams ----------------------------------------

    private fun connectLocal(port: Int): Socket? = try {
        Socket().apply {
            tcpNoDelay = true
            connect(InetSocketAddress("127.0.0.1", port), 2000)
        }
    } catch (_: IOException) {
        null
    }

    /**
     * Decides whether a stream may open: hosted accounts require end-to-end encryption (a relay that
     * does not offer it could read the traffic), and the PC key is pinned on first use.
     * Returns the peer key to use ("" = plain stream, self-hosted only) or null to refuse.
     */
    private fun peerFor(offered: String): String? {
        if (!prefs.hosted) return offered
        if (offered.isEmpty() || prefs.e2ePriv.isEmpty()) {
            BridgeState.log("Refused an ADB connection: the relay did not offer end-to-end encryption")
            return null
        }
        if (!E2e.validPublic(offered)) {
            BridgeState.log("Refused an ADB connection: invalid PC key")
            return null
        }
        if (prefs.e2ePeer != offered) {
            val code = E2e.safetyCode(offered, prefs.e2ePub)
            if (prefs.e2ePeer.isNotEmpty() && prefs.strictPeer) {
                BridgeState.log("Refused: the PC key changed (new safety code $code). Re-pair, or turn off strict mode.")
                return null
            }
            BridgeState.log(if (prefs.e2ePeer.isEmpty()) "PC key pinned. Safety code $code" else "WARNING: the PC key changed (re-paired?). New safety code $code")
            prefs.e2ePeer = offered
        }
        return offered
    }

    private fun openStream(id: String, offeredPeer: String = "") = streamPool.execute {
        val peer = peerFor(offeredPeer) ?: return@execute
        val port = prefs.adbPort
        var sock = connectLocal(port)
        if (sock == null) {
            BridgeState.log("adbd not reachable on :$port, re-applying root setup")
            Adbd.enable(port, prefs.firewall, packageName)
            sock = connectLocal(port)
        }
        if (sock == null) {
            BridgeState.log("adbd still unreachable; dropping ADB connection")
            return@execute
        }
        openSockets += sock
        val n = activeStreams.incrementAndGet()
        BridgeState.log("ADB session opened ($n active)")
        refreshNotification()
        dialData(route ?: publicRoute(), id, sock, peer)
    }

    private fun dialData(r: Route, id: String, sock: Socket, peer: String) {
        val url = endpoint(r.base, "/phone/data") + "&id=" + URLEncoder.encode(id, "UTF-8")
        r.client.newWebSocket(request(url), StreamListener(sock, r, id, peer))
    }

    /**
     * One ADB connection. With a [peer] key the stream is end-to-end encrypted: exchange hellos, derive
     * keys, exchange CONFIRM frames, and only then start reading from adbd (so no plaintext ever leaves).
     */
    private inner class StreamListener(
        private val sock: Socket, private val r: Route, private val id: String, private val peer: String,
    ) : WebSocketListener() {
        private val finished = AtomicBoolean(false)
        private val opened = AtomicBoolean(false)
        private val out = sock.getOutputStream()
        private val handshake = if (peer.isNotEmpty()) E2e.PhoneHandshake(prefs.e2ePriv, peer) else null
        @Volatile private var session: E2e.Session? = null
        @Volatile private var confirmed = handshake == null

        override fun onOpen(webSocket: WebSocket, response: Response) {
            opened.set(true)
            if (handshake == null) streamPool.execute { pumpToRelay(webSocket) }
            else webSocket.send(handshake.hello.toByteString())
        }

        private fun pumpToRelay(ws: WebSocket) {
            val buf = ByteArray(64 * 1024)
            try {
                val input = sock.getInputStream()
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    while (ws.queueSize() > SEND_QUEUE_LIMIT && !finished.get()) Thread.sleep(5)
                    val s = session
                    val frame = if (s != null) s.encrypt(buf, 0, n).toByteString() else buf.toByteString(0, n)
                    if (!ws.send(frame)) break
                }
            } catch (_: Exception) {
            }
            ws.close(1000, null)
            finish()
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            try {
                if (handshake == null) {
                    bytes.write(out)
                    return
                }
                val s = session
                when {
                    s == null -> {
                        val ns = handshake.finish(bytes.toByteArray())
                        session = ns
                        webSocket.send(ns.encrypt(E2e.CONFIRM).toByteString())
                    }
                    !confirmed -> {
                        if (!s.decrypt(bytes.toByteArray()).contentEquals(E2e.CONFIRM)) throw SecurityException("bad confirm")
                        confirmed = true
                        streamPool.execute { pumpToRelay(webSocket) }
                    }
                    else -> out.write(s.decrypt(bytes.toByteArray()))
                }
            } catch (e: IOException) {
                webSocket.cancel()
                finish()
            } catch (e: Exception) {
                // Bad hello, failed key proof or tampered frame: drop it, never fall back to plaintext.
                BridgeState.log(if (!confirmed) "Refused an ADB connection: the PC could not prove its key" else "Dropped an ADB connection: corrupted encrypted data")
                webSocket.cancel()
                finish()
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            finish()
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = finish()
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            if (r.lan && !opened.get() && !finished.get()) {
                // LAN dropped between the control message and this dial; the relay
                // still holds the stream, so retry it over the public relay.
                dialData(publicRoute(), id, sock, peer)
                return
            }
            finish()
        }

        private fun finish() {
            if (!finished.compareAndSet(false, true)) return
            closeQuietly(sock)
            openSockets -= sock
            val n = activeStreams.decrementAndGet()
            BridgeState.log("ADB session closed ($n active)")
            refreshNotification()
        }
    }

    // ---- notification / locks / helpers ------------------------------------

    private fun setOnline(isOnline: Boolean, status: String) {
        online = isOnline
        BridgeState.setStatus(status)
        refreshNotification()
    }

    private fun refreshNotification() {
        if (!running) return
        val sessions = activeStreams.get()
        val text = BridgeState.status + if (sessions > 0) " · $sessions ADB session(s)" else ""
        getSystemService(NotificationManager::class.java).notify(NOTIF_ID, buildNotification(text))
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
        )
        val stop = PendingIntent.getService(
            this, 1, Intent(this, BridgeService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE
        )
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_bridge)
            .setContentTitle("ADB Bridge")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Stop", stop).build())
            .build()
    }

    @SuppressLint("WakelockTimeout")
    @Suppress("DEPRECATION")
    private fun acquireLocks() {
        if (!prefs.keepAwake) return
        wakeLock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AdbBridge::tunnel")
            .apply { setReferenceCounted(false); acquire() }
        wifiLock = (applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
            .createWifiLock(
                // HIGH_PERF is a no-op since Android 10; LOW_LATENCY is its replacement.
                if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                else WifiManager.WIFI_MODE_FULL_HIGH_PERF,
                "AdbBridge::wifi"
            )
            .apply { setReferenceCounted(false); acquire() }
    }

    private fun closeQuietly(s: Socket) {
        try {
            s.close()
        } catch (_: IOException) {
        }
    }
}

/** Disables Nagle on the relay sockets: ADB writes small header/payload pairs back to back. */
private object NoDelaySocketFactory : SocketFactory() {
    private val base = getDefault()
    private fun Socket.noDelay() = apply { tcpNoDelay = true }
    override fun createSocket(): Socket = base.createSocket().noDelay()
    override fun createSocket(host: String, port: Int): Socket = base.createSocket(host, port).noDelay()
    override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
        base.createSocket(host, port, localHost, localPort).noDelay()
    override fun createSocket(host: InetAddress, port: Int): Socket = base.createSocket(host, port).noDelay()
    override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
        base.createSocket(address, port, localAddress, localPort).noDelay()
}
