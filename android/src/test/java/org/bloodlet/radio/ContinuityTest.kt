package org.bloodlet.radio

import org.junit.Assert.*
import org.junit.Test

class ContinuityTest {
    private val gaps = mutableListOf<Pair<Long, Long>>()
    private val playback = Continuity { ms, kind -> gaps.add(ms to kind) }

    @Test fun startupAndStationChangesAreNotGaps() {
        playback.sample(0, 4800, 0, 0, 0)
        playback.retire(5000, true)
        playback.sample(6000, 4800, 480, 0, 0)
        playback.retire(6100, false)
        playback.sample(30000, 4800, 480, 0, 0)
        assertTrue(gaps.isEmpty())
    }

    @Test fun missingAudioAndRepeatedRetriesDoNotDoubleCount() {
        playback.sample(1000, 48000, 48000, 0, 0)
        playback.sample(2000, 96000, 48000, 48000, 48000)
        playback.sample(4100, 196800, 52800, 144000, 0)
        playback.sample(5100, 244800, 52800, 192000, 48000)
        playback.retire(5100, true)
        playback.retire(12000, true)
        playback.sample(20000, 480, 0, 0, 0)
        playback.sample(24100, 9600, 480, 0, 0)
        assertEquals(listOf(3000L to 1L, 20000L to 2L), gaps)
    }

    @Test fun stalledCursorAndCancelledHandoff() {
        playback.sample(200, 480, 480, 0, 0)
        playback.sample(700, 480, 480, 0, 0)
        playback.retire(800, true)
        playback.sample(3200, 480, 480, 0, 0)
        playback.retire(3300, true)
        playback.retire(4000, false)
        playback.sample(14000, 480, 480, 0, 0)
        assertEquals(listOf(3000L to 3L), gaps)
    }
}
