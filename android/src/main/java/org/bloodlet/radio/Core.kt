package org.bloodlet.radio

import android.os.SystemClock
import android.graphics.Bitmap
import java.nio.ByteBuffer

internal fun ticks() = SystemClock.elapsedRealtimeNanos() / 1000 * 48 / 1000

internal object Core {
    init {
        System.loadLibrary("radio")
        System.loadLibrary("receiver")
    }
    private external fun size(type: Int): Int
    external fun track(): android.media.AudioTrack
    external fun attach(service: RadioService, handler: android.os.Handler, callback: android.media.session.MediaSession.Callback): Boolean
    external fun renew(service: RadioService, listener: Long)
    external fun write(output: Output, device: android.media.AudioTrack, block: FloatArray): Long
    external fun media(service: RadioService, session: android.media.session.MediaSession, state: Int, speed: Int,
                       title: String?, artist: String?, artwork: android.graphics.Bitmap?, logo: Int, control: Int,
                       previous: Int, next: Int, compact: IntArray): Int
    external fun decoder(): Long
    external fun retire(d: Long)
    fun ring(): ByteBuffer = ByteBuffer.allocateDirect(size(2))
    // Under synchronized(ring), reuse LongArray(6). At 48 frames/ms:
    // cursor, contiguous depth, total missing after startup, active gap,
    // gap count (including active), total rendered from queued audio.
    external fun ringStats(ring: ByteBuffer, stats: LongArray)
    external fun screen(launch: Boolean): Long
    external fun activity(activity: MainActivity, handle: Long, event: Int, serial: Int, value: Int,
                          guest: Boolean, optional: Boolean, temporary: Boolean, origin: ByteArray,
                          connection: Connection?, user: ByteArray?, password: ByteArray?)
    external fun create(ticket: Long, service: RadioService, origin: String, ciphertext: String?, guest: Boolean, forget: Boolean): Long
    external fun discard(ticket: Long)
    external fun destroy(service: RadioService, listener: Long, held: Boolean)
    external fun step(service: RadioService, listener: Long, event: Int, value: Int, status: Int, held: Boolean,
                      now: Long, jitter: Double, data: ByteArray?): Int
    external fun drawer(panel: StationList, listener: Long, generation: Long, now: Long, first: Int, active: Boolean,
                        completed: Int, size: Int, image: Bitmap?, data: ByteArray?)
    external fun origin(input: ByteArray): String?
    @Suppress("unused") // JNI: keep IDNA and IPv6 validation on Android.
    fun asciiHost(bytes: ByteArray): ByteArray? {
        val name = bytes.decodeToString()
        val host = if (name.startsWith("[")) name else java.net.IDN.toASCII(name, java.net.IDN.USE_STD3_ASCII_RULES)
        return java.net.URI("https://$host").host?.takeIf { it == host }?.toByteArray()
    }
    external fun directory(connection: Connection, origin: ByteArray, auth: ByteArray, previous: ByteArray,
                           last: ByteArray, saved: Boolean, remember: Boolean): Int
    fun gesture(): ByteBuffer = ByteBuffer.allocateDirect(size(3)).order(java.nio.ByteOrder.nativeOrder())
    external fun swipe(state: ByteBuffer, action: Int, width: Int, slop: Int, density: Float,
                       x: Float, y: Float, time: Long): Int
    external fun bitmap(data: ByteArray, thumbnail: Boolean): Bitmap?
    external fun mount(sidebar: Boolean): Long
    external fun upload(handle: Long, panel: BloodPlayer, view: org.bloodlang.ui.BloodView,
                        event: Int, generation: Int, fields: ByteArray?, now: Long): Int
    external fun timeout(phase: Int): Long
    external fun resource(origin: ByteArray, key: ByteArray, auth: ByteArray, socket: SocketIO, picture: Boolean): ByteArray?
    external fun events(origin: ByteArray, station: ByteArray, auth: ByteArray, socket: SocketIO): Int
    external fun control(origin: ByteArray, station: ByteArray, auth: ByteArray, sink: Playback,
                         socket: SocketIO, trace: ByteArray): Int
    external fun grant(d: Long, offset: Double, rev: Long, until: Long, id: ByteArray): Int
    external fun fetch(origin: ByteArray, station: ByteArray, auth: ByteArray,
                       query: ByteArray, out: ByteBuffer, socket: SocketIO, trace: ByteArray): Int
    external fun decodeReply(d: Long, response: ByteBuffer, sizes: Int): Boolean
    external fun request(target: Playback, d: Long, now: Long): Int
    external fun submit(d: Long, ring: ByteBuffer, epoch: Long): Int
    external fun render(ring: ByteBuffer, block: FloatArray, now: Long, age: Long, position: Long): Long
}
