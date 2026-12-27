package org.bloodlet.radio

import android.animation.ValueAnimator
import android.graphics.drawable.GradientDrawable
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
    // Hide the entire virtual accessibility provider, not only its host node.
    private val content = FrameLayout(context).apply { addView(player, -1, -1) }
    private val scrim = View(context)
    // A separate, non-interactive shadow follows the SurfaceView edge. It
    // must not change the drawer width or intercept taps on the scrim.
    private val shadow = View(context).apply {
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,
            intArrayOf(0x52000000, 0x19000000, 0x00000000))
    }
    private val config = ViewConfiguration.get(context)
    private var tracker: VelocityTracker? = null
    private var previewing = false
    private val gesture = Core.gesture()
    private var animation: ValueAnimator? = null
    private var unregister: (() -> Unit)? = null

    init {
        addView(content, -1, -1)
        scrim.setBackgroundColor(0x99000000.toInt())
        scrim.importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        scrim.setOnClickListener { close() }
        addView(scrim, -1, -1)
        addView(shadow, (12 * resources.displayMetrics.density).toInt(), -1)
        panel.isClickable = true
        panel.accessibilityPaneTitle = context.getString(R.string.stations)
        addView(panel, panelWidth, -1)
        position()
    }

    private fun position() {
        val offset = gesture.getFloat(0)
        panel.translationX = offset - panelWidth
        scrim.alpha = gesture.getFloat(4)
        shadow.translationX = offset
        shadow.alpha = (offset / shadow.layoutParams.width.coerceAtLeast(1)).coerceIn(0f, 1f)
        val showing = offset > 0
        val state = if (showing) VISIBLE else INVISIBLE
        if (panel.visibility == state && scrim.visibility == state) return
        panel.visibility = state
        scrim.visibility = state
        content.importantForAccessibility = if (showing) IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            else IMPORTANT_FOR_ACCESSIBILITY_AUTO
        content.descendantFocusability = if (showing) FOCUS_BLOCK_DESCENDANTS else FOCUS_AFTER_DESCENDANTS
        if (showing) panel.requestFocus() else player.requestFocus()
        if (showing && Build.VERSION.SDK_INT >= 33) {
            findOnBackInvokedDispatcher()?.let { dispatcher ->
                val callback = if (Build.VERSION.SDK_INT >= 34) BackPreview()
                    else OnBackInvokedCallback { close() }
                dispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_OVERLAY, callback)
                unregister = { dispatcher.unregisterOnBackInvokedCallback(callback) }
            }
        } else clearBack()
        visible(showing)
    }

    @android.annotation.SuppressLint("NewApi") // Constructed only on API 34+; no AndroidX dependency.
    private inner class BackPreview : android.window.OnBackAnimationCallback {
        override fun onBackStarted(event: android.window.BackEvent) {
            previewing = ValueAnimator.areAnimatorsEnabled() && move(14)
        }
        override fun onBackProgressed(event: android.window.BackEvent) {
            if (previewing) move(15, event.progress.coerceIn(0f, 1f))
        }
        override fun onBackCancelled() {
            if (previewing) open()
        }
        override fun onBackInvoked() { close() }
    }

    private fun clearBack() {
        previewing = false
        unregister?.invoke()
        unregister = null
    }

    fun open() { previewing = false; move(10) }
    fun close(): Boolean { previewing = false; return move(11) }

    private fun move(action: Int, x: Float = 0f, y: Float = 0f, velocity: Float = 0f): Boolean {
        val effect = Core.swipe(gesture, action, panelWidth, config.scaledTouchSlop,
            resources.displayMetrics.density, x, y, velocity)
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

    // Sample exactly once, including events delivered to a child before interception.
    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        val action = event.actionMasked
        if (action == MotionEvent.ACTION_DOWN) {
            tracker?.recycle()
            tracker = VelocityTracker.obtain()
        }
        tracker?.addMovement(event)
        val handled = super.dispatchTouchEvent(event)
        if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
            tracker?.recycle()
            tracker = null
        }
        return handled
    }

    private fun touch(event: MotionEvent): Boolean {
        if (previewing) return true
        val action = event.actionMasked
        val speed = if (action == MotionEvent.ACTION_UP) tracker?.run {
            computeCurrentVelocity(1000, config.scaledMaximumFlingVelocity.toFloat())
            xVelocity
        } else null
        return move(action, event.x, event.y, speed ?: 0f)
    }

    override fun onInterceptTouchEvent(event: MotionEvent) = touch(event)

    @android.annotation.SuppressLint("ClickableViewAccessibility") // Only handles drags; buttons handle taps.
    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked != MotionEvent.ACTION_DOWN) touch(event)
        return true
    }

    override fun onDetachedFromWindow() {
        tracker?.recycle()
        tracker = null
        animation?.cancel()
        clearBack()
        visible(false)
        super.onDetachedFromWindow()
    }
}
