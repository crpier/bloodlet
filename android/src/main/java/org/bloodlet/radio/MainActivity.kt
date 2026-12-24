package org.bloodlet.radio

import android.app.Activity
import android.app.Dialog
import android.content.*
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.graphics.drawable.*
import android.media.AudioManager
import android.os.*
import android.text.InputType
import android.text.TextUtils
import android.text.method.PasswordTransformationMethod
import android.view.*
import android.view.inputmethod.EditorInfo
import android.widget.*
import java.text.SimpleDateFormat
import java.util.*
import kotlin.concurrent.thread
import kotlin.math.roundToInt

internal class MainActivity : Activity(), ServiceConnection {
    private lateinit var radio: RadioService
    private lateinit var root: FrameLayout
    private var page: Player? = null
    private var attempt = 0
    private var sheet: Dialog? = null
    private val prefs by lazy { getSharedPreferences("listener", MODE_PRIVATE) }
    private var foreground = false
    private var playOnOpen = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        playOnOpen = savedInstanceState == null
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
        if (radio.server != null) {
            resumeIfReady()
            return player()
        }
        playOnOpen = false
        val origin = prefs.getString("origin", null)
        if (origin == null || !hasSavedConnection()) return form()
        val endpoint = runCatching { Endpoint.parse(origin) }.getOrNull() ?: return form()
        // A fast restore goes straight to the player. Keep credentials off
        // screen while the anonymous directory and saved login are checked.
        val progress = label(getString(R.string.connecting), 16, muted).apply {
            gravity = Gravity.CENTER
            visibility = View.INVISIBLE
        }
        root.addView(progress)
        progress.postDelayed({ progress.visibility = View.VISIBLE }, 500)
        connect(endpoint, false) { form(error = it) }
    }
    override fun onServiceDisconnected(name: ComponentName) { finish() }
    @android.annotation.SuppressLint("GestureBackNavigation") // API 33+ uses OnBackInvokedDispatcher.
    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onBackPressed() {
        // Android 9–12. Newer devices use the drawer's back dispatcher.
        if (page?.drawer?.close() != true) super.onBackPressed()
    }
    private fun hasSavedConnection() = prefs.contains("login") || prefs.getBoolean("guest", false)

    // Both binding and directory discovery can finish before or after resume.
    // Consume each open once, and never start audio behind another app.
    private fun resumeIfReady() {
        if (!foreground || !playOnOpen || !::radio.isInitialized || radio.server == null) return
        playOnOpen = false
        radio.resumeOnOpen()
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        // A quick return from Home can skip onStop entirely. Screen locks
        // and configuration changes do not signal a user departure.
        if (page != null) playOnOpen = true
    }
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER)
            && page != null) playOnOpen = true
    }
    override fun onResume() {
        super.onResume()
        foreground = true
        resumeIfReady()
    }
    override fun onPause() {
        foreground = false
        super.onPause()
    }
    private val refresh = object : Runnable {
        override fun run() {
            page?.tick()
            main.postDelayed(this, 250)
        }
    }
    override fun onStart() { super.onStart(); refresh.run() }
    override fun onStop() { main.removeCallbacks(refresh); super.onStop() }
    override fun onDestroy() {
        attempt++
        sheet?.dismiss()
        if (::radio.isInitialized) radio.changed = null
        unbindService(this)
        super.onDestroy()
    }

    private val Int.dp get() = (this * resources.displayMetrics.density).roundToInt()
    private fun box(color: Int, radius: Int = 16) = GradientDrawable().apply {
        setColor(color); cornerRadius = radius.dp.toFloat()
    }
    private fun column() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    private fun row() = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
    private fun LinearLayout.put(child: View, height: Int = -2, top: Int = 0, width: Int = -1,
                                 weight: Float = 0f, left: Int = 0) {
        addView(child, LinearLayout.LayoutParams(width, height, weight).apply {
            topMargin = top.dp; leftMargin = left.dp
        })
    }
    private fun label(value: String, size: Int, color: Int = ink, bold: Boolean = false) =
        TextView(this).apply {
            text = value
            textSize = size.toFloat()
            setTextColor(color)
            if (bold) typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            includeFontPadding = false
            gravity = Gravity.CENTER_VERTICAL
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
    private fun button(value: String, primary: Boolean = false, click: () -> Unit) =
        Button(this).apply {
            text = value
            isAllCaps = false
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            textSize = 15f
            minWidth = 0
            minimumWidth = 0
            setPadding(16.dp,0,16.dp,0)
            setTextColor(if (primary) charcoal else ink)
            background = RippleDrawable(ColorStateList.valueOf(0x33ffffff),
                box(if (primary) coral else surface, 32), null)
            stateListAnimator = null
            setOnClickListener { click() }
        }
    private fun logo() = row().apply {
        put(ImageView(context).apply { setImageResource(R.drawable.icon) }, 29.dp, width = 29.dp)
        put(label("bloodlet", 25, ink, true).apply { letterSpacing = -.045f }, width = -2, left = 5)
    }
    private fun scroll(content: LinearLayout, inset: Int): ScrollView {
        content.setPadding(inset.dp, 12.dp, inset.dp, 30.dp)
        return ScrollView(this).apply {
            isFillViewport = true
            isVerticalScrollBarEnabled = false
            addView(content, -1, -2)
        }
    }
    private fun field(hintText: String, type: Int) = EditText(this).apply {
        isSingleLine = true
        inputType = type
        textSize = 16f
        hint = hintText
        setTextColor(ink)
        setHintTextColor(0xff93929f.toInt())
        setPadding(16.dp,0,16.dp,0)
        background = box(0xff202026.toInt()).apply { setStroke(1.dp,0xff383841.toInt()) }
        setOnFocusChangeListener { _, focused ->
            (background as GradientDrawable).setStroke(1.dp, if (focused) coral else 0xff383841.toInt())
        }
    }

    private fun connect(endpoint: Endpoint, remember: Boolean, failed: (Int) -> Unit) {
        val seq = ++attempt
        val restoring = endpoint.guest && endpoint.origin == prefs.getString("origin", null) &&
            hasSavedConnection()
        val saved = if (restoring) prefs.getString("login", null) else null
        thread(name = "Directory") {
            val result = runCatching { endpoint.connect(saved, remember) }
            main.post {
                if (seq != attempt) return@post
                val connection = result.getOrNull()
                val list = connection?.directory
                when {
                    result.exceptionOrNull() is LoginExpired -> {
                        prefs.edit().remove("login").apply()
                        form(endpoint, R.string.expired)
                    }
                    result.exceptionOrNull() is Challenge && endpoint.guest -> form(endpoint)
                    result.exceptionOrNull() is Challenge -> failed(R.string.bad_login)
                    list == null -> failed(R.string.server_error)
                    list.stations.isEmpty() && list.login -> form(endpoint)
                    list.stations.isEmpty() -> failed(R.string.no_stations)
                    else -> {
                        radio.connect(connection)
                        playOnOpen = restoring
                        resumeIfReady()
                        player()
                        if (remember && connection.saved == null)
                            Toast.makeText(this, R.string.save_failed, Toast.LENGTH_LONG).show()
                    }
                }
            }
        }
    }

    private fun form(challenge: Endpoint? = null, error: Int = 0) {
        page = null
        val content = column().apply { gravity = Gravity.CENTER_HORIZONTAL }
        val form = column()
        val width = minOf(resources.configuration.screenWidthDp - 48, 420)
        content.put(form, width = width.dp)
        root.removeAllViews()
        root.addView(scroll(content, 20))
        form.put(logo(), 50.dp)
        val spacer = View(this)
        form.put(spacer, if (challenge == null) 76.dp else 36.dp)
        form.put(label(if (challenge == null) "Connect to radio" else "Sign in", 31, ink, true))
        form.put(label(challenge?.origin ?: "Enter your Bloodlet server address.", 16, muted), top = 10)
        val user = field("Username", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS)
        val pass = field("Password", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val toggle = label(getString(R.string.show_password), 14, coral, true)
        val remember = CheckBox(this).apply {
            setText(R.string.remember)
            setTextColor(ink)
            isChecked = true
        }
        val address = field("https://radio.example.org", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        if (challenge == null) {
            address.setText(prefs.getString("origin", ""))
            form.put(label("Server", 14, muted, true), top = 38)
            form.put(address, 56.dp, 9)
        } else {
            form.put(label("Username", 14, muted, true), top = 32)
            form.put(user, 56.dp, 8)
            form.put(label("Password", 14, muted, true), top = 20)
            pass.isSaveEnabled = false
            pass.transformationMethod = PasswordTransformationMethod.getInstance()
            pass.setPadding(16.dp,0,80.dp,0)
            val password = FrameLayout(this)
            password.addView(pass, -1, -1)
            toggle.apply {
                gravity = Gravity.CENTER
                setOnClickListener {
                    val reveal = pass.transformationMethod != null
                    pass.transformationMethod = if (reveal) null else PasswordTransformationMethod.getInstance()
                    pass.setSelection(pass.length())
                    setText(if (reveal) R.string.hide_password else R.string.show_password)
                }
            }
            password.addView(toggle, FrameLayout.LayoutParams(76.dp,-1,Gravity.END))
            form.put(password, 56.dp, 8)
            form.put(remember, 48.dp, 8)
        }
        val message = label("", 15, coral).apply {
            maxLines = 4
            if (error != 0) setText(error)
        }
        lateinit var submit: Button
        val caption = if (challenge == null) "Connect" else "Sign in"
        submit = button(caption, true) {
            val endpoint = try {
                challenge?.signed(user.text.toString(), pass.text.toString()) ?: Endpoint.parse(address.text.toString())
            } catch (_: IllegalArgumentException) {
                message.text = if (challenge == null) "Enter an HTTPS server address." else "Enter a username and password."
                return@button
            }
            getSystemService(android.view.inputmethod.InputMethodManager::class.java)
                .hideSoftInputFromWindow(root.windowToken, 0)
            pass.text.clear()
            pass.transformationMethod = PasswordTransformationMethod.getInstance()
            toggle.setText(R.string.show_password)
            submit.isEnabled = false
            submit.setText(R.string.connecting)
            message.text = ""
            remember.isEnabled = false
            connect(endpoint, !endpoint.guest && remember.isChecked) { reason ->
                submit.isEnabled = true
                submit.text = caption
                remember.isEnabled = true
                message.setText(reason)
            }
        }
        (if (challenge == null) address else pass).apply {
            imeOptions = EditorInfo.IME_ACTION_DONE
            setOnEditorActionListener { _, _, event ->
                if (submit.isEnabled && (event == null || event.action == KeyEvent.ACTION_DOWN))
                    submit.performClick()
                true
            }
        }
        form.put(submit, 54.dp, 24)
        if (challenge != null) form.put(button("Back") {
            attempt++
            if (radio.server != null) player() else form()
        }, 50.dp, 12)
        form.put(message, top = 16)
    }

    private fun player() {
        page = Player().also { it.update() }
    }

    private fun account() {
        val dialog = Dialog(this)
        sheet = dialog
        val list = column().apply { setPadding(18.dp,22.dp,18.dp,28.dp) }
        list.put(label("Account", 22, ink, true))
        list.put(label(radio.server?.origin.orEmpty(), 15, muted), top = 12)
        if (radio.directory.login) list.put(button("Sign in", true) {
            dialog.dismiss(); form(radio.server)
        }, 52.dp, 22)
        list.put(button(if (radio.server?.guest == true) "Disconnect" else "Sign out") {
            dialog.dismiss()
            radio.disconnect()
            prefs.edit().remove("login").remove("guest").remove("last").apply()
            form()
        }, 52.dp, 14)
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
        dialog.setContentView(ScrollView(this).apply { addView(list) })
        dialog.show()
        dialog.window?.apply {
            setBackgroundDrawable(box(0xff19191f.toInt(), 24))
            setGravity(Gravity.BOTTOM)
            setLayout(minOf(resources.configuration.screenWidthDp, 480).dp, -2)
        }
    }

    private inner class Player {
        val content = column().apply { gravity = Gravity.CENTER_HORIZONTAL }
        val stations = StationList(this@MainActivity, radio)
        val drawer = makeDrawer()
        val station = button("") { drawer.open() }.apply {
            setCompoundDrawablesWithIntrinsicBounds(R.drawable.stations, 0, 0, 0)
            setPadding(18.dp, 0, 40.dp, 0)
            textSize = 17f
        }
        val cover = Sleeve(this@MainActivity)
        val title = label("", 25, ink, true).apply { maxLines = 2 }
        val artist = label("", 16, muted)
        val drop = Drop(this@MainActivity).apply { setOnClickListener { radio.action(RadioService.DROP) } }
        val wave = Wave(this@MainActivity)
        val elapsed = label("", 12, muted)
        val duration = label("", 12, muted)
        val error = label("", 15, coral).apply { maxLines = 3 }
        val schedule = column()
        val sleeves = mutableListOf<Pair<Sleeve,Track>>()
        var current: Schedule? = null
        val time = SimpleDateFormat("HH:mm", Locale.getDefault())
        private fun makeDrawer(): StationDrawer {
            val sidebar = column().apply { setBackgroundColor(0xff19191f.toInt()) }
            val heading = row().apply { setPadding(24.dp, 0, 12.dp, 0) }
            heading.put(label(getString(R.string.stations), 26, ink, true).apply {
                isAccessibilityHeading = true
            }, width = 0, weight = 1f)
            val close = ImageButton(this@MainActivity).apply {
                contentDescription = getString(R.string.close_stations)
                background = RippleDrawable(ColorStateList.valueOf(0x33ffffff), box(surface, 24), null)
                setImageResource(R.drawable.close)
            }
            heading.put(close, 46.dp, width = 46.dp)
            sidebar.put(heading, 78.dp)
            sidebar.put(stations, height = 0, weight = 1f)
            val width = minOf(resources.configuration.screenWidthDp - 52, 370).dp
            val drawer = StationDrawer(scroll(content, 20), sidebar, width, stations::setActive)
            close.setOnClickListener { drawer.close() }
            stations.setOnItemClickListener { _, _, index, _ ->
                drawer.close()
                radio.action(RadioService.SELECT, index + 1)
            }
            return drawer
        }
        init {
            val config = resources.configuration
            val side = minOf(config.screenWidthDp - 64, (config.screenHeightDp * .36f).toInt(), 380)
            val panel = column().apply { gravity = Gravity.CENTER_HORIZONTAL }
            content.put(panel, width = minOf(config.screenWidthDp - 44, 500).dp)
            root.removeAllViews()
            root.addView(drawer)
            val header = row()
            header.put(logo(), width = 0, weight = 1f)
            header.put(button("•••") { account() }.apply { contentDescription = "Account" },
                44.dp, width = 60.dp)
            panel.put(header, 50.dp)
            panel.put(station, 48.dp, 14)
            panel.put(cover, side.dp, 22, side.dp)
            val now = row()
            val info = column()
            info.put(title)
            info.put(artist, top = 5)
            now.put(info, width = 0, weight = 1f)
            now.put(drop, 84.dp, width = 84.dp, left = 4)
            now.clipChildren = false
            panel.put(now, top = 12)
            panel.put(error, top = 6)
            panel.put(wave, 46.dp, 5)
            val times = row()
            times.put(elapsed, width = 0, weight = 1f)
            times.put(duration, width = -2)
            panel.put(times, top = 3)
            panel.put(schedule, top = 4)
        }
        fun update() {
            station.text = radio.shown?.name.orEmpty()
            station.contentDescription = getString(R.string.station_picker, station.text)
            stations.update()
            drop.tune(radio.playing != null && radio.playing == radio.shown)
            error.text = radio.notice
            error.visibility = if (radio.notice.isBlank()) View.GONE else View.VISIBLE
            val data = radio.schedule
            if (current !== data) {
                current = data
                title.text = data?.track?.title ?: ""
                artist.text = data?.track?.artist ?: ""
                wave.row = data
                schedule.removeAllViews()
                sleeves.clear()
                if (data != null) {
                    section("Up next", data.next)
                    section("Recently played", data.recent)
                }
                tick()
            }
            cover.show(data?.track, radio.covers[data?.track?.art])
            for ((view, track) in sleeves) view.show(track, radio.covers[track.art])
        }
        fun section(name: String, items: List<Track>) {
            if (items.isEmpty()) return
            schedule.put(label(name, 19, ink, true), top = 24)
            for (track in items) {
                val line = row()
                val art = Sleeve(this@MainActivity)
                sleeves.add(art to track)
                line.put(art, 46.dp, width = 46.dp)
                val info = column()
                info.put(label(track.title, 15, ink, true))
                info.put(label(track.artist, 13, muted), top = 3)
                line.put(info, width = 0, weight = 1f, left = 13)
                line.put(label(time.format(Date(track.start / 48)), 13, muted), width = -2, left = 8)
                schedule.put(line, top = 14)
            }
        }
        fun tick() {
            wave.invalidate()
            val data = current
            if (data == null) { elapsed.text = ""; duration.text = ""; return }
            fun stamp(t: Long): String {
                val seconds = maxOf(0L, t / 48000)
                return "${seconds/60}:${(seconds%60).toString().padStart(2,'0')}"
            }
            elapsed.text = stamp(minOf(data.now(),data.track.end) - data.track.start)
            duration.text = stamp(data.track.end - data.track.start)
        }
    }
}
