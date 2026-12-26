package org.bloodlet.radio

import android.app.Activity
import android.content.*
import android.media.AudioManager
import android.os.*
import android.view.WindowInsets
import android.widget.FrameLayout
import android.widget.Toast
import kotlin.concurrent.thread
import kotlin.math.roundToInt

@Suppress("unused") // Private callbacks invoked by the Blood activity binding.
internal class MainActivity : Activity(), ServiceConnection {
    private lateinit var radio: RadioService
    private lateinit var root: FrameLayout
    private var page: Player? = null
    private var screen = 0L
    private var panel: BloodPlayer? = null
    private var target: Endpoint? = null
    private val diagnostics = if (BuildConfig.DEBUG) DiagnosticsDialog(this) else null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        screen = Core.screen(savedInstanceState == null)
        volumeControlStream = AudioManager.STREAM_MUSIC
        root = FrameLayout(this)
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            root.setOnApplyWindowInsetsListener { view, insets ->
                val pad = insets.getInsets(WindowInsets.Type.systemBars() or
                    WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                view.setPadding(pad.left, pad.top, pad.right, pad.bottom)
                insets
            }
        }
        setContentView(root)
        bindService(Intent(this, RadioService::class.java), this, BIND_AUTO_CREATE)
    }

    override fun onServiceConnected(name: ComponentName, binder: IBinder) {
        radio = (binder as RadioService.Local).radio
        radio.changed = { page?.update() }
        target = radio.server
        step(0, value = if (target != null) 1 else 0,
            origin = target?.origin.orEmpty())
    }
    override fun onServiceDisconnected(name: ComponentName) { finish() }
    @android.annotation.SuppressLint("GestureBackNavigation") // API 33+ uses OnBackInvokedDispatcher.
    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onBackPressed() {
        // Android 9–12. Newer devices use the drawer's back dispatcher.
        if (page?.drawer?.close() != true) super.onBackPressed()
    }

    override fun onUserLeaveHint() { super.onUserLeaveHint(); step(12) }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER)) step(12)
    }
    override fun onResume() { super.onResume(); step(10) }
    override fun onPause() { step(11); super.onPause() }
    private val refresh = object : Runnable {
        override fun run() {
            page?.tick()
            main.postDelayed(this, 250)
        }
    }
    override fun onStart() { super.onStart(); refresh.run() }
    override fun onStop() { main.removeCallbacks(refresh); super.onStop() }
    override fun onDestroy() {
        diagnostics?.dismiss()
        step(13)
        screen = 0L
        if (::radio.isInitialized) radio.changed = null
        unbindService(this)
        super.onDestroy()
    }

    private fun command(code: Int, value: Int, field: ByteArray, password: ByteArray) {
        when (code) {
            1 -> {
                target = runCatching { Endpoint.parse(field.decodeToString()) }.getOrNull() ?: return step(8)
                step(1, origin = target!!.origin)
            }
            2 -> step(2, value = value, user = field, password = password)
            else -> step(code)
        }
    }

    private fun step(event: Int, serial: Int = 0, value: Int = 0, origin: String = "",
                     user: ByteArray? = null, password: ByteArray? = null,
                     connection: Connection? = null, temporary: Boolean = false) {
        if (screen == 0L) return
        val bound = ::radio.isInitialized
        Core.activity(this, screen, event, serial, value,
            (connection?.endpoint ?: target)?.guest == true,
            connection?.optional ?: (bound && radio.optional), temporary, origin.toByteArray(), connection, user, password)
    }

    private fun disconnect() { radio.disconnect(); target = null }
    private fun accept(connection: Connection) { radio.connect(connection); target = connection.endpoint }
    private fun resumeRadio() = radio.resumeOnOpen()
    private fun mount(player: Boolean) {
        page = null
        panel = null
        root.removeAllViews()
        if (player) page = Player().also { root.addView(it.drawer); it.update() }
        else panel = BloodPlayer(this, command = ::command).also {
            root.addView(diagnostics?.withEntry(it.view) ?: it.view)
        }
    }
    private fun present(model: ByteArray) { panel?.present(model, invalidate = true) }
    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()
    private fun invalid() = step(8)
    private fun discover(seq: Int, wait: Int, origin: String, header: ByteArray?, saved: String?,
                         previous: ByteArray, last: ByteArray, remember: Boolean) {
        if (wait > 0) root.postDelayed({ step(9, seq) }, wait.toLong())
        val endpoint = runCatching { Endpoint.parse(origin) }.getOrNull() ?: return invalid()
        if (header == null) target = endpoint
        val signed = if (header == null) endpoint else Endpoint(endpoint.origin, header)
        thread(name = "Directory") {
            val next = Connection(signed, saved)
            val result = runCatching { Core.directory(next, signed.origin.toByteArray(), signed.authorization,
                previous, last, saved != null, remember) }.getOrDefault(4)
            val status = if (result == 0 && next.ticket == 0L) 4 else result
            main.post {
                try { step(7, seq, status, connection = next, temporary = remember && next.saved == null) }
                finally { Core.discard(next.ticket) }
            }
        }
    }

    private inner class Player {
        private val stations = StationList(this@MainActivity, radio, ::sidebar)
        private val body = BloodPlayer(this@MainActivity) { code, _, _, _ -> control(code) }
        private val width = minOf(resources.configuration.screenWidthDp - 52, 370)
        val drawer = StationDrawer(body.view, stations, (width * resources.displayMetrics.density).roundToInt(),
            stations::setActive)
        private var shown = 0

        private fun control(code: Int) {
            if (page !== this || shown != radio.shown) return
            when (code) {
                0 -> radio.action(RadioService.DROP)
                6 -> step(6)
                7 -> drawer.open()
            }
        }

        private fun sidebar(handle: Int) {
            if (page !== this) return
            drawer.close()
            if (handle in 1..radio.count) radio.action(RadioService.SELECT, handle)
        }

        fun update() {
            stations.update()
            val changed = shown != radio.shown
            shown = radio.shown
            body.present(radio.model, radio.covers, changed)
        }

        fun tick() { if (radio.offset != 0L) body.tick(ticks() + radio.offset) }
    }
}
