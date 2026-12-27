package org.bloodlet.radio

import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

// One operation, one worker. Blood drives the protocol. Closing the raw
// socket interrupts a pending handshake/read without waiting for TLS shutdown.
internal class SocketIO(private val event: ((ByteArray) -> Unit)? = null) {
    companion object {
        private val timers = ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
    }

    @Volatile private var raw: Socket? = null
    @Volatile private var expired = false
    @Volatile var cancelled = false
        private set
    private lateinit var stream: Socket

    // Zero can also mean malformed HTTP or WebSocket data. Only retry
    // when the socket itself failed, never on a status or cancellation.
    private var interrupted = false
    fun transportFailure(result: Int) = result == 0 && !cancelled && (interrupted || expired)

    fun cancel() {
        cancelled = true
        runCatching { raw?.close() }
    }

    private inline fun timed(ms: Int, block: () -> Unit): Boolean {
        if (cancelled || expired || ms <= 0) return false
        // A timeout still needs a completion so the feed can retry and
        // the cover queue can free its slot. Only owner cancellation drops it.
        val timer = timers.schedule({
            expired = true
            runCatching { raw?.close() }
        }, ms.toLong(), TimeUnit.MILLISECONDS)
        return try {
            block()
            !cancelled && !expired
        } catch (e: Exception) {
            interrupted = e is IOException && e !is SSLHandshakeException && e !is SSLPeerUnverifiedException
            close()
            false
        } finally {
            timer.cancel(false)
        }
    }

    // Called through JNI. Preserve the DNS name for SNI and HTTPS endpoint
    // verification even when the connected socket was opened by IP address.
    fun open(host: String, port: Int, tls: Boolean, ms: Int) = timed(ms) {
        for (address in InetAddress.getAllByName(host)) {
            val tcp = Socket()
            raw = tcp
            if (cancelled || expired) { tcp.close(); break }
            try {
                tcp.connect(InetSocketAddress(address, port), ms)
            } catch (_: java.io.IOException) { tcp.close(); continue }
            stream = if (!tls) tcp else {
                val ssl = (SSLSocketFactory.getDefault() as SSLSocketFactory)
                    .createSocket(tcp, host, port, true) as SSLSocket
                ssl.sslParameters = ssl.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
                ssl.soTimeout = ms
                ssl.startHandshake()
                ssl
            }
            return@timed
        }
        throw java.io.IOException()
    }

    fun write(data: ByteArray, n: Int, ms: Int) = timed(ms) { stream.getOutputStream().write(data, 0, n) }
    fun read(data: ByteArray, n: Int, ms: Int): Int = try {
        stream.soTimeout = ms
        val count = stream.getInputStream().read(data, 0, n)
        interrupted = count < 0
        count.coerceAtLeast(0)
    } catch (_: SocketTimeoutException) {
        interrupted = true
        -2
    } catch (e: Exception) {
        interrupted = e is IOException
        -1
    }

    fun push(data: ByteArray) = !cancelled && runCatching { event?.invoke(data) }.isSuccess
    fun close() {
        runCatching { raw?.close() }
        if (::stream.isInitialized) runCatching { stream.close() }
    }
}
