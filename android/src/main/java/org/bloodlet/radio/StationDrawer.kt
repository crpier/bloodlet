package org.bloodlet.radio

import android.animation.ValueAnimator
import android.os.Build
import android.view.*
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import kotlin.math.abs

// Drag from anywhere on the player, including the cover. The system keeps
// its edge gestures, and vertical movement stays with the two scroll views.
@android.annotation.SuppressLint("ViewConstructor") // Created with the player's views, never inflated.
internal class StationDrawer(
    private val player: View,
    private val panel: View,
    private val panelWidth: Int,
    private val visible: (Boolean) -> Unit
) : FrameLayout(player.context) {
    private val scrim = View(context)
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private var startX = 0f
    private var startY = 0f
    private var startTime = 0L
    private var startOffset = 0f
    private var offset = 0f
    private var horizontal = false
    private var expanded = false
    private var animation: ValueAnimator? = null
    private var unregister: (() -> Unit)? = null

    init {
        addView(player, -1, -1)
        scrim.setBackgroundColor(0x99000000.toInt())
        scrim.importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        scrim.setOnClickListener { close() }
        addView(scrim, -1, -1)
        panel.isClickable = true
        panel.accessibilityPaneTitle = context.getString(R.string.stations)
        addView(panel, panelWidth, -1)
        position(0f)
    }

    private fun position(pixels: Float) {
        offset = pixels.coerceIn(0f, panelWidth.toFloat())
        panel.translationX = offset - panelWidth
        scrim.alpha = offset / panelWidth
        val showing = offset > 0
        val state = if (showing) VISIBLE else INVISIBLE
        if (panel.visibility == state && scrim.visibility == state) return
        panel.visibility = state
        scrim.visibility = state
        player.importantForAccessibility = if (showing) IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            else IMPORTANT_FOR_ACCESSIBILITY_AUTO
        if (showing && Build.VERSION.SDK_INT >= 33) {
            findOnBackInvokedDispatcher()?.let { dispatcher ->
                val callback = OnBackInvokedCallback { close() }
                dispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_OVERLAY, callback)
                unregister = { dispatcher.unregisterOnBackInvokedCallback(callback) }
            }
        } else clearBack()
        visible(showing)
    }

    private fun clearBack() {
        unregister?.invoke()
        unregister = null
    }

    fun open() = settle(true)
    fun close(): Boolean {
        if (offset == 0f && !expanded) return false
        settle(false)
        return true
    }

    private fun settle(open: Boolean) {
        expanded = open
        animation?.cancel()
        // Block taps on the underlying controls before the first animation frame.
        if (open && offset == 0f) position(1f)
        val target = if (open) panelWidth.toFloat() else 0f
        animation = ValueAnimator.ofFloat(offset, target).apply {
            duration = (90 + 150 * abs(target - offset) / panelWidth).toLong()
            interpolator = DecelerateInterpolator(1.6f)
            addUpdateListener { position(it.animatedValue as Float) }
            start()
        }
    }

    override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                startX = event.x
                startY = event.y
                startTime = event.eventTime
                startOffset = offset
                horizontal = true
            }
            MotionEvent.ACTION_POINTER_DOWN -> horizontal = false
            MotionEvent.ACTION_MOVE -> if (horizontal) {
                val dx = event.x - startX
                val dy = abs(event.y - startY)
                if (abs(dx) > slop && abs(dx) > dy * 1.4f && (if (expanded) dx < 0 else dx > 0)) {
                    animation?.cancel()
                    position(startOffset + dx)
                    return true
                }
                if (dy > slop) horizontal = false
            }
        }
        return false
    }

    @android.annotation.SuppressLint("ClickableViewAccessibility") // Only handles drags; buttons handle taps.
    override fun onTouchEvent(event: MotionEvent): Boolean {
        val dx = event.x - startX
        when (event.actionMasked) {
            MotionEvent.ACTION_MOVE -> position(startOffset + dx)
            MotionEvent.ACTION_UP -> {
                val elapsed = (event.eventTime - startTime).coerceAtLeast(1)
                val fling = abs(dx) > 3 * slop && abs(dx) / elapsed > .45f * resources.displayMetrics.density
                settle(if (fling) dx > 0 else offset > panelWidth * (if (expanded) .65f else .35f))
            }
            MotionEvent.ACTION_CANCEL -> settle(expanded)
        }
        return true
    }

    override fun onDetachedFromWindow() {
        animation?.cancel()
        clearBack()
        visible(false)
        super.onDetachedFromWindow()
    }
}
