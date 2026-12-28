package com.habitline.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.SizeF
import android.view.View
import android.widget.RemoteViews
import com.habitline.R
import com.habitline.data.FrequencyPeriod
import com.habitline.data.HabitDate
import com.habitline.data.HabitDateState
import com.habitline.data.TrackerSnapshot
import com.habitline.data.WidgetMark
import com.habitline.data.habitMonth
import com.habitline.data.scheduledOn
import com.habitline.nativework.NativeIntents
import com.habitline.ui.frequencyLabel
import java.time.DayOfWeek
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import java.util.Locale

internal enum class IndividualWidgetSize { MINIMAL, COMPACT, MONTH }

internal fun individualWidgetSize(width: Float, height: Float): IndividualWidgetSize = when {
    width >= 165f && height >= 170f -> IndividualWidgetSize.MONTH
    width >= 148f || height >= 120f -> IndividualWidgetSize.COMPACT
    else -> IndividualWidgetSize.MINIMAL
}

internal class IndividualHabitViews(private val context: Context) {
    fun render(id: Int, selected: String?, state: TrackerSnapshot?, config: PendingIntent): RemoteViews {
        val options = AppWidgetManager.getInstance(context).getAppWidgetOptions(id)
        if (Build.VERSION.SDK_INT >= 31) {
            @Suppress("DEPRECATION")
            val sizes = if (Build.VERSION.SDK_INT >= 33) {
                options.getParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES, SizeF::class.java)
            } else {
                options.getParcelableArrayList<SizeF>(AppWidgetManager.OPTION_APPWIDGET_SIZES)
            }
            if (!sizes.isNullOrEmpty() && sizes.size <= 16) {
                val views = sizes.distinct().associateWith {
                    views(id, selected, state, config, individualWidgetSize(it.width, it.height), it.width >= 1f && it.width < 96f)
                }
                return RemoteViews(views)
            }
        }
        val minWidth = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)
        val minHeight = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT)
        val maxWidth = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, minWidth)
        val maxHeight = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, minHeight)
        val portrait = individualWidgetSize(minWidth.toFloat(), maxHeight.toFloat())
        val landscape = individualWidgetSize(maxWidth.toFloat(), minHeight.toFloat())
        val portraitNarrow = minWidth in 1 until 96
        val landscapeNarrow = maxWidth in 1 until 96
        val portraitViews = views(id, selected, state, config, portrait, portraitNarrow)
        return if (portrait == landscape && portraitNarrow == landscapeNarrow) portraitViews
        else RemoteViews(views(id, selected, state, config, landscape, landscapeNarrow), portraitViews)
    }

    internal fun views(
        id: Int, selected: String?, state: TrackerSnapshot?, config: PendingIntent,
        size: IndividualWidgetSize, narrow: Boolean = false
    ): RemoteViews {
        val habit = state?.habits?.firstOrNull { it.id == selected && state.latestSchedule(it.id)?.archived == false }
        val layout = when {
            size == IndividualWidgetSize.MONTH -> R.layout.widget_individual_month
            narrow -> R.layout.widget_individual_narrow
            else -> R.layout.widget_individual_summary
        }
        val views = RemoteViews(context.packageName, layout)
        views.setOnClickPendingIntent(R.id.individual_root, config)
        views.setOnClickPendingIntent(R.id.individual_settings, config)
        views.setTextViewText(R.id.focus_name, habit?.name ?: context.getString(R.string.widget_select_habit))
        if (habit == null) return views

        val month = state.habitMonth(habit.id)
        val progress = state.frequencyProgress(habit.id)
        val locale = Locale.getDefault()
        val monthLabel = month.month.format(DateTimeFormatter.ofPattern(if (narrow) "MMM yyyy" else "LLLL yyyy", locale))
        val fullStatus = when {
            progress != null -> context.frequencyLabel(progress)
            month.scheduled > 0 -> context.getString(R.string.widget_month_scheduled_count, month.completedScheduled, month.scheduled)
            else -> context.getString(R.string.widget_month_count, month.completed)
        }
        val status = when {
            narrow && progress != null -> context.getString(R.string.widget_count_fraction, progress.completed, progress.target.count)
            narrow -> context.getString(R.string.widget_marked_count, month.completed)
            size == IndividualWidgetSize.MINIMAL && progress != null -> context.getString(
                R.string.widget_period_short, progress.completed, progress.target.count,
                context.getString(if (progress.target.period == FrequencyPeriod.WEEK) R.string.widget_week_short else R.string.widget_month_short)
            )
            size == IndividualWidgetSize.MINIMAL -> context.getString(R.string.widget_marked_count, month.completed)
            else -> fullStatus
        }
        views.setTextViewText(R.id.individual_status, status)
        views.setContentDescription(R.id.individual_status, fullStatus)
        val done = state.isDone(habit.id)
        val eligible = state.schedule(habit.id).scheduledOn(state.today)
        val open = NativeIntents.habit(context, habit.id)
        val completion = if (!eligible || done) null else {
            val mark = WidgetMark(id, habit.id, habit.id, state.today, true, individual = true)
            val intent = Intent(context, ToggleCompletionReceiver::class.java)
                .setAction(ToggleCompletionReceiver.ACTION).setData(NativeIntents.widgetUri(mark))
            PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE)
        }
        views.setOnClickPendingIntent(R.id.individual_root, open)
        if (size == IndividualWidgetSize.MONTH) {
            views.setTextViewText(R.id.focus_details, monthLabel)
            views.removeAllViews(R.id.individual_calendar)
            appendRow(views, DayOfWeek.values().map { weekday ->
                cell(weekday.getDisplayName(TextStyle.NARROW, locale), weekday.getDisplayName(TextStyle.FULL, locale))
            })
            for (week in month.cells.chunked(7)) {
                appendRow(views, week.map { date ->
                    calendarCell(date, if (date?.today == true) completion else null)
                })
            }
        } else {
            views.setViewVisibility(R.id.individual_settings, View.GONE)
            // The name keeps the chooser accessible on launchers without a reconfigure menu.
            views.setContentDescription(R.id.focus_name, context.getString(R.string.widget_reconfigure_habit, habit.name))
            views.setOnClickPendingIntent(R.id.focus_name, config)
            views.setTextViewText(R.id.focus_details, monthLabel)
            views.setViewVisibility(R.id.focus_details, if (size == IndividualWidgetSize.COMPACT) View.VISIBLE else View.GONE)
            views.setImageViewResource(R.id.individual_check, if (done) R.drawable.ic_check_filled else R.drawable.ic_check_outline)
            views.setViewVisibility(R.id.individual_check, if (eligible || done) View.VISIBLE else View.GONE)
            views.setContentDescription(R.id.individual_check,
                context.getString(if (done) R.string.widget_today_done else R.string.widget_today_mark))
            views.setOnClickPendingIntent(R.id.individual_check, completion)
        }
        return views
    }

    private fun appendRow(parent: RemoteViews, cells: List<RemoteViews>) {
        val row = RemoteViews(context.packageName, R.layout.widget_calendar_row)
        cells.forEach { row.addView(R.id.individual_week, it) }
        parent.addView(R.id.individual_calendar, row)
    }

    private fun cell(label: String, description: String) =
        RemoteViews(context.packageName, R.layout.widget_calendar_cell).apply {
            setTextViewText(R.id.individual_date, label)
            setContentDescription(R.id.individual_date, description)
        }

    private fun calendarCell(date: HabitDate?, action: PendingIntent?): RemoteViews {
        if (date == null) return cell("", "")
        val (color, label) = when (date.state) {
            HabitDateState.COMPLETED -> R.color.calendar_done_text to R.string.widget_calendar_completed
            HabitDateState.SCHEDULED -> R.color.calendar_missed_text to R.string.widget_calendar_pending
            HabitDateState.OFF -> R.color.app_subtle to R.string.widget_calendar_off
            HabitDateState.FLEXIBLE -> R.color.app_text to R.string.widget_calendar_flexible
            HabitDateState.FUTURE -> R.color.app_muted to R.string.widget_calendar_future
        }
        val formatted = date.date.format(DateTimeFormatter.ofLocalizedDate(java.time.format.FormatStyle.FULL))
        val name = if (date.today) context.getString(R.string.widget_calendar_today, formatted) else formatted
        return cell(date.date.dayOfMonth.toString(), context.getString(R.string.widget_calendar_date, name, context.getString(label))).apply {
            setTextColor(R.id.individual_date, context.getColor(color))
            if (date.state == HabitDateState.COMPLETED) {
                setInt(R.id.individual_date, "setBackgroundResource", R.drawable.widget_calendar_done)
            }
            if (date.today) {
                val background = if (date.state == HabitDateState.COMPLETED) R.drawable.widget_calendar_today_done
                    else R.drawable.widget_calendar_today
                setInt(R.id.individual_date, "setBackgroundResource", background)
                setOnClickPendingIntent(R.id.individual_date, action)
            }
        }
    }
}
