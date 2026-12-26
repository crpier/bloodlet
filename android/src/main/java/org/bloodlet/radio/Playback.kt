package org.bloodlet.radio

import android.media.*
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.util.Log
import java.nio.ByteBuffer
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

private val transport = ThreadPoolExecutor(0, 4, 20, TimeUnit.SECONDS, SynchronousQueue())

// Single blocking writer, one short critical section shared with the producer.
// The decoder and network callbacks never run under this lock.
internal class Output(private val started: () -> Unit, private val failed: () -> Unit) {
    val ring = Core.ring()
    @Volatile var epoch = 0L
        private set
    @Volatile var closed = false

    private val stamp = AudioTimestamp()
    private val block = FloatArray(960)
    private lateinit var device: AudioTrack

    @Suppress("unused") // Invoked on the writer thread through JNI.
    private fun fill(sample: Boolean, first: Boolean): Boolean {
        if (closed) return false
        val sampled = sample && device.getTimestamp(stamp)
        synchronized(ring) {
            epoch = Core.render(ring, block, ticks(), System.nanoTime() - stamp.nanoTime,
                if (sampled) stamp.framePosition else 0L)
        }
        if (epoch <= 0 || closed) return false
        if (first) started()
        return true
    }

    fun start() = thread(name = "Bloodlet audio") {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
        var track: AudioTrack? = null
        var written = 0L
        try {
            device = Core.track()
            track = device
            written = Core.write(this, device, block)
        } catch (_: RuntimeException) {
            // A device may disappear mid-write. Rejoin using a fresh clock.
        } finally {
            runCatching {
                Log.d("BloodletAudio", "frames=$written underruns=${track?.underrunCount}")
            }
            runCatching { track?.pause(); track?.flush() }
            track?.release()
            if (!closed) failed()
        }
    }
}

internal class Playback(server: Endpoint, private val stationId: ByteArray,
                        private val ready: () -> Unit, private val failed: (Int) -> Unit) {
    private val worker = HandlerThread("BRP").apply { start() }
    private val io = Handler(worker.looper)
    private val origin = server.origin.toByteArray()
    private val auth = server.authorization
    private val response by lazy { ByteBuffer.allocateDirect(16384 + 60000) }
    private var decoder = 0L
    private val output = Output({ deliver { request() } }) { deliver { fail(0) } }
    private val control = SocketIO()
    @Volatile private var call: SocketIO? = null
    @Volatile private var ended = false
    @Volatile private var retired = false
    private val deadline = Runnable { fail(0) }

    // Serialize callbacks with retirement of the decoder thread.
    @Synchronized private fun deliver(block: () -> Unit) {
        if (!ended) io.post { if (!ended) block() }
    }

    fun start() {
        deliver {
            decoder = Core.decoder()
            if (decoder == 0L) return@deliver fail(0)
            io.postDelayed(deadline, Core.timeout(0))
            dispatch {
                val code = Core.control(origin, stationId, auth, this, control)
                retired = true
                call?.cancel()
                deliver { fail(code) }
            }
        }
    }

    private fun dispatch(block: () -> Unit) {
        try {
            transport.execute { if (!ended && !retired) block() }
        } catch (_: RejectedExecutionException) { fail(0) }
    }

    // Called synchronously by the native socket worker. The handler alone
    // touches the decoder, even while the next block is being downloaded.
    @Suppress("unused")
    fun pulse(offset: Double, rev: Long, until: Long, id: ByteArray?): Long {
        if (ended || retired) return 0
        if (id != null) deliver {
            if (retired) return@deliver
            when (Core.grant(decoder, offset, rev, until, id)) {
                -1 -> fail(0)
                1 -> {
                    io.removeCallbacks(deadline)
                    output.start()
                }
            }
        }
        return ticks()
    }

    fun close() {
        retired = true
        output.closed = true
        deliver { finish() }
    }

    @Synchronized private fun finish() {
        ended = true
        output.closed = true
        call?.cancel()
        control.cancel()
        Core.retire(decoder)
        worker.quit()
    }

    private fun fail(code: Int) {
        if (ended) return
        finish()
        main.post { failed(code) }
    }

    private fun request() {
        if (ended || retired) return
        if (Core.request(this, decoder, ticks()) != 1) fail(0)
    }

    @Suppress("unused")
    private fun wake(delay: Int) { io.postDelayed({ request() }, delay.toLong()) }

    @Suppress("unused")
    private fun read(args: ByteArray) {
        val wire = SocketIO()
        call = wire
        dispatch {
            val sizes = Core.fetch(origin, stationId, auth, args, response, wire)
            deliver {
                if (retired) return@deliver
                if (sizes <= 0) fail(-sizes)
                else if (!Core.decodeReply(decoder, response, sizes)) fail(502)
                else submit()
            }
        }
    }

    private fun submit() {
        val result = synchronized(output.ring) {
            Core.submit(decoder, output.ring, output.epoch)
        }
        if (result < 0) return fail(0)
        if (result > 0) main.post { ready() }
        request()
    }
}
