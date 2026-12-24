package org.bloodlet.radio

import android.app.*
import android.content.*
import android.graphics.Bitmap
import android.graphics.drawable.Icon
import android.media.*
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.*
import okhttp3.Call

internal class RadioService : Service() {
    inner class Local : Binder() { val radio get() = this@RadioService }
    override fun onBind(intent: Intent) = Local()
    override fun onStartCommand(intent: Intent?, flags: Int, id: Int): Int {
        if (intent?.action == "pause") action(PAUSE)
        if (playing == null) stopSelf(id)
        return START_NOT_STICKY
    }

    companion object {
        const val DROP = 0
        const val PAUSE = 1
        const val RESUME = 2
        const val PREVIEW = 4
        const val SELECT = 5
        private const val INIT = 6
    }

    var changed: (() -> Unit)? = null
    var server: Endpoint? = null
        private set
    var directory = Directory(emptyList(), false)
        private set
    var shown: Station? = null
        private set
    var playing: Station? = null
        private set
    var notice = ""
        private set
    val schedule get() = schedules[shown?.id]
    val covers = mutableMapOf<String, Bitmap>()
    private val loads = mutableMapOf<String, Call>()
    private val schedules = mutableMapOf<String, Schedule>()
    private val subscriptions = mutableMapOf<String, Feed>()
    private val listener = Core.listener()
    private var connection: Playback? = null
    private var generation = 0
    private var attempts = 0
    private var started = false
    private var audible = false
    private var focusHeld = false
    private var resumeFocus = false
    private lateinit var media: MediaSession
    private lateinit var lock: PowerManager.WakeLock
    private val renew = object : Runnable {
        override fun run() {
            if (playing == null) return
            lock.acquire(120000)
            main.postDelayed(this, 60000)
        }
    }
    private val audio by lazy { getSystemService(AudioManager::class.java) }
    private val focus by lazy {
        AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(music)
            .setWillPauseWhenDucked(true).setOnAudioFocusChangeListener({ change ->
                when (change) {
                    AudioManager.AUDIOFOCUS_GAIN -> if (resumeFocus) action(RESUME)
                    AudioManager.AUDIOFOCUS_LOSS -> action(PAUSE)
                    else -> if (playing != null) action(PAUSE, transient = true)
                }
            }, main).build()
    }
    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) { action(PAUSE) }
    }
    override fun onCreate() {
        super.onCreate()
        lock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Bloodlet:radio")
        lock.setReferenceCounted(false)
        val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(noisy, filter, RECEIVER_NOT_EXPORTED)
        else registerReceiver(noisy, filter)
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel("radio", "Radio playback", NotificationManager.IMPORTANCE_LOW))
        media = MediaSession(this, "Bloodlet")
        media.setCallback(object : MediaSession.Callback() {
            override fun onPlay() = action(RESUME)
            override fun onPause() = action(PAUSE)
            override fun onStop() = action(PAUSE)
        }, main)
    }

    fun connect(connection: Connection) {
        disconnect()
        val endpoint = connection.endpoint
        val list = connection.directory
        server = endpoint
        directory = list
        Core.action(listener, INIT, list.stations.size)
        val prefs = getSharedPreferences("listener", MODE_PRIVATE)
        val last = if (prefs.getString("origin", null) == endpoint.origin) prefs.getString("last", null) else null
        prefs.edit().putString("origin", endpoint.origin).putString("last", last)
            .putBoolean("guest", endpoint.guest && connection.saved == null)
            .putString("login", connection.saved).apply()
        val index = list.stations.indexOfFirst { it.id == last }.coerceAtLeast(0)
        action(PREVIEW, index + 1)
    }

    fun resumeOnOpen() {
        // Preserve the active stream, focus interruptions and explicit denials.
        // Blood resumes the audible station even when another is previewed.
        if (playing == null && shown != null && !resumeFocus && notice.isEmpty()) action(RESUME)
    }

    fun disconnect() {
        stop()
        subscriptions.values.forEach { it.close() }
        subscriptions.clear()
        schedules.clear()
        loads.values.forEach { it.cancel() }
        loads.clear()
        covers.clear()
        server = null
        shown = null
        playing = null
        directory = Directory(emptyList(), false)
        notice = ""
        Core.action(listener, INIT, 0)
        media.isActive = false
        media.setMetadata(null)
    }

    private fun stop(keepFocus: Boolean = false) {
        generation++
        connection?.close()
        connection = null
        audible = false
        started = false
        attempts = 0
        resumeFocus = keepFocus
        if (focusHeld && !keepFocus) {
            audio.abandonAudioFocusRequest(focus)
            focusHeld = false
        }
        main.removeCallbacks(renew)
        if (lock.isHeld) lock.release()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    fun action(kind: Int, value: Int = 0, transient: Boolean = false) {
        val previous = playing
        val state = Core.action(listener, kind, value)
        shown = directory.stations.getOrNull((state ushr 32).toInt() - 1)
        playing = directory.stations.getOrNull(state.toInt() - 1)
        if (playing != previous || kind == PAUSE) {
            stop(transient)
            notice = ""
            if (playing != null) {
                try {
                    startForegroundService(Intent(this, RadioService::class.java))
                    media.isActive = true
                    updateMedia()
                } catch (_: IllegalStateException) {
                    return error("Open Bloodlet to resume playback.")
                }
                focusHeld = audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
                if (!focusHeld) return error("Audio is in use.")
                renew.run()
                open()
            } else updateMedia()
        }
        watch()
        changed?.invoke()
    }

    private fun error(message: String) {
        action(PAUSE)
        notice = message
        changed?.invoke()
    }

    private fun open() {
        val station = playing ?: return
        val seq = ++generation
        connection = Playback(checkNotNull(server), station, ready = {
            if (generation == seq) {
                audible = true
                started = true
                attempts = 0
                notice = ""
                getSharedPreferences("listener", MODE_PRIVATE).edit().putString("last", station.id).apply()
                updateMedia()
                changed?.invoke()
            }
        }, failed = { code ->
            if (generation == seq) {
                connection = null
                audible = false
                val delay = Core.retry(code, started, attempts++, Math.random())
                if (delay < 0) error(when (code) {
                    429 -> "Listener limit reached."
                    401, 403, 4003 -> "Disconnected. Check your account."
                    else -> "BRP stream unavailable."
                }) else {
                    if (started) notice = "Reconnecting…"
                    changed?.invoke()
                    updateMedia()
                    main.postDelayed({ if (generation == seq) open() }, delay.toLong())
                }
            }
        }).also { it.start() }
    }

    private fun watch() {
        val endpoint = server ?: return
        val ids = setOfNotNull(shown?.id, playing?.id)
        for (id in subscriptions.keys - ids) {
            subscriptions.remove(id)?.close()
            schedules.remove(id)
        }
        for (id in ids) if (id !in subscriptions) {
            subscriptions[id] = Feed(endpoint, id) { row ->
                if (row == null) {
                    schedules.remove(id)
                    if (id == playing?.id) error("Station access denied.")
                    else notice = "Station access denied."
                } else schedules[id] = row
                artwork()
                if (id == playing?.id) updateMedia()
                changed?.invoke()
            }.also { it.start() }
        }
        artwork()
    }

    private fun artwork() {
        val endpoint = server ?: return
        val paths = schedule?.let { (listOf(it.track) + it.next + it.recent).mapNotNull(Track::art).toSet() }
            ?: emptySet()
        covers.keys.retainAll(paths)
        for (path in loads.keys - paths) loads.remove(path)?.cancel()
        for (path in paths - covers.keys - loads.keys) {
            lateinit var call: Call
            call = endpoint.cover(path) { image ->
                if (loads.remove(path, call) && image != null) {
                    covers[path] = image
                    changed?.invoke()
                }
            }
            loads[path] = call
        }
    }

    private fun updateMedia() {
        val state = if (playing == null) PlaybackState.STATE_PAUSED
            else if (audible) PlaybackState.STATE_PLAYING else PlaybackState.STATE_BUFFERING
        media.setPlaybackState(PlaybackState.Builder()
            .setActions(PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
                PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP)
            .setState(state, PlaybackState.PLAYBACK_POSITION_UNKNOWN, if (audible) 1f else 0f).build())
        val station = playing ?: return
        val track = schedules[station.id]?.track
        val title = track?.title ?: station.name
        val subtitle = listOfNotNull(track?.artist?.takeIf { it.isNotBlank() }, station.name)
            .distinct().joinToString(" · ")
        media.setMetadata(MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, subtitle).build())
        val flags = PendingIntent.FLAG_IMMUTABLE
        val launch = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), flags)
        media.setSessionActivity(launch)
        val pause = PendingIntent.getService(this, 1, Intent(this, RadioService::class.java)
            .setAction("pause"), flags)
        val note = Notification.Builder(this, "radio").setSmallIcon(R.drawable.icon)
            .setContentTitle(title).setContentText(subtitle).setContentIntent(launch)
            .setOnlyAlertOnce(true).setOngoing(true)
            .addAction(Notification.Action.Builder(Icon.createWithResource(this,
                android.R.drawable.ic_media_pause), "Pause", pause).build())
            .setStyle(Notification.MediaStyle().setMediaSession(media.sessionToken)
                .setShowActionsInCompactView(0)).build()
        startForeground(1, note)
    }

    override fun onDestroy() {
        changed = null
        disconnect()
        media.release()
        unregisterReceiver(noisy)
        super.onDestroy()
    }
}
