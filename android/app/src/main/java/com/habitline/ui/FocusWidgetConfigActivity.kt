package com.habitline.ui

import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.habitline.data.HabitRepository
import com.habitline.nativework.NativeWork
import com.habitline.widget.FocusWidgets
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class FocusWidgetConfigActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setResult(RESULT_CANCELED)
        val id = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
        val kind = FocusWidgets.instances(this)[id]
        if (intent.action != AppWidgetManager.ACTION_APPWIDGET_CONFIGURE || kind == null) { finish(); return }
        lifecycleScope.launch {
            try {
                val repository = HabitRepository(this@FocusWidgetConfigActivity)
                val choices = FocusWidgets.items(kind, repository.widgetSnapshot())
                val dialog = MaterialAlertDialogBuilder(this@FocusWidgetConfigActivity).setTitle("Choose a $kind")
                    .setNegativeButton("Cancel") { _, _ -> finish() }.setOnCancelListener { finish() }
                if (choices.isEmpty()) dialog.setMessage("No eligible items. Open Habitline to add one.")
                else dialog.setItems(choices.map { it.name }.toTypedArray()) { _, index ->
                    val item = choices[index]
                    MaterialAlertDialogBuilder(this@FocusWidgetConfigActivity).setTitle(item.name)
                        .setMessage(item.status).setNegativeButton("Cancel") { _, _ -> finish() }
                        .setOnCancelListener { finish() }.setPositiveButton("Use widget") { _, _ ->
                            saveSelection(repository, id, kind, item.id)
                        }.show()
                }
                dialog.show()
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                finish()
            }
        }
    }

    private fun saveSelection(repository: HabitRepository, id: Int, kind: String, selected: String) {
        lifecycleScope.launch {
            try {
                val context = this@FocusWidgetConfigActivity
                val state = repository.widgetSnapshot()
                if (FocusWidgets.instances(context)[id] != kind || FocusWidgets.items(kind, state).none { it.id == selected }) {
                    return@launch
                }
                val saved = withContext(Dispatchers.IO) {
                    FocusWidgets.preferences(context).edit().putString(id.toString(), selected).commit()
                }
                if (saved) {
                    FocusWidgets.render(context, mapOf(id to kind), state)
                    NativeWork.request(context)
                    setResult(RESULT_OK, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id))
                }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                android.widget.Toast.makeText(this@FocusWidgetConfigActivity, com.habitline.R.string.widget_save_error,
                    android.widget.Toast.LENGTH_LONG).show()
            } finally {
                finish()
            }
        }
    }
}
