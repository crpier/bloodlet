package org.bloodlet.radio

// A default Network can outlive its underlying transport (especially a VPN).
// Compare only route-relevant bits; signal strength and bandwidth are noisy.
internal class Handoff {
    companion object {
        const val WIFI = 1L
        const val CELL = 2L
        const val VPN = 4L
        const val VALIDATED = 8L
        const val ETHERNET = 16L
        const val SUSPENDED = 32L
        private const val TRANSPORTS = WIFI or CELL or VPN or ETHERNET
    }

    enum class Hint { NONE, CHECK, RECOVER, TRANSPORT }
    var previous: Long? = null
        private set
    private var nextRefresh = 0L
    private var nextRestart = 0L

    fun reset() {
        previous = null
        nextRefresh = 0
        nextRestart = 0
    }

    fun change(flags: Long, now: Long): Hint {
        val old = previous
        previous = flags
        if (old == null || old == flags) return Hint.NONE
        if (flags and SUSPENDED != 0L) return Hint.CHECK
        if ((old xor flags) and TRANSPORTS != 0L && now >= nextRefresh) {
            // VPNs can briefly report both transports during a single switch.
            nextRefresh = now + 3000
            return Hint.TRANSPORT
        }
        if (flags and VALIDATED == 0L && old and VALIDATED != 0L) return Hint.CHECK
        return Hint.RECOVER
    }

    // A flapping validation bit must not keep cancelling the replacement's
    // handshake. Normal I/O errors and actual default changes bypass this.
    fun restartIfStale(probe: Probe, progress: Long, now: Long): Boolean {
        if (now < nextRestart || !probe.stale(progress)) return false
        nextRestart = now + 7000
        return true
    }

    // A full ring intentionally sleeps between requests. Give it time to
    // refill before calling a socket stale, but leave some audio for recovery.
    class Probe(private val before: Long, depthMs: Long) {
        val delayMs = if (before == 0L) 1800L else (depthMs - 750).coerceIn(900L, 4000L)
        fun stale(progress: Long) = progress == before
    }
}
