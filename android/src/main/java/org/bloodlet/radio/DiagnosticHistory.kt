package org.bloodlet.radio

import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

private val label = Regex("[a-zA-Z][a-zA-Z0-9_]{0,47}")

// Only source-code event/field names and numeric measurements. Never serialize
// exception text, URLs, request objects or arbitrary string values.
internal fun diagnosticLine(wall: Long, elapsed: Long, event: String, attempt: Long,
                            fields: Array<out Pair<String, Long>>): String? {
    if (!label.matches(event) || fields.size > 32 || attempt < 0) return null
    val row = JSONObject().put("wall_ms", wall).put("elapsed_ms", elapsed).put("event", event)
    if (attempt != 0L) row.put("attempt", attempt.toString(16).padStart(16, '0'))
    for ((key, value) in fields) {
        if (!label.matches(key) || key == "attempt" || row.has(key)) return null
        row.put(key, value)
    }
    return "$row\n"
}

// One owner (the diagnostics worker). Segments expire by their FIRST record,
// never by last modification. Rotation bounds early eviction of newer rows.
internal class DiagnosticHistory(private val dir: File, private val limit: Long = 10_000_000,
                                 private val segment: Long = 128_000) {
    private val files = ArrayDeque<File>()
    private var bytes = 0L
    private var loaded = false

    private fun load() {
        if (loaded) return
        if (!dir.mkdirs() && !dir.isDirectory) throw IOException()
        files.clear()
        val existing = dir.listFiles() ?: throw IOException()
        files.addAll(existing.sortedBy { it.name.toLongOrNull() ?: 0L })
        // An interrupted append must not swallow the next complete incident.
        files.lastOrNull()?.let { tail ->
            RandomAccessFile(tail, "rw").use { file ->
                var end = file.length()
                while (end > 0) {
                    file.seek(end - 1)
                    if (file.read() == '\n'.code) break
                    end--
                }
                if (end != file.length()) file.setLength(end)
            }
        }
        bytes = files.sumOf { it.length() }
        loaded = true
    }

    private fun removeFirst() {
        val file = files.first()
        val size = file.length()
        if (!file.delete() && file.exists()) throw IOException()
        files.removeFirst()
        bytes -= size
    }

    fun clear() {
        load()
        while (files.isNotEmpty()) removeFirst()
    }

    fun prune(now: Long, incoming: Long = 0) {
        load()
        // If the device clock rolls back, don't retain future-dated history indefinitely.
        // Tolerate small network time corrections without losing the whole log.
        while ((files.lastOrNull()?.name?.toLongOrNull() ?: 0L) > now + 60_000L) {
            val file = files.last()
            val size = file.length()
            if (!file.delete() && file.exists()) throw IOException()
            files.removeLast()
            bytes -= size
        }
        while (files.isNotEmpty() && (bytes + incoming > limit ||
            (files.first().name.toLongOrNull() ?: 0L) <= now - 7 * 86_400_000L)) removeFirst()
    }

    fun append(now: Long, line: String) {
        val data = line.toByteArray()
        if (data.size > limit) return
        prune(now, data.size.toLong())
        val last = files.lastOrNull()
        val file = if (last == null || last.length() + data.size > segment ||
            now - last.name.toLong() >= 6 * 3_600_000L) {
            File(dir, maxOf(now, last?.name?.toLong() ?: 0L).toString()).also { if (it != last) files.addLast(it) }
        } else last
        try {
            file.appendBytes(data)
            bytes += data.size
        } catch (e: IOException) {
            loaded = false // refresh sizes even after a partial write
            throw e
        }
    }

    private fun scan(now: Long, zip: ZipOutputStream? = null): String {
        prune(now)
        val totals = Totals()
        for (file in files) file.forEachLine { line ->
            val row = try { JSONObject(line) } catch (_: JSONException) { return@forEachLine }
            if (row.optLong("wall_ms") in (now - 7 * 86_400_000L + 1)..now) {
                totals.add(row)
                zip?.write("$line\n".toByteArray())
            }
        }
        return totals.summary()
    }

    fun summary(now: Long) = scan(now)

    fun export(now: Long, build: String): ByteArray {
        val bytes = ByteArrayOutputStream()
        ZipOutputStream(bytes).use { zip ->
            zip.putNextEntry(ZipEntry("events.jsonl"))
            val summary = scan(now, zip)
            zip.putNextEntry(ZipEntry("summary.txt"))
            zip.write("$build\n$summary\n".toByteArray())
        }
        return bytes.toByteArray()
    }
}

private class Totals {
    private var first = Long.MAX_VALUE
    private var last = Long.MIN_VALUE
    private val gaps = IntArray(4)
    private var duration = 0L
    private var longest = 0L
    private var retries = 0
    private var underruns = 0L
    private val requestTimes = mutableListOf<Long>()
    private val recent = ArrayDeque<String>()
    private val date = SimpleDateFormat("MMM d HH:mm:ss", Locale.US)
    private var requests = 0
    private var failures = 0
    private var network = 0
    private var markers = 0
    private var dropped = 0L

    fun add(row: JSONObject) {
        val wall = row.optLong("wall_ms")
        first = minOf(first, wall)
        last = maxOf(last, wall)
        when (row.optString("event")) {
            "gap" -> {
                val ms = row.optLong("duration_ms")
                duration += ms
                longest = maxOf(longest, ms)
                val kind = row.optInt("kind")
                gaps[if (kind in 1..3) kind else 0]++
                val name = when (kind) {
                    1 -> "buffer"
                    2 -> "reconnect"
                    3 -> "writer"
                    else -> "unknown"
                }
                if (recent.size == 5) recent.removeLast()
                recent.addFirst("${date.format(Date(wall))} · $ms ms · $name")
            }
            "retry" -> retries++
            "underrun" -> underruns += row.optLong("count")
            "request" -> {
                requests++
                if (row.has("duration_ms")) requestTimes.add(row.optLong("duration_ms"))
                if (row.optInt("status") != 200) failures++
            }
            "network" -> network++
            "marker" -> markers++
            "dropped" -> dropped += row.optLong("count")
        }
    }

    fun summary(): String {
        if (first > last) return "No events."
        requestTimes.sort()
        return buildString {
            appendLine("${date.format(Date(first))} – ${date.format(Date(last))}")
            appendLine("Gaps: ${gaps.sum()} · ${duration} ms total · ${longest} ms longest")
            appendLine("Buffer: ${gaps[1]} · Reconnect: ${gaps[2]} · Writer: ${gaps[3]}")
            appendLine("Retries: $retries · Device underruns: $underruns")
            appendLine("Requests: $requests · Failed: $failures")
            if (requestTimes.isNotEmpty()) {
                val p95 = requestTimes[(requestTimes.size * 95 - 1) / 100]
                appendLine("Request p95: $p95 ms")
            }
            append("Network events: $network · Markers: $markers")
            if (dropped > 0) append("\nDropped records: $dropped")
            if (recent.isNotEmpty()) append("\n\nRecent gaps")
            for (gap in recent) append("\n$gap")
        }
    }
}
