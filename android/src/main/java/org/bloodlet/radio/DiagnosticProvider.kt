package org.bloodlet.radio

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.MatrixCursor
import android.net.Uri
import android.os.Handler
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.OpenableColumns
import java.io.FileNotFoundException
import java.io.IOException
import java.util.UUID

// A grant is for a snapshot, never a path to the live history. The ZIP exists
// only in memory and expires even if the share sheet never selects a recipient.
internal class DiagnosticProvider : ContentProvider() {
    companion object {
        private const val TTL = 600_000L
        private class Report(val uri: Uri, val data: ByteArray, val expires: Long)
        @Volatile private var current: Report? = null

        fun clear() { current = null }

        fun publish(context: Context, data: ByteArray, handler: Handler): Uri {
            val uri = Uri.parse("content://${context.packageName}.diagnostics/${UUID.randomUUID()}/bloodlet.zip")
            current = Report(uri, data, SystemClock.elapsedRealtime() + TTL)
            handler.postDelayed({ if (current?.uri == uri) clear() }, TTL)
            return uri
        }
    }

    private fun snapshot(uri: Uri) = current?.takeIf {
        it.uri == uri && SystemClock.elapsedRealtime() < it.expires
    }?.data

    override fun onCreate() = true
    override fun getType(uri: Uri) = if (snapshot(uri) == null) null else "application/zip"
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
                       args: Array<out String>?, order: String?): MatrixCursor? {
        val data = snapshot(uri) ?: return null
        val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        return MatrixCursor(columns).apply {
            val row = newRow()
            for (column in columns) row.add(when (column) {
                OpenableColumns.DISPLAY_NAME -> "bloodlet.zip"
                OpenableColumns.SIZE -> data.size
                else -> null
            })
        }
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException()
        val data = snapshot(uri) ?: throw FileNotFoundException()
        return openPipeHelper(uri, "application/zip", null, data) { pipe, _, _, _, bytes ->
            try {
                ParcelFileDescriptor.AutoCloseOutputStream(pipe).use { it.write(bytes) }
            } catch (_: IOException) { /* recipient cancelled */ }
        }
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?) = 0
    override fun delete(uri: Uri, selection: String?, args: Array<out String>?) = 0
}
