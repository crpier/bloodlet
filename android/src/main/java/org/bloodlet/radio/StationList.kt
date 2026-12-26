package org.bloodlet.radio

import android.content.Context
import android.graphics.Bitmap
import android.util.Log
import android.widget.FrameLayout

// Warm the list while the player is visible, without opening listener streams.
// Retain at most two small images per station, scoped to this player's account.
@android.annotation.SuppressLint("ViewConstructor") // Requires a bound service.
@Suppress("unused") // Invoked through JNI.
internal class StationList(context: Context, private val radio: RadioService,
                           private val select: (Int) -> Unit) : FrameLayout(context) {
    private val directory = radio.channels
    private val count = directory.size
    private var generation = System.nanoTime()
    private var ready = 0
    private var rows = 0
    private val images = mutableMapOf<String, Bitmap>()
    private val pending = mutableMapOf<Int, SocketIO>()
    private var active = false
    private val refresh = Runnable { update() }
    private val release = Runnable {
        update(-3)
        generation = System.nanoTime()
        ready = 0
        rows = 0
        images.clear()
        // An open drawer also holds bitmap references and renderer textures.
        if (active) clearPanel()
    }
    private var firstVisiblePosition = 0
    private val panel = BloodPlayer(context, sidebar = true) { code, value, _, _ ->
        when (code) {
            8 -> select(0)
            9 -> { firstVisiblePosition = value; update() }
            10 -> if (active) select(value)
        }
    }

    init { addView(panel.view) }

    private fun clearPanel() {
        panel.present(""""page":"stations","playing":false,"total":${count}""".toByteArray(), invalidate = true)
    }

    fun setActive(showing: Boolean) {
        active = showing
        if (showing) {
            // Counts only, before any work triggered by the swipe.
            val bytes = images.values.sumOf { it.allocationByteCount }
            Log.d("BloodletArt", "open ready=$ready rows=$rows bytes=$bytes")
        } else clearPanel()
        update()
    }

    override fun onWindowVisibilityChanged(visibility: Int) {
        super.onWindowVisibilityChanged(visibility)
        removeCallbacks(release)
        if (visibility == VISIBLE) update() else {
            stopRequests()
            // Allow a quick app switch without keeping pictures indefinitely.
            postDelayed(release, 30000)
        }
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(release)
        stopRequests()
        update(-3)
        generation = System.nanoTime()
        ready = 0
        rows = 0
        images.clear()
        super.onDetachedFromWindow()
    }

    private fun stopRequests() {
        removeCallbacks(refresh)
        pending.values.forEach { it.cancel() }
        pending.clear()
        update(-2)
    }

    fun update(id: Int = -1, bitmap: Bitmap? = null, data: ByteArray? = null) {
        removeCallbacks(refresh)
        if (directory !== radio.channels || (id >= -1 && (!isAttachedToWindow || windowVisibility != VISIBLE))) return
        Core.drawer(this, radio.listener, generation, ticks(), firstVisiblePosition, active, id,
            bitmap?.allocationByteCount ?: 0, bitmap, data)
    }

    private var visible = mutableMapOf<String, Bitmap>()
    private fun cancel(id: Int) { pending.remove(id)?.cancel() }
    private fun store(key: ByteArray, bitmap: Bitmap) { images[key.decodeToString()] = bitmap }
    private fun evict(key: ByteArray) { images.remove(key.decodeToString()) }
    private fun include(path: ByteArray) {
        val key = path.decodeToString()
        (radio.covers[key] ?: images[key])?.let { visible[key] = it }
    }
    private fun finish(loaded: Int, total: Int, wait: Long, view: ByteArray?) {
        ready = loaded
        rows = total
        if (view != null) {
            panel.present(view, visible)
            visible = mutableMapOf()
        }
        if (wait > 0) postDelayed(refresh, wait)
    }
    private fun start(id: Int, snapshot: Boolean, path: ByteArray) {
        val server = directory[id].endpoint
        if (server == null) {
            post { if (directory === radio.channels) update(id) }
            return
        }
        lateinit var call: SocketIO
        call = if (snapshot) server.now(path.decodeToString()) { data ->
            if (pending.remove(id, call)) update(id, data = data)
        } else server.cover(path.decodeToString().substringAfter(':'), thumbnail = true) { image ->
            if (pending.remove(id, call)) update(id, image)
        }
        pending[id] = call
    }
}
