package com.habitline.ui

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.lifecycleScope
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.habitline.R
import com.habitline.backup.BACKUP_MIME
import com.habitline.backup.BackupPreview
import com.habitline.backup.BackupStore
import com.habitline.backup.digest
import com.habitline.backup.readBackup
import com.habitline.data.TrackerDatabase
import com.habitline.nativework.NativeWork
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

internal class BackupFiles(private val activity: MainActivity) {
    private val store by lazy {
        BackupStore(TrackerDatabase.open(activity), File(activity.noBackupFilesDir, "tracker-recovery"))
    }
    private var running = false
    private val save = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) result.data?.data?.let { uri -> run { export(uri, false) } }
    }
    private val saveRecovery = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) result.data?.data?.let { uri -> run { export(uri, true) } }
    }
    private val open = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK) result.data?.data?.let { uri -> run { showPreview(read(uri)) } }
    }

    fun chooseExport() = save.launch(document(Intent.ACTION_CREATE_DOCUMENT, BACKUP_MIME)
        .putExtra(Intent.EXTRA_TITLE, "habitline-backup.habitline"))

    fun chooseRecovery() = saveRecovery.launch(document(Intent.ACTION_CREATE_DOCUMENT, BACKUP_MIME)
        .putExtra(Intent.EXTRA_TITLE, "habitline-recovery.habitline"))

    fun chooseImport() = open.launch(document(Intent.ACTION_OPEN_DOCUMENT, "*/*"))

    private fun document(action: String, mime: String) = Intent(action)
        .addCategory(Intent.CATEGORY_OPENABLE)
        .setType(mime)
        .putExtra(Intent.EXTRA_LOCAL_ONLY, true)

    private fun run(action: suspend () -> Unit) {
        if (running) return
        running = true
        activity.lifecycleScope.launch {
            try { action() }
            catch (error: Exception) {
                if (error is CancellationException) throw error
                Toast.makeText(activity, activity.getString(R.string.backup_failed, error.message.orEmpty()), Toast.LENGTH_LONG).show()
            } finally { running = false }
        }
    }

    private suspend fun read(uri: Uri): ByteArray = withContext(Dispatchers.IO) {
        require(uri.scheme == "content") { activity.getString(R.string.backup_local_document) }
        checkNotNull(activity.contentResolver.openInputStream(uri)).use(::readBackup)
    }

    private suspend fun export(uri: Uri, recovery: Boolean) {
        require(uri.scheme == "content") { activity.getString(R.string.backup_local_document) }
        val bytes = if (recovery) store.recovery() else store.export()
        withContext(Dispatchers.IO) {
            checkNotNull(activity.contentResolver.openOutputStream(uri, "w")).use { it.write(bytes) }
            val written = read(uri)
            check(digest(written) == digest(bytes)) { activity.getString(R.string.backup_export_unverified) }
        }
        Toast.makeText(activity, R.string.backup_exported, Toast.LENGTH_LONG).show()
    }

    private suspend fun showPreview(bytes: ByteArray) {
        val preview = store.preview(bytes)
        val labels = listOf(R.string.backup_habits, R.string.backup_completions, R.string.backup_links, R.string.backup_goals,
            R.string.backup_challenges, R.string.backup_xp, R.string.backup_milestones, R.string.backup_deletions)

        val container = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            val pad = activity.dpPx(18)
            setPadding(pad, activity.dpPx(10), pad, activity.dpPx(6))
        }

        val (originCard, originInner) = activity.makeCard(elevated = true, radiusDp = 14, paddingDp = 12)
        originInner.addView(TextView(activity).apply {
            text = activity.getString(R.string.backup_origin, preview.source, preview.exportedAt)
            setTextAppearance(R.style.Habitline_Body)
        })
        container.addView(originCard, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.dpPx(10) })

        val countPairs = preview.counts.values.zip(labels).chunked(2)
        for (pair in countPairs) {
            val row = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
            for ((index, entry) in pair.withIndex()) {
                val tile = activity.makeStatTile(activity.getString(entry.second), entry.first.toString())
                row.addView(tile, LinearLayout.LayoutParams(0, -2, 1f).apply {
                    if (index == 0) marginEnd = activity.dpPx(6)
                })
            }
            container.addView(row, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = activity.dpPx(6) })
        }

        val (summaryCard, summaryInner) = activity.makeCard(elevated = true, radiusDp = 14, paddingDp = 12)
        summaryInner.addView(TextView(activity).apply {
            text = activity.getString(R.string.backup_summary, preview.additions, preview.matches, preview.conflictCount, preview.removals)
            setTextAppearance(R.style.Habitline_Body)
            fontFeatureSettings = "tnum"
        })
        summaryInner.addView(TextView(activity).apply {
            text = activity.getString(R.string.backup_exclusions)
            setTextAppearance(R.style.Habitline_Caption)
            setPadding(0, activity.dpPx(6), 0, 0)
        })
        container.addView(summaryCard, LinearLayout.LayoutParams(-1, -2).apply {
            topMargin = activity.dpPx(4)
            bottomMargin = activity.dpPx(8)
        })

        val warnings = buildList {
            if (preview.protectedRemovals > 0) add(activity.getString(R.string.backup_protected))
            if (preview.conflicts.isNotEmpty()) add(preview.conflicts.take(8).joinToString(", "))
            addAll(preview.blocked)
            preview.mergeIssue?.let { add(activity.getString(R.string.backup_merge_issue, it)) }
        }
        if (warnings.isNotEmpty()) {
            val (warnCard, warnInner) = activity.makeCard(accent = true, radiusDp = 14, paddingDp = 12)
            warnInner.addView(TextView(activity).apply {
                text = warnings.joinToString("\n\n")
                setTextAppearance(R.style.Habitline_Caption)
                setTextColor(activity.getColor(R.color.app_text))
            })
            container.addView(warnCard, LinearLayout.LayoutParams(-1, -2))
        }

        val scroll = ScrollView(activity).apply { addView(container) }
        val dialog = MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.backup_preview)
            .setView(scroll)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.backup_merge) { _, _ -> apply(bytes, preview, false) }
            .setNeutralButton(R.string.backup_replace) { _, _ ->
                MaterialAlertDialogBuilder(activity)
                    .setTitle(R.string.backup_replace)
                    .setMessage(R.string.backup_replace_warning)
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(R.string.backup_confirm_replace) { _, _ -> apply(bytes, preview, true) }
                    .show()
            }.show()
        dialog.getButton(android.content.DialogInterface.BUTTON_POSITIVE).isEnabled = preview.canMerge
        dialog.getButton(android.content.DialogInterface.BUTTON_NEUTRAL).isEnabled = preview.canReplace
    }

    private fun apply(bytes: ByteArray, preview: BackupPreview, replace: Boolean) = run {
        val applied = store.apply(bytes, preview, replace)
        runCatching { NativeWork.request(activity, replan = true) }
        val message = if (replace) activity.getString(R.string.backup_replaced)
        else activity.resources.getQuantityString(R.plurals.backup_imported, applied, applied)
        Toast.makeText(activity, message, Toast.LENGTH_LONG).show()
    }
}
