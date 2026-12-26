package org.bloodlet.radio

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.widget.Toast
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

internal object Diagnostics {
    @Volatile var enabled = false
        private set
    @Volatile var generation = 0L
        private set
    private lateinit var preferences: SharedPreferences
    private lateinit var history: DiagnosticHistory
    private lateinit var worker: Handler
    private val ui = Handler(Looper.getMainLooper())
    private val pending = AtomicInteger()
    private val dropped = AtomicInteger()
    private var exporting = false

    @Synchronized fun init(context: Context) {
        if (!BuildConfig.DEBUG || ::worker.isInitialized) return
        preferences = context.getSharedPreferences("diagnostics", Context.MODE_PRIVATE)
        history = DiagnosticHistory(File(context.noBackupFilesDir, "diagnostics"))
        worker = Handler(HandlerThread("Diagnostics").apply { start() }.looper)
        worker.post(object : Runnable {
            override fun run() {
                runCatching { history.prune(System.currentTimeMillis()) }
                worker.postDelayed(this, 3_600_000L)
            }
        })
        enabled = preferences.getBoolean("enabled", true)
    }

    @Synchronized fun setEnabled(value: Boolean) {
        if (!BuildConfig.DEBUG || value == enabled) return
        enabled = value
        if (!value) generation++
        preferences.edit().putBoolean("enabled", value).apply()
    }

    // No disk access, formatting or unbounded backlog on producer threads.
    fun record(event: String, attempt: Long = 0, vararg fields: Pair<String, Long>) {
        val epoch = generation
        if (!enabled) return
        if (pending.incrementAndGet() > 512) {
            pending.decrementAndGet()
            dropped.incrementAndGet()
            return
        }
        val wall = System.currentTimeMillis()
        val elapsed = SystemClock.elapsedRealtime()
        worker.post {
            pending.decrementAndGet()
            if (epoch != generation) return@post
            val lost = dropped.getAndSet(0)
            try {
                val now = System.currentTimeMillis()
                if (lost > 0) history.append(now, checkNotNull(diagnosticLine(wall, elapsed, "dropped",
                    0, arrayOf("count" to lost.toLong()))))
                diagnosticLine(wall, elapsed, event, attempt, fields)?.let { history.append(now, it) }
            } catch (_: Exception) {
                dropped.addAndGet(lost + 1)
            }
        }
    }

    fun summary(done: (String) -> Unit) {
        worker.post {
            val text = runCatching { history.summary(System.currentTimeMillis()) }
                .getOrDefault("Could not read diagnostics.")
            ui.post { done(text) }
        }
    }

    @Synchronized fun clear(done: (Boolean) -> Unit) {
        generation++
        dropped.set(0)
        DiagnosticProvider.clear()
        worker.post {
            val ok = runCatching { history.clear() }.isSuccess
            ui.post { done(ok) }
        }
    }

    fun share(activity: Activity) {
        if (exporting) return
        exporting = true
        val epoch = generation
        worker.post {
            val report = runCatching {
                history.export(System.currentTimeMillis(), "Bloodlet ${BuildConfig.VERSION_NAME} " +
                    "(${BuildConfig.REVISION}) · Android API ${Build.VERSION.SDK_INT}")
            }.getOrNull()
            ui.post show@{
                exporting = false
                if (activity.isDestroyed || activity.isFinishing || epoch != generation) return@show
                runCatching {
                    val uri = DiagnosticProvider.publish(activity, checkNotNull(report), ui)
                    val send = Intent(Intent.ACTION_SEND).setType("application/zip")
                        .putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    activity.startActivity(Intent.createChooser(send, "Share diagnostics"))
                }.onFailure {
                    Toast.makeText(activity, "Could not share diagnostics.", Toast.LENGTH_LONG).show()
                }
            }
        }
    }
}
