package org.bloodlet.radio

import android.app.*
import android.content.*
import android.graphics.Bitmap
import android.media.*
import android.media.session.MediaSession
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.*

@Suppress("unused") // Private callbacks invoked by the Blood service binding.
internal class RadioService : Service(), AudioManager.OnAudioFocusChangeListener, Runnable {
    inner class Local : Binder() { val radio get() = this@RadioService }
    override fun onBind(intent: Intent) = Local()
    override fun onStartCommand(intent: Intent?, flags: Int, id: Int): Int {
        if (intent?.action == "pause") action(PAUSE)
        if (intent?.action == "play") action(RESUME)
        if (intent?.action == "previous") action(PREVIOUS)
        if (intent?.action == "next") action(NEXT)
        if (!playing && !media.isActive) stopSelf(id)
        return START_NOT_STICKY
    }

    companion object {
        const val DROP = 0
        const val PAUSE = 1
        const val RESUME = 2
        const val PREVIEW = 4
        const val SELECT = 5
        private const val RELIST = 19
        private const val REOPEN = 8
        private const val FOCUS = 9
        private const val PREVIOUS = 16
        private const val NEXT = 17
        private const val NETWORK = 18
        private const val UNDERLAY = 20
    }

    var changed: (() -> Unit)? = null
    lateinit var servers: Servers
        private set
    var directoryChanged: (() -> Unit)? = null
    var channels = emptyList<Channel>()
        private set
    val count get() = channels.size
    private var audible = 0
    private var mediaOwner: Endpoint? = null
    private var lifecycle = 0L
    private val current get() = channels.getOrNull(audible - 1)
    private var autoplay = false
    var shown = 0
        private set
    private var playing = false
    var model = byteArrayOf()
        private set
    var offset = 0L
        private set
    val covers = mutableMapOf<String, Bitmap>()
    private val loads = mutableMapOf<String, SocketIO>()
    private val subscriptions = mutableMapOf<Int, Feed>()
    var listener = 0L
        private set
    private var serial = 0
    private var connection: Playback? = null
    private var focusHeld = false
    private lateinit var media: MediaSession
    private lateinit var lock: PowerManager.WakeLock
    private lateinit var focus: AudioFocusRequest
    private val handler = main
    override fun run() {
        Core.renew(this, listener)
        Diagnostics.record("wake", attempt, "held" to if (lock.isHeld) 1L else 0L)
    }

    private val attempt get() = connection?.attempt ?: 0L
    private var retrying = false
    private var generation = -1L
    private fun continuity() = Continuity { ms, kind ->
        Diagnostics.record("gap", attempt, "duration_ms" to ms, "kind" to kind)
    }
    private var history = continuity()
    private var powerState = -1L
    private val monitor = object : Runnable {
        override fun run() {
            val stream = connection ?: return
            if (Diagnostics.enabled) {
                val now = SystemClock.elapsedRealtime()
                if (generation != Diagnostics.generation) {
                    history = continuity()
                    generation = Diagnostics.generation
                    powerState = -1
                }
                stream.sample(now, history)
                val pm = getSystemService(PowerManager::class.java)
                val state = (if (pm.isInteractive) 1L else 0L) + (if (pm.isPowerSaveMode) 2L else 0L) +
                    (if (pm.isDeviceIdleMode) 4L else 0L) + (if (lock.isHeld) 8L else 0L)
                if (powerState != state) Diagnostics.record("power", attempt, "flags" to state)
                powerState = state
            }
            handler.postDelayed(this, if (Diagnostics.enabled) 250L else 2000L)
        }
    }

    private fun retireHistory(retry: Boolean) {
        handler.removeCallbacks(monitor)
        if (!Diagnostics.enabled || generation != Diagnostics.generation) return
        val now = SystemClock.elapsedRealtime()
        connection?.sample(now, history)
        history.retire(now, retry)
    }
    override fun onAudioFocusChange(change: Int) = action(FOCUS, change)
    private fun attach(wake: PowerManager.WakeLock, request: AudioFocusRequest, session: MediaSession) {
        lock = wake
        focus = request
        media = session
    }
    // Android can replace the default route without first sending onLost.
    // Observe the app's default (including VPNs), not every nearby network.
    private var route: Network? = null
    private val handoff = Handoff()
    private var checkRoute: Runnable? = null
    private var pendingRetry: Runnable? = null
    private var transientFailure = false

    private fun cancelRouteCheck() {
        checkRoute?.let { handler.removeCallbacks(it) }
        checkRoute = null
    }

    private fun routeHint(hint: Handoff.Hint) {
        if (hint == Handoff.Hint.NONE) return
        if (hint == Handoff.Hint.TRANSPORT) step(UNDERLAY, 0)
        if (hint != Handoff.Hint.CHECK) {
            refreshUnavailable()
            // Only expedite ordinary failure backoff, not a station switch,
            // release delay or the server's listener-capacity retry.
            pendingRetry?.let { handler.removeCallbacks(it); it.run(); return }
        }
        val stream = connection ?: return
        if (checkRoute != null) return
        val probe = Handoff.Probe(stream.progress, stream.depthMs())
        checkRoute = Runnable {
            checkRoute = null
            if (stream === connection && handoff.restartIfStale(probe, stream.progress, SystemClock.elapsedRealtime())) {
                action(NETWORK, 1)
            }
        }.also { handler.postDelayed(it, probe.delayMs) }
    }

    private val routes = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            if (network == route) return
            route = network
            handoff.reset()
            action(NETWORK, 1)
            refreshUnavailable()
        }
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            if (route != network) return
            val flags = (if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) Handoff.WIFI else 0L) +
                (if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) Handoff.CELL else 0L) +
                (if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) Handoff.VPN else 0L) +
                (if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) Handoff.VALIDATED else 0L) +
                (if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) Handoff.ETHERNET else 0L) +
                (if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED)) 0L else Handoff.SUSPENDED)
            if (flags != handoff.previous) Diagnostics.record("transport", attempt, "flags" to flags)
            routeHint(handoff.change(flags, SystemClock.elapsedRealtime()))
        }
        override fun onLost(network: Network) {
            if (network != route) return
            route = null
            action(NETWORK, 0)
        }
    }
    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) { action(PAUSE) }
    }
    override fun onCreate() {
        super.onCreate()
        Diagnostics.init(applicationContext)
        val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(noisy, filter, RECEIVER_NOT_EXPORTED)
        else registerReceiver(noisy, filter)
        check(Core.attach(this, handler, object : MediaSession.Callback() {
            override fun onPlay() = action(RESUME)
            override fun onSkipToPrevious() = action(PREVIOUS)
            override fun onSkipToNext() = action(NEXT)
            override fun onPause() = action(PAUSE)
            override fun onStop() { action(PAUSE); finishPlayback() }
        }))
        servers = Servers(getSharedPreferences("listener", MODE_PRIVATE), ::publish)
        servers.restore()
        val connectivity = getSystemService(ConnectivityManager::class.java)
        route = connectivity.activeNetwork
        connectivity.registerDefaultNetworkCallback(routes, handler)
    }

    private fun refreshUnavailable() {
        servers.accounts.filter { it.error == "Unavailable" }.forEach { servers.refresh(it) }
    }

    private fun publish() {
        val next = servers.channels()
        val preferred = servers.preferred
        val initial = next.indexOfFirst { it.endpoint != null && it.account === preferred && it.station.id == preferred?.last }
            .takeIf { it >= 0 } ?: next.indexOfFirst { it.endpoint != null && it.account === preferred }
            .takeIf { it >= 0 } ?: next.indexOfFirst { it.endpoint != null }
        val previous = current
        if (previous != null && next.none { it.endpoint === previous.endpoint && it.station.id == previous.station.id }) {
            disconnect()
        }
        // Paused media controls can outlive a session. Never leave a removed
        // account's metadata visible or let its Play button tune a different server.
        if (mediaOwner != null && next.none { it.endpoint === mediaOwner }) finishPlayback()
        if (initial < 0) {
            disconnect()
        } else {
            val restore = servers.restoring && preferred?.loading != true
            val changed = next.size != channels.size || next.indices.any { i ->
                val a = next[i]; val b = channels[i]
                a.token != b.token || a.endpoint !== b.endpoint || a.station != b.station || a.label != b.label
            }
            if (changed) {
                val rows = org.json.JSONArray()
                next.forEach { rows.put(it.row()) }
                val updated = Core.relist(listener, rows.toString().toByteArray(), initial + 1)
                check(updated != 0L)
                subscriptions.values.forEach { it.close() }
                subscriptions.clear()
                channels = next
                listener = updated
                step(RELIST, 0)
            }
            if (restore) {
                servers.restoring = false
                step(PREVIEW, initial + 1)
                autoplay = true
            }
        }
        directoryChanged?.invoke()
    }

    fun resumeOnOpen() {
        if (!servers.restoring) {
            autoplay = false
            step(REOPEN, 0)
        }
        refreshUnavailable()
    }

    fun resumeRestored() { if (autoplay) resumeOnOpen() }

    private fun disconnect() {
        lifecycle++
        autoplay = false
        current?.account?.streaming = false
        if (listener != 0L) Core.destroy(this, listener, focusHeld)
        listener = 0L
        model = byteArrayOf()
        offset = 0L
        subscriptions.values.forEach { it.close() }
        subscriptions.clear()
        loads.values.forEach { it.cancel() }
        loads.clear()
        mediaArt = null
        covers.clear()
        channels = emptyList()
        audible = 0
        shown = 0
        playing = false
    }

    private fun closeStream() {
        cancelRouteCheck()
        pendingRetry?.let { handler.removeCallbacks(it) }
        pendingRetry = null
        if (retrying && !playing) Diagnostics.record("terminal", attempt)
        retireHistory(retrying && playing)
        connection?.close()
        connection = null
    }

    fun action(kind: Int, value: Int = 0) {
        if (kind in DROP..SELECT || kind == PREVIOUS || kind == NEXT) {
            servers.restoring = false
            autoplay = false
        }
        step(kind, value)
    }

    private fun step(event: Int, value: Int, status: Int = 0, data: ByteArray? = null): Int {
        if (listener == 0L) return 0
        when (event) {
            NETWORK -> Diagnostics.record("network", attempt, "online" to value.toLong())
            FOCUS -> Diagnostics.record("focus", attempt, "change" to value.toLong())
            in 0..8, PREVIOUS, NEXT -> Diagnostics.record("action", attempt, "kind" to event.toLong())
        }
        // Native callbacks are synchronous. Preserve a gap across transient
        // failures and handoffs, never across explicit user actions.
        val previous = retrying
        val previousFailure = transientFailure
        transientFailure = event == 11 && status != 429
        retrying = event == NETWORK || event == 11
        val result = try {
            Core.step(this, listener, event, value, status, focusHeld, ticks(), Math.random(), data)
        } finally {
            transientFailure = previousFailure
            retrying = previous
        }
        return if (result < 0) step(-result, 0) else result
    }

    private fun project(seq: Int, display: Int, active: Int, delta: Long, view: ByteArray) {
        serial = seq
        shown = display
        audible = active
        playing = active != 0
        servers.accounts.forEach { it.streaming = it === current?.account }
        model = view
        offset = delta
    }
    private fun remember(station: ByteArray) {
        current?.let { servers.remember(it.account, station.decodeToString()) }
    }
    private fun changed() { changed?.invoke() }
    private fun watch(id: Int, station: ByteArray?) {
        subscriptions.remove(id)?.close()
        if (station != null) subscriptions[id] = Feed(checkNotNull(channels[id - 1].endpoint), station) { code, body ->
            step(12, id, code, body)
        }.also { it.start() }
    }
    private fun schedule(seq: Int, delay: Int, station: ByteArray) {
        val owner = lifecycle
        val server = checkNotNull(current?.endpoint)
        cancelRouteCheck()
        if (retrying) {
            Diagnostics.record("retry", attempt, "delay_ms" to delay.toLong())
            // Failure retires the decoder before its callback. Route changes
            // already went through closeStream and have no active connection.
            if (connection != null) {
                retireHistory(true)
                connection = null
            }
        }
        val open = Runnable {
            if (lifecycle != owner || serial != seq) return@Runnable
            pendingRetry = null
            connection = Playback(server, station,
                ready = { if (lifecycle == owner) step(10, seq) },
                failed = { if (lifecycle == owner) step(11, seq, it) }).also {
                    it.start()
                    if (BuildConfig.DEBUG) handler.post(monitor)
                }
        }
        if (transientFailure) pendingRetry = open
        if (delay == 0) open.run() else handler.postDelayed(open, delay.toLong())
    }
    // Keep only the current system thumbnail. Identity matters: a reload can
    // replace a bitmap at the same path, including across account changes.
    private var mediaArt: Pair<Bitmap, Bitmap>? = null
    private fun thumbnail(source: Bitmap): Bitmap {
        mediaArt?.let { if (it.first === source) return it.second }
        val image = if (maxOf(source.width, source.height) <= 320) source
            else ThumbnailUtils.extractThumbnail(source, 320, 320)
        mediaArt = source to image
        return image
    }
    private fun removeCover(key: ByteArray) {
        if (covers.remove(key.decodeToString()) === mediaArt?.first) mediaArt = null
    }
    private fun cancelCover(key: ByteArray) { loads.remove(key.decodeToString())?.cancel() }
    private fun loadCover(key: ByteArray) {
        val path = key.decodeToString()
        lateinit var call: SocketIO
        val token = path.substringBefore(':').toInt()
        val server = checkNotNull(channels.first { it.token == token }.endpoint)
        call = server.cover(path.substringAfter(':')) { image ->
            if (loads.remove(path, call)) {
                if (image != null) covers[path] = image
                step(13, 0, if (image == null) 0 else 1, key)
            }
        }
        loads[path] = call
    }

    // Retiring a stream (including station changes) must not tear down the
    // foreground service. Give paused system controls a bounded resume window.
    private val expire = Runnable { if (!playing) finishPlayback() }
    private fun finishPlayback() {
        handler.removeCallbacks(expire)
        mediaOwner = null
        mediaArt = null
        media.isActive = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun media(start: Boolean, resumable: Boolean, state: Int, speed: Int,
                      name: String?, artist: String?, artwork: String): Int {
        handler.removeCallbacks(expire)
        val paused = name == null
        if (!paused) mediaOwner = current?.endpoint
        val previous = if (paused && resumable && media.isActive) media.controller.metadata else null
        if (paused && previous == null) {
            finishPlayback()
            return 0
        }
        if (paused) handler.postDelayed(expire, 180_000L)
        return try {
            if (start && !media.isActive) {
                startForegroundService(Intent(this, RadioService::class.java))
                media.isActive = true
            }
            val cover = covers[artwork]?.let(::thumbnail) ?: previous?.getBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART)
            Core.media(this, media, state, speed,
                name ?: previous?.getString(MediaMetadata.METADATA_KEY_TITLE),
                artist ?: previous?.getString(MediaMetadata.METADATA_KEY_ARTIST), cover, R.drawable.icon,
                if (paused) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
                if (count > 1) android.R.drawable.ic_media_previous else 0,
                if (count > 1) android.R.drawable.ic_media_next else 0,
                if (count > 1) intArrayOf(0, 1, 2) else intArrayOf(0))
        } catch (_: IllegalStateException) { 1 }
    }

    override fun onDestroy() {
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(routes)
        servers.close()
        directoryChanged = null
        changed = null
        disconnect()
        media.release()
        unregisterReceiver(noisy)
        super.onDestroy()
    }
}
