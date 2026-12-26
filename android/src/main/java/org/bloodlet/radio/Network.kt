package org.bloodlet.radio

import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

internal val main = Handler(Looper.getMainLooper())
private fun pool(size: Int) = ThreadPoolExecutor(size, size, 20, TimeUnit.SECONDS, ArrayBlockingQueue(16))
    .apply { allowCoreThreadTimeOut(true) }
private val feeds = pool(4)
private val covers = pool(3)
private val sidebar = pool(2)

private fun <T> submit(pool: ThreadPoolExecutor, wire: SocketIO, work: () -> T, done: (T?) -> Unit): SocketIO {
    try {
        pool.execute {
            if (!wire.cancelled) {
                val result = runCatching { work() }.getOrNull()
                main.post { if (!wire.cancelled) done(result) }
            }
        }
    } catch (_: RejectedExecutionException) { main.post { if (!wire.cancelled) done(null) } }
    return wire
}

internal class Endpoint(val origin: String, val authorization: ByteArray = byteArrayOf()) {
    val guest get() = authorization.isEmpty()
    companion object {
        fun parse(input: String) = Endpoint(requireNotNull(Core.origin(input.toByteArray())))
    }
}

// Only BRP listings validated by the native directory parser cross this boundary.
@Suppress("unused")
internal class Connection(var endpoint: Endpoint, var saved: String?) {
    var stations = emptyList<Station>()
    var initial = 0
    var optional = false
    fun discover(last: String = "", remember: Boolean = false): Int = runCatching {
        val origin = endpoint.origin.toByteArray()
        val result = Core.directory(this, origin, endpoint.authorization, origin, last.toByteArray(), saved != null, remember)
        if (result == 0 && stations.isEmpty()) 4 else result
    }.getOrDefault(4)

    fun restore(): ByteArray? = runCatching {
        val auth = SavedLogin.open(endpoint.origin, checkNotNull(saved)).toByteArray()
        endpoint = Endpoint(endpoint.origin, auth)
        auth
    }.getOrNull()
    fun accept(rows: ByteArray, first: Int, login: Boolean, store: Boolean, reset: Boolean) {
        val list = org.json.JSONArray(rows.decodeToString())
        stations = List(list.length()) { i ->
            val row = list.getJSONObject(i)
            Station(row.getString("id"), row.getString("name").take(512).dropLastWhile { it.isHighSurrogate() })
        }
        initial = first
        optional = login
        if (reset) saved = null
        if (store) saved = runCatching { SavedLogin.seal(endpoint.origin, endpoint.authorization.decodeToString()) }.getOrNull()
    }
}

internal class Feed(private val server: Endpoint, private val id: ByteArray,
                    val update: (Int, ByteArray?) -> Int) {
    private val latest = AtomicReference<ByteArray?>()
    private var call: SocketIO? = null
    private var closed = false
    fun close() { closed = true; call?.cancel() }
    fun start() {
        if (closed) return
        val wire = SocketIO { data ->
            if (latest.getAndSet(data) == null) main.post {
                val bytes = latest.getAndSet(null) ?: return@post
                if (closed) return@post
                update(200, bytes)
            }
        }
        call = submit(feeds, wire, {
            Core.events(server.origin.toByteArray(), id, server.authorization, wire)
        }) { status ->
            if (!closed) {
                val delay = update(status ?: 0, null)
                if (delay > 0) main.postDelayed({ start() }, delay.toLong())
            }
        }
    }
}

internal fun Endpoint.now(id: String, done: (ByteArray?) -> Unit): SocketIO {
    val wire = SocketIO()
    return submit(sidebar, wire, { Core.resource(origin.toByteArray(), id.toByteArray(), authorization, wire, false) }, done)
}

internal fun Endpoint.cover(path: String, thumbnail: Boolean = false, done: (Bitmap?) -> Unit): SocketIO {
    val wire = SocketIO()
    return submit(if (thumbnail) sidebar else covers, wire, {
        Core.resource(origin.toByteArray(), path.toByteArray(), authorization, wire, true)?.let { Core.bitmap(it, thumbnail) }
    }, done)
}
