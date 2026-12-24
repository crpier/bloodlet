package org.bloodlet.radio

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Handler
import android.os.Looper
import android.util.Base64
import okhttp3.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

internal val main = Handler(Looper.getMainLooper())
internal val http = OkHttpClient.Builder()
    .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
    .connectTimeout(6, TimeUnit.SECONDS).readTimeout(8, TimeUnit.SECONDS).build()
private val feeds = http.newBuilder().readTimeout(25, TimeUnit.SECONDS).build()

internal class Endpoint private constructor(val origin: String, private val auth: String?) {
    val guest get() = auth == null
    fun signed(user: String, pass: String): Endpoint {
        require(user.isNotBlank() && ':' !in user && pass.isNotEmpty())
        return Endpoint(origin, Credentials.basic(user, pass, Charsets.UTF_8))
    }

    // Always discover anonymously before restoring a login. Public servers
    // may explicitly offer optional account access through /api/me.
    fun connect(saved: String?, remember: Boolean): Connection {
        if (guest && saved != null) {
            val public = try { directory() } catch (_: Challenge) { null }
            if (public != null && !public.login) return Connection(this, public, saved)
            val restored = try {
                Endpoint(origin, SavedLogin.open(origin, saved))
            } catch (_: Exception) { throw LoginExpired() }
            val list = try { restored.directory() } catch (_: Challenge) { throw LoginExpired() }
            return Connection(restored, list, saved)
        }
        val list = directory()
        val record = if (remember && list.stations.isNotEmpty()) auth?.let { value ->
            runCatching { SavedLogin.seal(origin, value) }.getOrNull()
        } else null
        return Connection(this, list, record)
    }

    fun request(path: String, session: String? = null): Request {
        require(path.startsWith('/') && !path.startsWith("//"))
        return Request.Builder().url(origin + path).apply {
            header("Accept-Encoding", "identity")
            auth?.let { header("Authorization", it) }
            session?.let { header("BRP-Session", it) }
        }.build()
    }

    companion object {
        fun parse(input: String): Endpoint {
            val text = input.trim()
            val url = (if ("://" in text) text else "https://$text").toHttpUrl()
            require(url.username.isEmpty() && url.password.isEmpty() && url.encodedPath == "/" &&
                    url.query == null && url.fragment == null)
            require(url.isHttps || url.host in setOf("127.0.0.1", "::1"))
            return Endpoint(url.toString().removeSuffix("/"), null)
        }
    }
}

internal fun Response.bounded(max: Int): ByteArray {
    val source = checkNotNull(body).source()
    if (source.request(max.toLong() + 1)) throw IOException("Oversized response")
    return source.readByteArray()
}

internal fun JSONObject.number(name: String): Long {
    val n = get(name)
    require(n is Int || n is Long)
    return (n as Number).toLong().also { require(it in 0..9007199254740991L) }
}

internal data class Station(val id: String, val name: String)
internal data class Directory(val stations: List<Station>, val login: Boolean)
internal class Connection(val endpoint: Endpoint, val directory: Directory, val saved: String?)
internal class Challenge : IOException()
internal class LoginExpired : IOException()

internal fun Endpoint.directory(): Directory {
    val rows = http.newCall(request("/api/stations")).execute().use { r ->
        if ((!guest && (r.code == 401 || r.code == 403)) ||
            (r.code == 401 && r.challenges().any { it.scheme.equals("Basic", true) })) throw Challenge()
        check(r.code == 200)
        JSONArray(r.bounded(512 * 1024).toString(Charsets.UTF_8))
    }
    val slug = Regex("[a-z][a-z0-9-]{0,127}")
    val stations = buildList {
        for (i in 0 until rows.length()) {
            val row = rows.getJSONObject(i)
            val id = row.getString("id")
            if (row.opt("brp") == true && slug.matches(id)) add(Station(id, row.optString("name", id)))
        }
    }.distinctBy { it.id }
    val optional = guest && runCatching {
        http.newCall(request("/api/me")).execute().use {
            it.code == 200 && JSONObject(it.bounded(16384).toString(Charsets.UTF_8)).opt("login") == true
        }
    }.getOrDefault(false)
    return Directory(stations, optional)
}

internal data class Track(val title: String, val artist: String, val album: String, val art: String?,
                          val start: Long, val end: Long)
internal data class Schedule(val track: Track, val next: List<Track>, val recent: List<Track>,
                             val levels: ByteArray, val offset: Long) {
    fun now() = ticks() + offset
    companion object {
        fun parse(row: JSONObject, id: String): Schedule {
            require(row.getString("station") == id)
            val art = Regex("/api/stations/$id/art/[A-Za-z0-9_-]+")
            fun track(item: JSONObject): Track {
                val info = item.getJSONObject("track")
                return Track(info.optString("title"), info.optString("artist"), info.optString("album"),
                    info.optString("artwork").takeIf(art::matches), item.number("start"), item.number("end"))
            }
            fun list(key: String): List<Track> {
                val items = row.optJSONArray(key) ?: return emptyList()
                return List(minOf(3, items.length())) { track(items.getJSONObject(it)) }
            }
            val encoded = row.getJSONObject("track").optString("waveform")
            val bins = if (encoded.length == 192) Base64.decode(encoded, Base64.DEFAULT) else byteArrayOf()
            return Schedule(track(row), list("upcoming"), list("recent"), bins, row.number("tick") - ticks())
        }
    }
}

internal class Feed(private val server: Endpoint, val id: String,
                    val update: (Schedule?) -> Unit) {
    private var call: Call? = null
    private var closed = false
    fun close() { closed = true; call?.cancel() }
    fun start() {
        if (closed) return
        call = feeds.newCall(server.request("/api/stations/$id/events")).also { request ->
            request.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = retry()
                override fun onResponse(call: Call, response: Response) {
                    response.use {
                        if (it.code in listOf(401, 403, 429)) {
                            main.post { if (!closed) update(null) }
                            return
                        }
                        try {
                            if (it.code == 200) {
                                val input = checkNotNull(it.body).source()
                                while (!call.isCanceled()) {
                                    val line = input.readUtf8LineStrict(262144)
                                    if (!line.startsWith("data:")) continue
                                    val schedule = Schedule.parse(JSONObject(line.substring(5)), id)
                                    main.post { if (!closed) update(schedule) }
                                }
                            }
                        } catch (_: Exception) { /* Reopen after disconnect or malformed event. */ }
                        retry()
                    }
                }
                private fun retry() { main.postDelayed({ start() }, 2500) }
            })
        }
    }
}

// Thumbnail traffic must not queue ahead of BRP packets on the same host.
private val sidebarHttp = http.newBuilder().dispatcher(Dispatcher().apply {
    maxRequests = 2
}).build()

internal fun Endpoint.now(id: String, done: (Schedule?) -> Unit): Call =
    sidebarHttp.newCall(request("/api/stations/$id/now?schedule=1")).apply {
        enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) { main.post { done(null) } }
            override fun onResponse(call: Call, response: Response) {
                val data = runCatching {
                    response.use {
                        check(it.code == 200)
                        Schedule.parse(JSONObject(it.bounded(65536).toString(Charsets.UTF_8)), id)
                    }
                }.getOrNull()
                main.post { done(data) }
            }
        })
    }

internal fun Endpoint.cover(path: String, thumbnail: Boolean = false, done: (Bitmap?) -> Unit): Call =
    (if (thumbnail) sidebarHttp else http).newCall(request(path)).apply {
        enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) { main.post { done(null) } }
            override fun onResponse(call: Call, response: Response) {
                val image = runCatching {
                    response.use {
                        check(it.code == 200)
                        val data = it.bounded(2 * 1024 * 1024)
                        val opt = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                        BitmapFactory.decodeByteArray(data, 0, data.size, opt)
                        check(opt.outWidth in 1..4096 && opt.outHeight in 1..4096)
                        // Sample before decoding, then scale only the small result.
                        // Keep the larger player artwork on its existing path.
                        val limit = if (thumbnail) 288 else 1024
                        while (maxOf(opt.outWidth, opt.outHeight) / opt.inSampleSize.coerceAtLeast(1) > limit)
                            opt.inSampleSize = opt.inSampleSize.coerceAtLeast(1) * 2
                        opt.inJustDecodeBounds = false
                        val decoded = checkNotNull(BitmapFactory.decodeByteArray(data, 0, data.size, opt))
                        if (thumbnail) decoded.thumbnail() else decoded
                    }
                }.getOrNull()
                main.post { done(image) }
            }
        })
    }

private fun Bitmap.thumbnail(): Bitmap {
    val side = minOf(width, height)
    val square = Bitmap.createBitmap(this, (width - side) / 2, (height - side) / 2, side, side)
    return if (side <= 144) square else Bitmap.createScaledBitmap(square, 144, 144, true)
}
