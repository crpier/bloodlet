package org.bloodlet.radio

import android.media.*
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.os.SystemClock
import java.util.concurrent.ThreadLocalRandom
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
    @Volatile var active: AudioTrack? = null
        private set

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
            active = device
            written = Core.write(this, device, block)
        } catch (_: RuntimeException) {
            // A device may disappear mid-write. Rejoin using a fresh clock.
        } finally {
            active = null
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
    private val generation = Diagnostics.generation
    // Per-session buffers keep a cancelled HTTP worker isolated even if it
    // returns after the next control handshake. Only the handler swaps links.
    private inner class Link {
        private val token = if (Diagnostics.enabled) ThreadLocalRandom.current().nextLong(1, Long.MAX_VALUE) else 0L
        private val header = token.toString(16).padStart(16, '0').encodeToByteArray()
        val attempt get() = if (Diagnostics.enabled && generation == Diagnostics.generation) token else 0L
        val trace get() = if (attempt != 0L) header else byteArrayOf()
        val response by lazy { ByteBuffer.allocateDirect(16384 + 60000) }
        val control = SocketIO()
        @Volatile var call: SocketIO? = null
        @Volatile var lost = false
    }
    @Volatile private var link = Link()
    val attempt get() = link.attempt
    private var refillsNeeded = 0
    private val worker = HandlerThread("BRP").apply { start() }
    private val io = Handler(worker.looper)
    private val origin = server.origin.toByteArray()
    private val auth = server.authorization
    private var decoder = 0L
    private val output = Output({ deliver { request() } }) { deliver { fail(0, "writer") } }
    @Volatile private var ended = false
    @Volatile private var retired = false
    @Volatile var progress = 0L
        private set
    private val deadline = Runnable { fail(0, "grant_timeout") }

    // Serialize callbacks with retirement of the decoder thread.
    @Synchronized private fun deliver(block: () -> Unit) {
        if (!ended) io.post { if (!ended) block() }
    }

    fun start() {
        deliver {
            decoder = Core.decoder()
            if (decoder == 0L) return@deliver fail(0, "decoder")
            connect(link)
        }
    }

    private fun connect(session: Link) {
        Diagnostics.record("open", attempt)
        io.postDelayed(deadline, Core.timeout(0))
        dispatch {
            val code = Core.control(origin, stationId, auth, this, session.control, session.trace)
            session.lost = true
            val transient = session.control.transportFailure(code)
            if (!transient) output.closed = true
            session.call?.cancel()
            deliver {
                if (retired) return@deliver
                // Require two successful refills before another in-place
                // rejoin, so a flapping link falls back to service backoff.
                if (!transient || refillsNeeded > 0 || depthMs() == 0L || !Core.resync(decoder)) {
                    return@deliver fail(code, "control")
                }
                refillsNeeded = 2
                Diagnostics.record("resync", attempt, "depth_ms" to depthMs())
                link = Link()
                connect(link)
            }
        }
    }

    private fun dispatch(block: () -> Unit) {
        try {
            transport.execute { if (!ended && !retired) block() }
        } catch (_: RejectedExecutionException) { fail(0, "busy") }
    }

    // Called synchronously by the native socket worker. The handler alone
    // touches the decoder, even while the next block is being downloaded.
    @Suppress("unused")
    fun pulse(offset: Double, rev: Long, until: Long, id: ByteArray?): Long {
        if (ended || retired) return 0
        if (id != null) deliver {
            if (retired) return@deliver
            Diagnostics.record("grant", attempt, "offset_ticks" to offset.toLong())
            when (Core.grant(decoder, offset, rev, until, id)) {
                -1 -> fail(0, "invalid_grant")
                2 -> {
                    io.removeCallbacks(deadline)
                    request()
                }
                1 -> {
                    io.removeCallbacks(deadline)
                    output.start()
                }
            }
        }
        return ticks()
    }

    // Route callbacks and HTTP completions can ask concurrently. Don't use
    // the diagnostics scratch space, which is normalized outside the lock.
    private val depth = LongArray(6)
    fun depthMs(): Long = synchronized(output.ring) {
        if (retired || output.closed) return 0L
        Core.ringStats(output.ring, depth)
        depth[1] / 48
    }

    // Called on the service looper. No formatting, sampling of Android device
    // state, queueing or file I/O on the real-time writer thread.
    private val stats = LongArray(6)
    private var underruns = 0
    private var route = -1
    private var nextHealth = 0L
    private var lastGap = false
    private var sampledGeneration = generation
    private val baseline = LongArray(6)
    fun sample(now: Long, continuity: Continuity) {
        synchronized(output.ring) { Core.ringStats(output.ring, stats) }
        // Reset all cumulative metrics on clear/re-enable. Never replay a
        // previous gap or underrun from the still-running native audio ring.
        if (sampledGeneration != Diagnostics.generation || (attempt == 0L && nextHealth == 0L)) {
            sampledGeneration = Diagnostics.generation
            stats.copyInto(baseline)
            nextHealth = 0L
            route = -1
            underruns = -1
        }
        if (stats[5] != baseline[5]) baseline[3] = 0
        for (i in 2..5) stats[i] -= baseline[i]
        stats[0] -= baseline[0]
        continuity.sample(now, stats[0], stats[5], stats[2], stats[3])
        val starved = stats[3] >= 4800
        if (starved != lastGap || now >= nextHealth) {
            Diagnostics.record("health", attempt, "depth_ms" to stats[1] / 48,
                "cursor" to stats[0], "missing_frames" to stats[2], "gap_ms" to stats[3] / 48,
                "gaps" to stats[4], "delivered" to stats[5])
            lastGap = starved
            nextHealth = now + 2000
        }
        // A disappearing device can be released concurrently with this read.
        val device = output.active ?: return
        try {
            val count = device.underrunCount
            if (underruns >= 0 && count > underruns) Diagnostics.record("underrun", attempt, "count" to (count - underruns).toLong())
            underruns = count
            val type = device.routedDevice?.type ?: 0
            if (route != type) Diagnostics.record("output", attempt, "type" to type.toLong())
            route = type
        } catch (_: IllegalStateException) { /* writer retired */ }
    }

    fun close() {
        retired = true
        output.closed = true
        deliver { finish() }
    }

    @Synchronized private fun finish() {
        ended = true
        output.closed = true
        link.call?.cancel()
        link.control.cancel()
        Core.retire(decoder)
        worker.quit()
    }

    private fun fail(code: Int, stage: String) {
        if (ended) return
        Diagnostics.record(stage, attempt, "failure" to 1L, "status" to code.toLong())
        finish()
        main.post { failed(code) }
    }

    private fun request() {
        if (ended || retired || link.lost) return
        if (Core.request(this, decoder, ticks()) != 1) fail(0, "query")
    }

    @Suppress("unused")
    private fun wake(delay: Int) {
        val session = link
        io.postDelayed({ if (session === link) request() }, delay.toLong())
    }

    @Suppress("unused")
    private fun read(args: ByteArray) {
        val wire = SocketIO()
        val session = link
        session.call = wire
        dispatch {
            if (session.lost) return@dispatch
            val response = session.response
            val start = SystemClock.elapsedRealtime()
            val sizes = Core.fetch(origin, stationId, auth, args, response, wire, session.trace)
            // Stop the writer on an HTTP rejection before queueing cleanup.
            if (sizes < 0) output.closed = true
            val received = SystemClock.elapsedRealtime()
            deliver {
                if (retired) return@deliver
                if (session.lost || session !== link) {
                    if (sizes < 0) fail(-sizes, "fetch")
                    return@deliver
                }
                Diagnostics.record("request", attempt, "duration_ms" to received - start,
                    "queue_ms" to SystemClock.elapsedRealtime() - received,
                    "status" to if (sizes > 0) 200L else -sizes.toLong())
                // Only transport loss on the music socket. HTTP statuses,
                // malformed replies and decoder errors still retire this output.
                if (wire.transportFailure(sizes) && depthMs() > 0 && Core.retryTransfer(decoder)) request()
                else if (sizes <= 0) fail(-sizes, "fetch")
                else if (!Core.decodeReply(decoder, response, sizes)) fail(502, "decode")
                else submit()
            }
        }
    }

    private fun submit() {
        val result = synchronized(output.ring) {
            Core.submit(decoder, output.ring, output.epoch)
        }
        if (result < 0) return fail(0, "submit")
        if (refillsNeeded > 0 && depthMs() > 0) refillsNeeded--
        progress++
        if (result > 0) main.post { ready() }
        request()
    }
}
