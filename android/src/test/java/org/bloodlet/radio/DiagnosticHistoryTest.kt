package org.bloodlet.radio

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.zip.ZipInputStream

class DiagnosticHistoryTest {
    @get:Rule val folder = TemporaryFolder()
    private val now = 1_800_000_000_000L
    private val week = 7 * 86_400_000L

    private fun line(event: String, vararg fields: Pair<String, Long>) =
        checkNotNull(diagnosticLine(now, 123, event, 42, fields))

    @Test fun onlyNumericFieldsAndFixedWidthAttempt() {
        val row = JSONObject(line("health", "queued_ms" to 305L))
        assertEquals("000000000000002a", row.getString("attempt"))
        assertEquals(305L, row.getLong("queued_ms"))
        assertFalse(JSONObject(diagnosticLine(now, 4, "network", 0, emptyArray())!!).has("attempt"))
        assertNull(diagnosticLine(now, 4, "https://example.test/", 0, emptyArray()))
        for (key in listOf("attempt", "event", "wall_ms", "elapsed_ms", "bad\nname")) {
            assertNull(diagnosticLine(now, 4, "health", 1, arrayOf(key to 42L)))
        }
    }

    @Test fun survivesRestartExpiresAndClears() {
        val dir = folder.newFolder()
        DiagnosticHistory(dir).append(now, line("marker"))
        val history = DiagnosticHistory(dir)
        assertTrue(history.summary(now + week - 1).contains("Markers: 1"))
        assertEquals("No events.", history.summary(now + week))
        assertEquals(0, dir.listFiles()!!.size)
        history.append(now, line("marker"))
        history.clear()
        assertEquals("No events.", DiagnosticHistory(dir).summary(now))
    }

    @Test fun rotatesBeforeExceedingBudget() {
        val dir = folder.newFolder()
        val marker = line("marker")
        val limit = marker.length.toLong() * 3
        val history = DiagnosticHistory(dir, limit, marker.length.toLong())
        repeat(30) {
            history.append(now + it, marker)
            assertTrue(dir.listFiles()!!.sumOf { f -> f.length() } <= limit)
        }
        assertTrue(history.summary(now + 30).contains("Markers: 3"))
        assertEquals((now + 27).toString(), dir.listFiles()!!.minOf { it.name })
    }

    @Test fun mostRecentFiveAndNearestRankP95() {
        val history = DiagnosticHistory(folder.newFolder())
        for (i in 1L..20L) {
            history.append(now, line("request", "duration_ms" to i, "status" to 200L))
            history.append(now, line("gap", "kind" to 3L, "duration_ms" to i))
        }
        val text = history.summary(now)
        assertTrue(text.contains("Request p95: 19 ms"))
        val recent = text.substringAfter("Recent gaps\n").lines()
        assertEquals(5, recent.size)
        assertTrue(recent.first().endsWith("20 ms · writer"))
        assertTrue(recent.last().endsWith("16 ms · writer"))
    }

    @Test fun exportMatchesSummaryAndSkipsTornTail() {
        val dir = folder.newFolder()
        val history = DiagnosticHistory(dir)
        val events = listOf(line("gap", "kind" to 1L, "duration_ms" to 3000L),
            line("gap", "kind" to 2L, "duration_ms" to 20000L), line("retry"),
            line("network"), line("underrun", "count" to 4L), line("marker"),
            line("request", "status" to 200L), line("request", "status" to 503L))
        events.forEach { history.append(now, it) }
        dir.listFiles()!!.single().appendText("{\"event\":")
        val summary = history.summary(now)
        listOf("Gaps: 2", "23000 ms total", "20000 ms longest", "Retries: 1", "underruns: 4",
            "Requests: 2", "Failed: 1", "Markers: 1").forEach { assertTrue(summary.contains(it)) }
        ZipInputStream(history.export(now, "synthetic").inputStream()).use { input ->
            assertEquals("events.jsonl", input.nextEntry.name)
            assertEquals(events.joinToString(""), input.readBytes().decodeToString())
            assertEquals("summary.txt", input.nextEntry.name)
            assertEquals("synthetic\n$summary\n", input.readBytes().decodeToString())
            assertNull(input.nextEntry)
        }
        val restarted = DiagnosticHistory(dir)
        restarted.append(now, line("marker"))
        assertTrue(restarted.summary(now).contains("Markers: 2"))
    }
}
