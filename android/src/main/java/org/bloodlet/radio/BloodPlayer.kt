package org.bloodlet.radio

import android.content.Context
import android.graphics.Bitmap
import android.view.SurfaceView
import android.view.View
import org.bloodlang.ui.BloodView
import java.lang.ref.WeakReference

// Each mounted scene has an independent generation. Only the main thread
// accesses the registry or the service. Renderer callbacks carry no Views.
internal class BloodPlayer(context: Context, private val sidebar: Boolean = false,
                          private val command: (Int, Int, ByteArray, ByteArray) -> Unit) {
    companion object {
        init { System.loadLibrary("panel") }
        private var next = 0
        private val attached = mutableMapOf<Int, WeakReference<BloodPlayer>>()
        @JvmStatic fun action(generation: Int, code: Int, value: Int, field: ByteArray, password: ByteArray) {
            main.post {
                try {
                    val panel = attached[generation]?.get() ?: return@post
                    if (panel.view.isShown && panel.generation == generation) panel.command(code, value, field, password)
                } finally { password.fill(0) }
            }
        }
        @JvmStatic fun consumed(generation: Int) {
            main.post {
                val panel = attached[generation]?.get() ?: return@post
                panel.upload(4, generation)
            }
        }
    }

    val view = BloodView(context)
    private var generation = 0
    private var owner = 0
    private var handle = 0L
    private var model = byteArrayOf()
    private var pictures = emptyMap<String, Bitmap>()

    init {
        if (sidebar) (view.getChildAt(0) as SurfaceView).setZOrderMediaOverlay(true)
        view.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) {
                handle = Core.mount(sidebar)
                if (model.isNotEmpty()) present(model, pictures, true)
            }
            override fun onViewDetachedFromWindow(v: View) {
                upload(0)
                handle = 0
                generation = 0
            }
        })
    }

    fun present(fields: ByteArray, images: Map<String, Bitmap> = emptyMap(), invalidate: Boolean = false) {
        val replace = invalidate || generation == 0 || !fields.contentEquals(model)
        model = fields
        pictures = images
        if (handle == 0L || fields.isEmpty()) return
        if (invalidate || generation == 0) {
            if (next == Int.MAX_VALUE ushr 2) next = 0
            generation = ++next
        }
        if (replace) upload(1, fields = fields) else upload(3)
    }

    @Suppress("unused") // JNI, on the main thread.
    fun picture(key: ByteArray): Bitmap? = pictures[key.decodeToString()]
    fun tick(now: Long) = upload(2, now = now)

    private fun upload(event: Int, id: Int = generation, fields: ByteArray? = null, now: Long = 0) {
        if (handle == 0L) return
        val current = Core.upload(handle, this, view, event, id, fields, now)
        if (owner == current) return
        attached.remove(owner)
        owner = current
        if (owner != 0) attached[owner] = WeakReference(this)
    }
}
