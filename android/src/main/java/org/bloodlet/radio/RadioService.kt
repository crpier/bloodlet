package org.bloodlet.radio

import android.app.*
import android.content.*
import android.graphics.Bitmap
import android.media.*
import android.media.session.MediaSession
import android.net.ConnectivityManager
import android.net.Network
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
        private const val INITIAL = 7
        private const val REOPEN = 8
        private const val FOCUS = 9
        private const val PREVIOUS = 16
        private const val NEXT = 17
        private const val NETWORK = 18
    }

    var changed: (() -> Unit)? = null
    var server: Endpoint? = null
        private set
    var count = 0
        private set
    var optional = false
        private set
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
    override fun run() = Core.renew(this, listener)
    override fun onAudioFocusChange(change: Int) = action(FOCUS, change)
    private fun attach(wake: PowerManager.WakeLock, request: AudioFocusRequest, session: MediaSession) {
        lock = wake
        focus = request
        media = session
    }
    // Android can replace the default route without first sending onLost.
    // Observe the app's default (including VPNs), not every nearby network.
    private var route: Network? = null
    private val routes = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            if (network == route) return
            route = network
            action(NETWORK, 1)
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
        val connectivity = getSystemService(ConnectivityManager::class.java)
        route = connectivity.activeNetwork
        connectivity.registerDefaultNetworkCallback(routes, handler)
    }

    fun connect(connection: Connection) {
        disconnect()
        val endpoint = connection.endpoint
        server = endpoint
        count = connection.count
        optional = connection.optional
        listener = Core.create(connection.ticket, this, endpoint.origin, connection.saved,
            endpoint.guest, connection.forget).also { check(it != 0L) }
        action(INITIAL, connection.initial)
    }

    fun resumeOnOpen() = action(REOPEN)

    fun disconnect() {
        if (listener != 0L) Core.destroy(this, listener, focusHeld)
        listener = 0L
        model = byteArrayOf()
        offset = 0L
        subscriptions.values.forEach { it.close() }
        subscriptions.clear()
        loads.values.forEach { it.cancel() }
        loads.clear()
        covers.clear()
        server = null
        shown = 0
        playing = false
        count = 0
        optional = false
    }

    private fun closeStream() {
        connection?.close()
        connection = null
    }

    fun action(kind: Int, value: Int = 0) { step(kind, value) }

    private fun step(event: Int, value: Int, status: Int = 0, data: ByteArray? = null): Int {
        if (listener == 0L) return 0
        val result = Core.step(this, listener, event, value, status, focusHeld, ticks(), Math.random(), data)
        return if (result < 0) step(-result, 0) else result
    }

    private fun project(seq: Int, display: Int, active: Boolean, delta: Long, view: ByteArray) {
        serial = seq
        shown = display
        playing = active
        model = view
        offset = delta
    }
    private fun changed() { changed?.invoke() }
    private fun watch(id: Int, station: ByteArray?) {
        subscriptions.remove(id)?.close()
        if (station != null) subscriptions[id] = Feed(checkNotNull(server), station) { code, body ->
            step(12, id, code, body)
        }.also { it.start() }
    }
    private fun schedule(seq: Int, delay: Int, station: ByteArray) {
        val owner = listener
        val open = Runnable {
            if (listener == owner && serial == seq) connection = Playback(checkNotNull(server), station,
                ready = { if (listener == owner) step(10, seq) },
                failed = { if (listener == owner) step(11, seq, it) }).also { it.start() }
        }
        if (delay == 0) open.run() else main.postDelayed(open, delay.toLong())
    }
    private fun removeCover(key: ByteArray) { covers.remove(key.decodeToString()) }
    private fun cancelCover(key: ByteArray) { loads.remove(key.decodeToString())?.cancel() }
    private fun loadCover(key: ByteArray) {
        val path = key.decodeToString()
        lateinit var call: SocketIO
        call = checkNotNull(server).cover(path) { image ->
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
        media.isActive = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun media(start: Boolean, resumable: Boolean, state: Int, speed: Int,
                      name: String?, artist: String?, artwork: String): Int {
        handler.removeCallbacks(expire)
        val paused = name == null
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
            val cover = covers[artwork]?.let {
                if (maxOf(it.width, it.height) <= 320) it else ThumbnailUtils.extractThumbnail(it, 320, 320)
            } ?: previous?.getBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART)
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
        changed = null
        disconnect()
        media.release()
        unregisterReceiver(noisy)
        super.onDestroy()
    }
}
