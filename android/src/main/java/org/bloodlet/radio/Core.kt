package org.bloodlet.radio

import android.os.SystemClock
import java.nio.ByteBuffer

internal fun ticks() = SystemClock.elapsedRealtimeNanos() / 1000 * 48 / 1000

internal object Core {
    init { System.loadLibrary("receiver") }
    private external fun size(type: Int): Int
    fun listener(): ByteBuffer = ByteBuffer.allocateDirect(size(0))
    fun decoder(): ByteBuffer = ByteBuffer.allocateDirect(size(1))
    fun ring(): ByteBuffer = ByteBuffer.allocateDirect(size(2))
    external fun action(state: ByteBuffer, kind: Int, value: Int): Long
    external fun retry(code: Int, started: Boolean, attempt: Int, jitter: Double): Int
    external fun probe(d: ByteBuffer, sent: Long, arrived: Long, replied: Long, received: Long,
                       revision: Long, until: Long): Int
    external fun request(d: ByteBuffer, now: Long, result: LongArray): Int
    external fun decode(d: ByteBuffer, cue: LongArray, body: ByteArray): Boolean
    external fun submit(d: ByteBuffer, ring: ByteBuffer, epoch: Long): Int
    external fun render(ring: ByteBuffer, block: FloatArray): Boolean
    external fun drop(on: Boolean, ms: Double, from: Double, result: DoubleArray): Boolean
    external fun wave(levels: ByteArray, width: Int, height: Int, now: Long, start: Long,
                      end: Long, result: DoubleArray): Int
}
