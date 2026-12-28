package com.habitline.ui

import android.app.TimePickerDialog
import android.content.res.ColorStateList
import android.text.format.DateFormat
import android.widget.LinearLayout
import androidx.core.view.doOnDetach
import androidx.core.view.isVisible
import com.google.android.material.button.MaterialButton
import com.google.android.material.checkbox.MaterialCheckBox
import com.habitline.R
import com.habitline.data.ReminderSettings
import com.habitline.databinding.ScreenReminderBinding
import com.habitline.nativework.ReminderNotifications
import java.time.DayOfWeek
import java.time.LocalTime
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import java.util.Locale

internal fun MainActivity.reminderScreen(): ScreenRenderer {
    val binding = ScreenReminderBinding.inflate(layoutInflater, content, false)
    content.addView(binding.root)
    val draft = requireNotNull(model.reminderDraft)
    val id = requireNotNull(draft.getString("id"))
    val notifications = ReminderNotifications(this)
    val formatter = DateTimeFormatter.ofPattern(if (DateFormat.is24HourFormat(this)) "HH:mm" else "h:mm a")
    val ids = listOf(R.id.monday, R.id.tuesday, R.id.wednesday, R.id.thursday, R.id.friday, R.id.saturday, R.id.sunday)
    val dayChecks = mutableListOf<MaterialCheckBox>()

    fun settingsDraft() = requireNotNull(model.reminderDraft)
    fun times() = requireNotNull(settingsDraft().getString("time")).split(",").map(LocalTime::parse)
    fun updatePermission() {
        val missing = binding.reminderEnabled.isChecked && !notifications.available()
        binding.reminderPermissionCard.isVisible = missing
        binding.reminderPermission.isVisible = missing
        binding.reminderPermissionMessage.isVisible = missing
    }
    refreshReminderPermission = ::updatePermission
    binding.root.doOnDetach { refreshReminderPermission = null }
    binding.reminderPermission.setOnClickListener { enableReminderNotifications() }

    binding.reminderEnabled.isChecked = draft.getBoolean("enabled")
    binding.reminderOptions.isVisible = binding.reminderEnabled.isChecked
    binding.reminderEnabled.setOnCheckedChangeListener { _, checked ->
        model.changeReminder { putBoolean("enabled", checked) }
        binding.reminderOptions.isVisible = checked
        binding.reminderError.isVisible = false
        updatePermission()
    }
    fun updateTimes(values: List<LocalTime>) {
        model.changeReminder { putString("time", values.sorted().joinToString(",")) }
    }
    fun renderTimes() {
        binding.timeRows.removeAllViews()
        val values = times()
        fun pick(old: LocalTime?) {
            val initial = old ?: values.last().plusHours(1)
            TimePickerDialog(this, { _, hour, minute ->
                val selected = LocalTime.of(hour, minute)
                if (selected != old && selected in values) {
                    android.widget.Toast.makeText(this, R.string.duplicate_time, android.widget.Toast.LENGTH_SHORT).show()
                } else {
                    updateTimes(values.filter { it != old } + selected)
                    renderTimes()
                }
            }, initial.hour, initial.minute, DateFormat.is24HourFormat(this)).show()
        }
        values.forEachIndexed { index, slot ->
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
            }
            val label = slot.format(formatter)
            val timeBtn = MaterialButton(this, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                if (index == 0) this.id = R.id.reminder_time
                text = getString(R.string.reminder_time_display, label)
                setAllCaps(false)
                cornerRadius = dp(10)
                minHeight = dp(48)
                strokeColor = ColorStateList.valueOf(getColor(R.color.app_outline_strong))
                backgroundTintList = ColorStateList.valueOf(getColor(R.color.app_surface))
                setTextColor(getColor(R.color.app_text))
                setOnClickListener { pick(slot) }
            }
            row.addView(timeBtn, LinearLayout.LayoutParams(0, -2, 1f).apply {
                if (values.size > 1) marginEnd = row.dp(8)
            })
            if (values.size > 1) {
                val removeBtn = MaterialButton(this, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    text = getString(R.string.remove_time, label)
                    setAllCaps(false)
                    cornerRadius = dp(10)
                    minHeight = dp(48)
                    strokeColor = ColorStateList.valueOf(getColor(R.color.app_error))
                    backgroundTintList = ColorStateList.valueOf(getColor(R.color.app_error_soft))
                    setTextColor(getColor(R.color.app_error))
                    setOnClickListener { updateTimes(values - slot); renderTimes() }
                }
                row.addView(removeBtn, LinearLayout.LayoutParams(-2, -2))
            }
            binding.timeRows.addView(row, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = row.dp(8) })
        }
        binding.addTime.isEnabled = values.size < 10
        binding.addTime.setOnClickListener { pick(null) }
    }
    renderTimes()
    for (weekday in DayOfWeek.values()) {
        val bit = 1 shl (weekday.value % 7)
        val day = MaterialCheckBox(this).apply {
            this.id = ids[weekday.value - 1]
            text = weekday.getDisplayName(TextStyle.FULL, Locale.getDefault())
            minHeight = dp(48)
            isChecked = draft.getInt("days") and bit != 0
            setOnCheckedChangeListener { _, checked ->
                model.changeReminder {
                    val mask = getInt("days")
                    putInt("days", if (checked) mask or bit else mask and bit.inv())
                }
                binding.reminderError.isVisible = false
            }
        }
        dayChecks.add(day)
        binding.reminderDays.addView(day, LinearLayout.LayoutParams(-1, -2))
    }
    binding.saveReminder.setOnClickListener {
        val current = settingsDraft()
        val enabled = current.getBoolean("enabled")
        val days = current.getInt("days")
        if (enabled && days == 0) {
            binding.reminderError.isVisible = true
            return@setOnClickListener
        }
        model.saveReminder(id, if (enabled) ReminderSettings(times(), days) else null)
    }
    updatePermission()
    return { snapshot, _, busy ->
        val habit = snapshot.habits.firstOrNull { it.id == id }
        binding.reminderHabit.text = habit?.name ?: getString(R.string.habit_unavailable)
        val editable = !busy && habit != null
        listOf(binding.reminderEnabled, binding.saveReminder, binding.reminderPermission).forEach { it.isEnabled = editable }
        dayChecks.forEach { it.isEnabled = editable }
    }
}
