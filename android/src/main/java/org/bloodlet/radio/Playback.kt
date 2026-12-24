package org.bloodlet.radio

import android.media.*
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.util.Log
import okhttp3.*
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

internal val music: AudioAttributes = AudioAttributes.Builder()
    .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build()

// Single blocking writer, one short critical section shared with the producer.
// The decoder and network callbacks never run under this lock.
private class Output(private val failed: () -> Unit) {
    val ring = Core.ring()
    @Volatile var epoch = 0L
        private set
    @Volatile var closed = false

    fun start(onStarted: () -> Unit) = thread(name = "Bloodlet audio") {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
        var track: AudioTrack? = null
        var written = 0L
        try {
            val stereo = AudioFormat.CHANNEL_OUT_STEREO
            val float = AudioFormat.ENCODING_PCM_FLOAT
            // Cover scheduler stalls with at least 120 ms of device queue.
            // Scheduling accounts for these frames when joining live.
            val size = maxOf(5760 * 8, AudioTrack.getMinBufferSize(48000, stereo, float))
            track = AudioTrack.Builder().setAudioAttributes(music)
                .setAudioFormat(AudioFormat.Builder().setEncoding(float).setSampleRate(48000)
                    .setChannelMask(stereo).build())
                .setTransferMode(AudioTrack.MODE_STREAM).setBufferSizeInBytes(size).build()
            val stamp = AudioTimestamp()
            val block = FloatArray(960)
            var lastPosition = 0L
            track.play()
            epoch = ticks()
            var lastWrite = epoch
            onStarted()
            while (!closed) {
                // AudioTimestamp uses CLOCK_MONOTONIC. Translate it to the
                // probe clock and subtract the hardware frame number. This
                // mapping stays stable even when writes arrive in bursts.
                if (written % 12000 == 0L && track.getTimestamp(stamp) &&
                    stamp.framePosition > lastPosition && stamp.framePosition <= written) {
                    val age = System.nanoTime() - stamp.nanoTime
                    if (age in -500_000_000L..500_000_000L) {
                        val candidate = ticks() - age / 1000 * 48 / 1000 - stamp.framePosition
                        val ahead = candidate + written - ticks()
                        if (ahead in -480L..24000L) {
                            epoch = candidate
                            lastPosition = stamp.framePosition
                        }
                    }
                }
                if (!synchronized(ring) { Core.render(ring, block) }) break
                var offset = 0
                while (offset < block.size && !closed) {
                    val n = track.write(block, offset, block.size - offset, AudioTrack.WRITE_BLOCKING)
                    check(n > 0 && n % 2 == 0)
                    offset += n
                    written += n / 2
                }
                val now = ticks()
                // A suspended output needs a new live join, never a seek
                // through the ring of the interrupted connection.
                if (now - lastWrite >= 24000L) break
                lastWrite = now
            }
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

internal class Playback(private val server: Endpoint, station: Station,
                        private val ready: () -> Unit, private val failed: (Int) -> Unit) {
    private val worker = HandlerThread("BRP").apply { start() }
    private val io = Handler(worker.looper)
    private val base = "/brp/1/${station.id}"
    private val decoder = Core.decoder()
    private val output = Output { deliver { fail(0) } }
    private var socket: WebSocket? = null
    private var call: Call? = null
    private var pending = 0L
    private var session: String? = null
    private var revision = 0L
    private var submitted = false
    @Volatile private var ended = false
    private val deadline = Runnable { fail(0) }

    // Closing a WebSocket or cancelling a call produces one last callback on
    // an OkHttp thread. Serialize posting with retirement of this worker.
    @Synchronized private fun deliver(block: () -> Unit) {
        if (!ended) io.post { if (!ended) block() }
    }

    fun start() {
        deliver {
            io.postDelayed(deadline, 7000)
            socket = http.newWebSocket(server.request("$base/control"), object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) { deliver { ping() } }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    val received = ticks()
                    deliver {
                        try { state(text, received) } catch (_: Exception) { fail(0) }
                    }
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    deliver { fail(code) }
                }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    deliver { fail(response?.code ?: 0) }
                }
            })
        }
    }

    fun close() {
        output.closed = true
        deliver { finish() }
    }

    @Synchronized private fun finish() {
        ended = true
        output.closed = true
        call?.cancel()
        socket?.close(1000, null)
        worker.quit()
    }

    private fun fail(code: Int) {
        if (ended) return
        finish()
        main.post { failed(code) }
    }

    private fun ping() {
        pending = ticks()
        if (socket?.send(pending.toString()) != true) return fail(0)
        io.removeCallbacks(deadline)
        io.postDelayed(deadline, 1800)
    }

    private fun state(text: String, received: Long) {
        require(text.length <= 16384)
        val obj = JSONObject(text)
        if (pending == 0L || obj.opt("echo") != pending.toString()) return
        val id = obj.getString("session")
        val rev = obj.number("rev")
        require(obj.getString("type") == "state" && obj.has("cut") && obj.isNull("cut"))
        require(Regex("[a-zA-Z0-9-]{1,128}").matches(id))
        require(session == null || (session == id && revision == rev))
        val delay = Core.probe(decoder, pending, obj.number("received"), obj.number("sent"),
            received, rev, obj.number("until"))
        check(delay > 0)
        pending = 0L
        io.removeCallbacks(deadline)
        io.postDelayed({ ping() }, delay.toLong())
        if (session == null) {
            session = id
            revision = rev
            output.start { deliver { request() } }
        }
    }

    private fun request() {
        val p = LongArray(4)
        val delay = Core.request(decoder, ticks(), p)
        if (delay < 0) return fail(0)
        if (delay > 0) {
            io.postDelayed({ request() }, delay.toLong())
            return
        }
        val path = "$base/music?at=${p[0]}&rev=${p[1]}&count=${p[2]}&warm=${p[3]}"
        call = http.newCall(server.request(path, session)).also {
            it.timeout().timeout(3500, TimeUnit.MILLISECONDS)
            it.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) { deliver { fail(0) } }
                override fun onResponse(call: Call, response: Response) {
                    response.use { r ->
                        if (r.code != 200) {
                            deliver { fail(r.code) }
                            return
                        }
                        try {
                            val cue = JSONObject(checkNotNull(r.header("BRP-Cue")))
                            val fields = listOf("rev","start","samples","skip","first","count","bytes")
                                .map { cue.number(it) }.toLongArray()
                            val payload = r.bounded(60000)
                            deliver { decode(fields, payload) }
                        } catch (_: Exception) { deliver { fail(0) } }
                    }
                }
            })
        }
    }

    private fun decode(cue: LongArray, payload: ByteArray) {
        if (!Core.decode(decoder, cue, payload)) return fail(502)
        val result = synchronized(output.ring) {
            Core.submit(decoder, output.ring, output.epoch)
        }
        if (result < 0) return fail(0)
        if (result > 0 && !submitted) {
            submitted = true
            main.post { ready() }
        }
        request()
    }
}
