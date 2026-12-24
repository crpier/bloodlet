package org.bloodlet.radio

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.*
import android.text.TextUtils
import okhttp3.Call
import kotlin.math.roundToInt

// Warm the list while the player is visible, without opening listener streams.
// Retain at most two small images per station, scoped to this player's account.
@android.annotation.SuppressLint("ViewConstructor") // Requires a bound service.
internal class StationList(context: Context, private val radio: RadioService) : ListView(context) {
    private val stations = radio.directory.stations
    private val server = checkNotNull(radio.server)
    private companion object {
        const val ROWS = 12
        const val IMAGE_BYTES = 2 * 1024 * 1024 / (2 * ROWS)
        const val LEAD = 5 * 48000L
    }
    private class Snapshot(val track: Track?, val next: String?, val expires: Long) {
        var image: Bitmap? = null
        var upcoming: Bitmap? = null
        var retry = 0L
        var attemptedNext = false
        fun reuse(path: String?) = when (path) {
            null -> null
            track?.art -> image
            next -> upcoming
            else -> null
        }
    }
    private val cache = mutableMapOf<String, Snapshot>()
    private val pending = mutableMapOf<String, Call>()
    private var active = false
    private val refresh = Runnable { update() }
    private val release = Runnable { cache.clear() }
    private val Int.dp get() = (this * resources.displayMetrics.density).roundToInt()

    init {
        divider = null
        isVerticalScrollBarEnabled = true
        setPadding(12.dp, 0, 12.dp, 14.dp)
        clipToPadding = false
        setRecyclerListener { (it as? StationRow)?.clearImage() }
        adapter = object : BaseAdapter() {
            override fun getCount() = stations.size
            override fun getItem(position: Int) = stations[position]
            override fun getItemId(position: Int) = position.toLong()
            override fun getView(position: Int, recycled: View?, parent: ViewGroup): View {
                val row = recycled as? StationRow ?: StationRow()
                row.bind(stations[position])
                return row
            }
        }
        setOnScrollListener(object : OnScrollListener {
            override fun onScrollStateChanged(view: AbsListView, state: Int) = Unit
            override fun onScroll(view: AbsListView, first: Int, count: Int, total: Int) {
                if (active) {
                    removeCallbacks(refresh)
                    postOnAnimation(refresh)
                }
            }
        })
    }

    fun setActive(showing: Boolean) {
        active = showing
        if (showing) {
            // Counts only, before any work triggered by the swipe.
            val ready = cache.values.count { it.image != null }
            val bytes = cache.values.sumOf { (it.image?.allocationByteCount ?: 0) +
                (it.upcoming?.allocationByteCount ?: 0) }
            Log.d("BloodletArt", "open ready=$ready rows=${cache.size} bytes=$bytes")
        } else clearRows()
        update()
    }

    override fun onWindowVisibilityChanged(visibility: Int) {
        super.onWindowVisibilityChanged(visibility)
        removeCallbacks(release)
        if (visibility == VISIBLE) update() else {
            stopRequests()
            // Allow a quick app switch without keeping pictures indefinitely.
            postDelayed(release, 30000)
        }
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(release)
        stopRequests()
        cache.clear()
        super.onDetachedFromWindow()
    }

    private fun clearRows() {
        for (i in 0 until childCount) (getChildAt(i) as? StationRow)?.clearImage()
    }

    private fun stopRequests() {
        removeCallbacks(refresh)
        pending.values.forEach { it.cancel() }
        pending.clear()
        clearRows()
    }

    fun update() {
        removeCallbacks(refresh)
        if (!isAttachedToWindow || windowVisibility != VISIBLE || server !== radio.server) return
        val first = firstVisiblePosition.coerceIn(0, (stations.size - ROWS).coerceAtLeast(0))
        val window = stations.subList(first, minOf(stations.size, first + ROWS))
        val ids = window.mapTo(mutableSetOf()) { it.id }
        for (id in pending.keys - ids) pending.remove(id)?.cancel()
        cache.keys.retainAll(ids)
        val now = ticks()
        var wake = Long.MAX_VALUE
        for (station in window) {
            val id = station.id
            // Let the player fetch its own cover first. Never retain a full-size
            // player bitmap in a snapshot or make a second request for it.
            if (station == radio.shown || id in pending) continue
            val item = cache[id]
            if (item == null || item.expires <= now) {
                load(id)
                continue
            }
            wake = minOf(wake, item.expires)
            val art = item.track?.art
            if (art != null && item.image == null && item.retry <= now) {
                picture(id, item, art, false)
                continue
            }
            if (item.retry > now) wake = minOf(wake, item.retry)
            if (item.next != null && item.next != art && !item.attemptedNext) {
                if (item.expires - LEAD <= now) picture(id, item, item.next, true)
                else wake = minOf(wake, item.expires - LEAD)
            }
        }
        if (active) {
            for (i in 0 until childCount) {
                stations.getOrNull(firstVisiblePosition + i)?.let {
                    (getChildAt(i) as? StationRow)?.bind(it)
                }
            }
        }
        // Sleep until the next track boundary, prefetch or retry.
        if (wake != Long.MAX_VALUE) postDelayed(refresh, ((wake - now + 47) / 48).coerceAtLeast(1))
    }

    private fun load(id: String) {
        lateinit var call: Call
        call = server.now(id) { data ->
            if (pending.remove(id, call)) {
                val remaining = data?.let { it.track.end - it.now() } ?: 0L
                val delay = if (remaining > 0) remaining + 4800L else 10 * 48000L
                val item = Snapshot(data?.track, data?.next?.firstOrNull()?.art,
                    ticks() + delay.coerceIn(48000L, 3600 * 48000L))
                item.image = cache[id]?.reuse(item.track?.art)
                cache[id] = item
                update()
            }
        }
        pending[id] = call
    }

    private fun picture(id: String, item: Snapshot, path: String, next: Boolean) {
        lateinit var call: Call
        call = server.cover(path, thumbnail = true) { image ->
            if (pending.remove(id, call)) {
                val small = image?.takeIf { it.allocationByteCount <= IMAGE_BYTES }
                if (next) {
                    item.upcoming = small
                    item.attemptedNext = true
                } else {
                    item.image = small
                    item.retry = if (small == null) ticks() + 30 * 48000L else 0
                }
                update()
            }
        }
        pending[id] = call
    }

    private inner class StationRow : LinearLayout(context) {
        private val cover = Sleeve(context)
        private val text = LinearLayout(context).apply { orientation = VERTICAL }
        private val name = label(18, ink).apply { typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL) }
        private val title = label(14, ink)
        private val artist = label(13, muted)
        private val dot = View(context).apply {
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(coral) }
            contentDescription = context.getString(R.string.playing)
        }
        private val highlight = GradientDrawable().apply { cornerRadius = 18.dp.toFloat(); setColor(0x24ff7967) }
        private fun label(size: Int, color: Int) = TextView(context).apply {
            textSize = size.toFloat()
            setTextColor(color)
            includeFontPadding = false
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        init {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(12.dp, 11.dp, 15.dp, 11.dp)
            addView(cover, 68.dp, 68.dp)
            text.addView(name)
            text.addView(title, LayoutParams(-1, -2).apply { topMargin = 4.dp })
            text.addView(artist, LayoutParams(-1, -2).apply { topMargin = 2.dp })
            addView(text, LayoutParams(0, -2, 1f).apply { leftMargin = 14.dp; rightMargin = 8.dp })
            addView(dot, 9.dp, 9.dp)
        }
        fun clearImage() {
            cover.show(null, null)
            cover.contentDescription = null
        }
        fun bind(station: Station) {
            val selected = station == radio.shown
            val live = if (selected) radio.schedule?.track else null
            val item = cache.get(station.id)
            val track = live ?: item?.track
            val image = if (!active) null else radio.covers[live?.art] ?: item?.reuse(track?.art)
            val bg = if (selected) highlight else null
            if (background !== bg) background = bg
            name.setTextColor(if (selected) coral else ink)
            dot.visibility = if (station == radio.playing) VISIBLE else GONE
            if (name.text != station.name) name.text = station.name
            val song = track?.title.orEmpty()
            val by = track?.artist.orEmpty()
            if (title.text != song) title.text = song
            if (artist.text != by) artist.text = by
            title.visibility = if (song.isEmpty()) GONE else VISIBLE
            artist.visibility = if (by.isEmpty()) GONE else VISIBLE
            cover.show(track, image, station.id)
            val description = if (image == null) null else context.getString(R.string.cover, song)
            if (cover.contentDescription != description) cover.contentDescription = description
        }
    }
}
