package com.habitline.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.RemoteViews
import com.habitline.R
import com.habitline.data.TargetProgressCalculator
import com.habitline.data.TrackerSnapshot
import com.habitline.data.scheduledOn
import com.habitline.data.versionOn
import com.habitline.nativework.NativeIntents
import com.habitline.nativework.NativeWork
import com.habitline.nativework.persistNative
import com.habitline.ui.activeTarget
import com.habitline.ui.FocusWidgetConfigActivity

open class FocusProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) =
        persistNative { NativeWork.request(context) }
    override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) =
        persistNative { NativeWork.request(context) }
    override fun onRestored(context: Context, oldIds: IntArray, newIds: IntArray) {
        val prefs = FocusWidgets.preferences(context)
        val saved = oldIds.map { prefs.getString(it.toString(), null) }
        val edit = prefs.edit()
        oldIds.forEach { edit.remove(it.toString()) }
        newIds.forEachIndexed { index, id -> saved.getOrNull(index)?.let { edit.putString(id.toString(), it) } }
        edit.apply()
        persistNative { NativeWork.request(context) }
    }
    override fun onDeleted(context: Context, ids: IntArray) {
        val edit = FocusWidgets.preferences(context).edit()
        ids.forEach { edit.remove(it.toString()) }
        edit.apply()
        persistNative { NativeWork.request(context) }
    }
}

class SingleHabitWidget : FocusProvider()
class ActiveGoalWidget : FocusProvider()
class ActiveChallengeWidget : FocusProvider()

internal data class FocusItem(val id: String, val name: String, val status: String, val details: String, val percent: Int)

internal object FocusWidgets {
    private val providers = mapOf("habit" to SingleHabitWidget::class.java, "goal" to ActiveGoalWidget::class.java,
        "challenge" to ActiveChallengeWidget::class.java)
    fun preferences(context: Context) = context.getSharedPreferences("launcher-selections", Context.MODE_PRIVATE)
    fun instances(context: Context): Map<Int, String> {
        val manager = AppWidgetManager.getInstance(context)
        return buildMap {
            for ((kind, provider) in providers) {
                for (id in manager.getAppWidgetIds(ComponentName(context, provider))) put(id, kind)
            }
        }
    }

    fun items(kind: String, state: TrackerSnapshot): List<FocusItem> {
        val day = state.today.toString()
        val calculator = TargetProgressCalculator(state)
        return when (kind) {
            "habit" -> state.habits.filter { state.latestSchedule(it.id)?.archived == false }.map { habit ->
                val completed = state.isDone(habit.id)
                val scheduled = state.schedule(habit.id).scheduledOn(state.today)
                val frequency = state.frequencyProgress(habit.id)
                val status = when {
                    completed -> "Completed today"
                    frequency != null -> if (frequency.achieved) "Target achieved" else "${frequency.remaining} remaining"
                    scheduled -> "Due today"
                    else -> "Off schedule today"
                }
                val target = habit.versionOn(day)?.label
                FocusItem(habit.id, habit.name, listOfNotNull(status, target).joinToString(" · "),
                    frequency?.let { "${it.completed} of ${it.target.count}" } ?: "Streak · ${state.streak(habit.id)} days",
                    frequency?.percent ?: if (completed) 100 else 0)
            }
            "goal" -> state.progress.goals.mapNotNull { goal ->
                val progress = calculator.goal(goal)
                if (!activeTarget(goal.startDate, goal.targetDate, goal.archivedOn, progress.complete, day)) null else
                    FocusItem(goal.id, goal.title, "${progress.value} of ${goal.target} · Active",
                        listOf(goal.startDate + " – " + (goal.targetDate ?: "ongoing"), goal.description).filter(String::isNotBlank).joinToString("\n"), progress.percent)
            }
            "challenge" -> state.progress.challenges.mapNotNull { challenge ->
                val progress = calculator.challenge(challenge)
                if (!activeTarget(challenge.startDate, challenge.endDate, challenge.archivedOn, progress.complete, day)) null else
                    FocusItem(challenge.id, challenge.title, "${progress.value} of ${challenge.target} · Ongoing",
                        "${challenge.startDate} – ${challenge.endDate}", progress.percent)
            }
            else -> emptyList()
        }
    }

    fun render(context: Context, instances: Map<Int,String>, state: TrackerSnapshot?) {
        val manager = AppWidgetManager.getInstance(context)
        val choices = instances.values.distinct().associateWith { kind -> state?.let { items(kind, it).associateBy(FocusItem::id) }.orEmpty() }
        for ((id, kind) in instances) {
            val selected = preferences(context).getString(id.toString(), null)
            val item = selected?.let { choices.getValue(kind)[it] }
            val config = Intent(context, FocusWidgetConfigActivity::class.java)
                .setAction(AppWidgetManager.ACTION_APPWIDGET_CONFIGURE)
                .setData(Uri.Builder().scheme("habitline").authority("configure-focus").appendPath(id.toString()).build())
                .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id)
            val choose = PendingIntent.getActivity(context, 0, config, PendingIntent.FLAG_IMMUTABLE)
            if (kind == "habit") {
                manager.updateAppWidget(id, IndividualHabitViews(context).render(id, selected, state, choose))
                continue
            }
            val views = RemoteViews(context.packageName, R.layout.widget_focus)
            views.setTextViewText(R.id.focus_kind, "Habitline · " + kind.replaceFirstChar { it.uppercase() })
            views.setTextViewText(R.id.focus_name, item?.name ?: if (state == null) "Data unavailable" else "Select a $kind")
            views.setTextViewText(R.id.focus_status, item?.status ?: if (selected == null) "Tap to configure" else "Selection unavailable")
            views.setTextViewText(R.id.focus_details, item?.details)
            val tall = manager.getAppWidgetOptions(id).getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT) >= 140
            views.setViewVisibility(R.id.focus_details, if (item != null && tall) View.VISIBLE else View.GONE)
            views.setViewVisibility(R.id.focus_progress, if (item == null) View.GONE else View.VISIBLE)
            views.setProgressBar(R.id.focus_progress, 100, item?.percent ?: 0, false)
            views.setOnClickPendingIntent(R.id.focus_kind, choose)
            val open = if (item == null) choose else NativeIntents.target(context, kind, item.id)
            views.setOnClickPendingIntent(R.id.focus_root, open)
            manager.updateAppWidget(id, views)
        }
    }
}
