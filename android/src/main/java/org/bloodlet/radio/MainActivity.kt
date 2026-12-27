package org.bloodlet.radio

import android.app.Activity
import android.content.*
import android.media.AudioManager
import android.os.*
import android.view.WindowInsets
import android.widget.FrameLayout
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import kotlin.concurrent.thread
import kotlin.math.roundToInt

@Suppress("unused") // Private callbacks invoked by the Blood activity binding.
internal class MainActivity : Activity(), ServiceConnection {
    private lateinit var radio: RadioService
    private lateinit var root: FrameLayout
    private var page: Player? = null
    private var screen = 0L
    private var panel: BloodPlayer? = null
    private var settings = false
    private var editing = false
    private var foreground = false
    private val servers get() = radio.servers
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
        radio.directoryChanged = {
            if (!editing) {
                if (settings && servers.accounts.isNotEmpty()) manage()
                else home()
            }
        }
        home()
    }

    private fun home() {
        editing = false
        val mode = when {
            radio.listener != 0L -> 1
            servers.accounts.isEmpty() -> 0
            servers.accounts.any { it.loading } -> 2
            else -> 3
        }
        settings = mode == 3
        step(0, value = mode, origin = if (mode == 0) servers.hint else "")
        if (mode == 1) {
            if (page?.directory !== radio.channels) mount(true)
            if (foreground) radio.resumeRestored()
        }
    }

    private fun manage() {
        editing = false
        settings = true
        step(6, value = if (radio.listener == 0L) 0 else 1)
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
    override fun onResume() {
        super.onResume()
        foreground = true
        step(10)
        if (page != null) radio.resumeRestored()
    }
    override fun onPause() { foreground = false; step(11); super.onPause() }
    private var started = false
    override fun onStart() {
        super.onStart()
        started = true
        page?.run()
    }
    override fun onStop() {
        started = false
        page?.let { main.removeCallbacks(it) }
        super.onStop()
    }
    override fun onDestroy() {
        diagnostics?.dismiss()
        step(13)
        screen = 0L
        if (::radio.isInitialized) { radio.changed = null; radio.directoryChanged = null }
        unbindService(this)
        super.onDestroy()
    }

    private fun command(code: Int, value: Int, field: ByteArray, password: ByteArray) {
        when (code) {
            1 -> {
                val target = runCatching { Endpoint.parse(field.decodeToString()) }.getOrNull() ?: return step(8)
                if (servers.find(target.origin) != null) return step(8, value = 1)
                editing = true
                step(1, origin = target.origin)
            }
            2 -> step(2, value = value, user = field, password = password)
            4 -> if (editing && servers.accounts.isNotEmpty()) manage() else home()
            5 -> servers.accounts.getOrNull(value)?.let {
                if (!servers.remove(it)) toast("Couldn’t remove the saved login. Clear app storage before reopening.")
            }
            20, 21 -> {
                editing = true
                settings = false
                val origin = if (code == 20) "" else servers.accounts.getOrNull(value)?.origin ?: return
                step(code, value = 1, origin = origin)
            }
            22 -> servers.accounts.getOrNull(value)?.let { servers.refresh(it); manage() }
        }
    }

    private fun step(event: Int, serial: Int = 0, value: Int = 0, origin: String = "",
                     user: ByteArray? = null, password: ByteArray? = null,
                     connection: Connection? = null, temporary: Boolean = false) {
        if (screen == 0L) return
        Core.activity(this, screen, event, serial, value, temporary, origin.toByteArray(), connection, user, password)
    }

    private fun accept(connection: Connection) {
        if (!servers.connect(connection)) toast("Couldn’t update saved logins. Check device storage.")
        editing = false
        settings = false
    }
    private fun resumeRadio() = radio.resumeOnOpen()
    private fun mount(player: Boolean) {
        page?.let { main.removeCallbacks(it) }
        page = null
        panel = null
        root.removeAllViews()
        if (player) page = Player().also {
            root.addView(it.drawer)
            it.update()
            if (started) it.run()
        }
        else panel = BloodPlayer(this, command = ::command).also {
            root.addView(diagnostics?.withEntry(it.view) ?: it.view)
        }
    }
    private fun present(model: ByteArray) {
        if (!settings) { panel?.present(model, invalidate = true); return }
        val rows = JSONArray()
        for (account in servers.accounts) {
            val guest = account.endpoint?.guest ?: account.guest
            rows.put(JSONObject().put("origin", account.origin).put("status", account.status)
                .put("guest", guest).put("login", !guest || account.optional || account.error == "Sign in required"))
        }
        val fields = JSONObject("{${model.decodeToString()}}").put("servers", rows).toString()
        panel?.present(fields.substring(1, fields.length - 1).toByteArray(), invalidate = true)
    }
    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()
    private fun invalid() = step(8)
    private fun discover(seq: Int, origin: String, header: ByteArray?, remember: Boolean) {
        val endpoint = runCatching { Endpoint.parse(origin) }.getOrNull() ?: return invalid()
        val signed = if (header == null) endpoint else Endpoint(endpoint.origin, header)
        thread(name = "Directory") {
            val next = Connection(signed, null)
            val status = next.discover(remember = remember)
            main.post { step(7, seq, status, connection = next, temporary = remember && next.saved == null) }
        }
    }

    private inner class Player : Runnable {
        val directory = radio.channels
        private val stations = StationList(this@MainActivity, radio, ::sidebar)
        private val body = BloodPlayer(this@MainActivity) { code, _, _, _ -> control(code) }
        private val width = minOf(resources.configuration.screenWidthDp - 52, 370)
        val drawer = StationDrawer(body.view, stations, (width * resources.displayMetrics.density).roundToInt(),
            stations::setActive)
        private var shown = 0

        private fun control(code: Int) {
            if (page !== this || shown != radio.shown) return
            when (code) {
                0 -> {
                    body.view.performHapticFeedback(android.view.HapticFeedbackConstants.VIRTUAL_KEY)
                    radio.action(RadioService.DROP)
                }
                6 -> manage()
                7 -> drawer.open()
            }
        }

        private fun sidebar(handle: Int) {
            if (page !== this || directory !== radio.channels) return
            if (handle > 0 && directory.getOrNull(handle - 1)?.endpoint == null) {
                toast("Server unavailable. Refresh it in Account.")
                return
            }
            drawer.close()
            if (handle in 1..radio.count) radio.action(RadioService.SELECT, handle)
        }

        fun update() {
            if (directory !== radio.channels) return
            stations.update()
            val changed = shown != radio.shown
            shown = radio.shown
            body.present(radio.model, radio.covers, changed)
        }

        // The live schedule advances even while listening is paused.
        override fun run() {
            if (radio.offset != 0L) body.tick(ticks() + radio.offset)
            main.postDelayed(this, 250)
        }
    }
}
