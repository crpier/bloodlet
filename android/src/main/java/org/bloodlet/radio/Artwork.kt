package org.bloodlet.radio

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.*
import android.os.SystemClock
import android.view.View
import kotlin.math.min

internal const val ink = 0xfff7f5f3.toInt()
internal const val muted = 0xffb7b6c0.toInt()
internal const val coral = 0xffff7967.toInt()
internal const val charcoal = 0xff111115.toInt()
internal const val surface = 0xff24242b.toInt()

internal class Drop(context: Context) : View(context) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val path = Path()
    private val points = DoubleArray(37)
    private var start = 0L
    private var from = 0.0
    private var active = false
    init { contentDescription = "Tune in" }
    override fun getAccessibilityClassName() = "android.widget.Button"
    fun tune(on: Boolean) {
        if (active == on) return
        active = on
        contentDescription = if (on) "Tune out" else "Tune in"
        from = points[0]
        start = SystemClock.uptimeMillis()
        invalidate()
    }
    override fun onDraw(canvas: Canvas) = with(canvas) {
        val ms = if (ValueAnimator.areAnimatorsEnabled()) SystemClock.uptimeMillis() - start else 1200L
        if (Core.drop(active, ms.toDouble(), from, points)) postInvalidateOnAnimation()
        fun p(i: Int) = points[i].toFloat()
        translate(width / 2f, height / 2f)
        val scale = width / 84f * if (isPressed) .95f else 1f
        scale(scale, scale)
        translate(-30f, -30f)
        save()
        scale(p(6), p(6), 30f, 30f)
        paint.color = coral
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = 1.8f
        path.reset()
        path.addCircle(30f, 30f, 29f, Path.Direction.CW)
        drawPath(path, paint)
        clipPath(path)
        path.reset()
        path.moveTo(-2f, p(1))
        path.cubicTo(15f, p(2), 42f, p(3), 62f, p(4))
        path.lineTo(62f, 65f)
        path.lineTo(-2f, 65f)
        paint.style = Paint.Style.FILL
        drawPath(path, paint)
        paint.color = if (p(0) > .5f) charcoal else coral
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = 2.6f
        path.reset()
        path.moveTo(30f, 12f)
        path.cubicTo(26f, 20f, 18f, 26f, 18f, 34f)
        path.cubicTo(18f, 50f, 42f, 50f, 42f, 34f)
        path.cubicTo(42f, 26f, 34f, 20f, 30f, 12f)
        drawPath(path, paint)
        paint.alpha = (255 * p(5)).toInt()
        for (i in 0..3) {
            val h = when (i) { 1 -> 6f; 2 -> 4f; else -> 2f }
            drawLine(24f + 4*i, 33-h, 24f + 4*i, 33+h, paint)
        }
        restore()
        paint.color = coral
        paint.strokeWidth = 2f
        paint.alpha = (255 * p(8)).toInt()
        drawCircle(30f, 30f, p(7), paint)
        paint.color = coral
        paint.style = Paint.Style.FILL
        path.reset()
        path.moveTo(p(9), 58f)
        path.cubicTo(p(10), 59.7f, p(12), p(13), 30f, p(14))
        path.cubicTo(p(15), p(13), p(17), 59.7f, p(18), 58f)
        drawPath(path, paint)
        drawCircle(30f, p(20), p(19), paint)
        if (p(27) > 0) {
            paint.alpha = (255 * p(27)).toInt()
            paint.strokeWidth = p(30)
            paint.style = Paint.Style.STROKE
            drawOval(30-p(28), 86-p(29), 30+p(28), 86+p(29), paint)
            paint.style = Paint.Style.FILL
            for (i in 31..35 step 2) drawCircle(p(i), p(i+1), 2f, paint)
        }
    }
}

internal class Wave(context: Context) : View(context) {
    var row: Schedule? = null
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeCap = Paint.Cap.ROUND }
    private val bars = DoubleArray(578)
    override fun onDraw(canvas: Canvas) {
        val data = row ?: return
        val density = resources.displayMetrics.density
        val count = Core.wave(data.levels, (width/density).toInt(), (height/density).toInt(),
            data.now(), data.track.start, data.track.end, bars)
        canvas.scale(density, density)
        paint.strokeWidth = bars[0].toFloat()
        for (i in 0 until count) {
            val k = 2 + i*4
            paint.color = if (bars[k+3] == 1.0) coral else 0xff53535f.toInt()
            val x = bars[k].toFloat()
            canvas.drawLine(x, bars[k+1].toFloat(), x, bars[k+2].toFloat(), paint)
        }
    }
}

internal class Sleeve(context: Context) : View(context) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private val clip = Path()
    private val crop = Rect()
    private val bounds = RectF(0f,0f,300f,300f)
    private val highlight = LinearGradient(0f, 0f, 260f, 300f, 0x40ffffff, 0x70000000, Shader.TileMode.CLAMP)
    private val black = 0xff111116.toInt()
    private val light = 0xff41414b.toInt()
    private val record = SweepGradient(0f, 0f, intArrayOf(black,light,black,black,light,black,black), null)
    private val colors = intArrayOf(coral, 0xff86d2bd.toInt(), 0xffe6b461.toInt(), 0xffac9ae6.toInt(), 0xff87aef2.toInt())
    private var bitmap: Bitmap? = null
    private var label = ""
    fun show(track: Track?, image: Bitmap?, station: String? = null) {
        label = station ?: track?.album?.ifBlank { track.title } ?: "bloodlet"
        bitmap = image
        invalidate()
    }
    override fun onDraw(canvas: Canvas) = with(canvas) {
        val unit = min(width, height) / 300f
        scale(unit, unit)
        val radius = minOf(50f, 16 * resources.displayMetrics.density / unit)
        clip.reset()
        clip.addRoundRect(bounds,radius,radius,Path.Direction.CW)
        clipPath(clip)
        paint.color = black
        bitmap?.let {
            val x = (it.width - it.height).coerceAtLeast(0) / 2
            val y = (it.height - it.width).coerceAtLeast(0) / 2
            crop.set(x,y,it.width-x,it.height-y)
            drawBitmap(it, crop, bounds, paint)
            return@with
        }
        val tone = colors[Math.floorMod(label.hashCode(), colors.size)]
        drawColor(tone)
        paint.shader = highlight
        drawPaint(paint)
        paint.shader = null
        translate(150f,150f)
        paint.color = 0x44000000
        drawCircle(2f, 6f, 125f, paint)
        paint.color = black
        paint.shader = record
        drawCircle(0f, 0f, 125f, paint)
        paint.shader = null
        paint.color = 0x27ffffff
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = .55f
        for (r in 52..122 step 3) drawCircle(0f,0f,r.toFloat(),paint)
        paint.style = Paint.Style.FILL
        paint.color = tone
        drawCircle(0f,0f,44f,paint)
        paint.color = black
        drawCircle(0f,0f,5f,paint)
    }
}
