package org.bloodlet.radio

import android.app.Activity
import android.app.AlertDialog
import android.view.View
import android.widget.*
import kotlin.math.roundToInt

// Keep the entry outside BloodView so it doesn't cover a form field or steal
// a player gesture. Account and the disconnected forms use this same footer.
internal class DiagnosticsDialog(private val activity: Activity) {
    private var dialog: AlertDialog? = null
    private var prompt: AlertDialog? = null

    fun withEntry(form: View) = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        addView(form, LinearLayout.LayoutParams(-1, 0, 1f))
        addView(button("Diagnostics") { open() })
    }

    private fun button(label: String, action: () -> Unit) = Button(activity).apply {
        isAllCaps = false
        text = label
        setOnClickListener { action() }
    }

    fun dismiss() {
        prompt?.dismiss()
        dialog?.dismiss()
    }

    private fun open() {
        if (dialog != null) return
        Diagnostics.init(activity.applicationContext)
        val summary = TextView(activity).apply { text = "Loading history…" }
        fun refresh() = Diagnostics.summary { text ->
            if (summary.isAttachedToWindow) summary.text = text
        }
        val mark = button("Mark a playback issue") {
            // Stable marker IDs in the export: 1 stopped, 2 skipped,
            // 3 stuttered, 4 distorted, 5 other. No free text or audio.
            val kinds = arrayOf("Stopped", "Skipped", "Stuttered", "Distorted", "Other")
            prompt = AlertDialog.Builder(activity)
                .setTitle("What did you hear?")
                .setItems(kinds) { _, index ->
                    Diagnostics.record("marker", 0L, "kind" to index + 1L)
                    refresh()
                }
                .setNegativeButton(android.R.string.cancel, null)
                .show()
        }
        mark.isEnabled = Diagnostics.enabled
        val toggle = Switch(activity).apply {
            text = "Record diagnostics"
            isChecked = Diagnostics.enabled
            setOnCheckedChangeListener { _, checked ->
                Diagnostics.setEnabled(checked)
                mark.isEnabled = Diagnostics.enabled
                refresh()
            }
        }
        val share = button("Export diagnostics") { Diagnostics.share(activity) }
        val clear = button("Clear history") {
            prompt = AlertDialog.Builder(activity)
                .setTitle("Clear diagnostic history?")
                .setMessage("Delete all local playback events and markers? This won’t change recording settings or delete copies you’ve shared.")
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton("Delete") { _, _ ->
                    Diagnostics.clear { success ->
                        if (success) refresh()
                        else Toast.makeText(activity.applicationContext, "Couldn’t clear history", Toast.LENGTH_LONG).show()
                    }
                }.show()
        }
        val content = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            val pad = (24 * resources.displayMetrics.density).roundToInt()
            setPadding(pad, pad / 2, pad, pad / 2)
            toggle.minimumHeight = pad * 2
            addView(toggle)
            addView(mark)
            summary.setPadding(0, pad / 2, 0, pad / 2)
            addView(summary)
            addView(share)
            addView(clear)
            addView(TextView(activity).apply {
                text = "Playback events stay on this device for up to 7 days (10 MB). No audio is saved. Turning recording off keeps existing history. Export opens Android’s share menu."
            })
        }
        dialog = AlertDialog.Builder(activity)
            .setTitle("Playback diagnostics")
            .setView(ScrollView(activity).apply { addView(content) })
            .setPositiveButton("Done", null)
            .setOnDismissListener { dialog = null; prompt = null }
            .show()
        refresh()
    }
}
