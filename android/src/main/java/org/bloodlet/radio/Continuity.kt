package org.bloodlet.radio

// Service-owned. Frame counts measure starvation independent of PCM amplitude;
// elapsed time estimates the interval across discarded rings (not speaker time).
internal class Continuity(private val gap: (durationMs: Long, kind: Long) -> Unit) {
    private var started = false
    private var reconnectAt: Long? = null
    private var completedFrames = 0L
    private var pendingFrames = 0L
    private var lastProgress = 0L
    private var cursor = 0L
    private var kind = 2L

    fun sample(now: Long, position: Long, sent: Long, missing: Long, pending: Long) {
        if (sent == 0L) return // no media rendered yet, even if the device is running
        reconnectAt?.let { report(now - it, kind) }
        reconnectAt = null
        started = true
        if (position != cursor) lastProgress = now
        cursor = position
        // Coalesce holes that resolved in the same sampling interval. Exclude
        // the open tail until it resolves or crosses a reconnect boundary.
        val completed = missing - pending
        report((completed - completedFrames) / 48, 1)
        completedFrames = completed
        pendingFrames = pending
    }

    fun retire(now: Long, retry: Boolean) {
        if (started && retry && reconnectAt == null) {
            val stalled = now - lastProgress >= 500
            kind = if (stalled) 3 else 2
            reconnectAt = (if (stalled) lastProgress else now) - pendingFrames / 48
        }
        if (!retry) {
            report(pendingFrames / 48, 1)
            started = false
            reconnectAt = null
        }
        cursor = 0
        pendingFrames = 0
        completedFrames = 0
    }

    private fun report(ms: Long, cause: Long) {
        if (ms >= 100) gap(ms, cause)
    }
}
