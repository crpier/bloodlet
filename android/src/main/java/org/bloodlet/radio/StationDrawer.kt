package org.bloodlet.radio

import android.animation.ValueAnimator
import android.os.Build
import android.view.*
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher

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
    private val gesture = Core.gesture()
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
        position()
    }

    private fun position() {
        val offset = gesture.getFloat(0)
        panel.translationX = offset - panelWidth
        scrim.alpha = gesture.getFloat(4)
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

    fun open() { move(10) }
    fun close() = move(11)

    private fun move(action: Int, x: Float = 0f, y: Float = 0f, time: Long = 0): Boolean {
        val effect = Core.swipe(gesture, action, panelWidth, slop, resources.displayMetrics.density, x, y, time)
        if (effect == 0) return false
        if (effect != 3) animation?.cancel()
        position()
        if (effect == 2) animation = ValueAnimator.ofFloat(gesture.getFloat(0), gesture.getFloat(8)).apply {
            duration = gesture.getInt(12).toLong()
            interpolator = DecelerateInterpolator(1.6f)
            addUpdateListener { move(12, it.animatedValue as Float) }
            start()
        }
        return true
    }

    override fun onInterceptTouchEvent(event: MotionEvent) =
        move(event.actionMasked, event.x, event.y, event.eventTime)

    @android.annotation.SuppressLint("ClickableViewAccessibility") // Only handles drags; buttons handle taps.
    override fun onTouchEvent(event: MotionEvent): Boolean {
        move(event.actionMasked, event.x, event.y, event.eventTime)
        return true
    }

    override fun onDetachedFromWindow() {
        animation?.cancel()
        clearBack()
        visible(false)
        super.onDetachedFromWindow()
    }
}
