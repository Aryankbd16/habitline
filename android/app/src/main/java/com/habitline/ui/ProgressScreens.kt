package com.habitline.ui

import android.content.res.ColorStateList
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.doOnDetach
import androidx.lifecycle.lifecycleScope
import com.google.android.material.button.MaterialButton
import com.google.android.material.card.MaterialCardView
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.progressindicator.CircularProgressIndicator
import com.google.android.material.tabs.TabLayout
import com.habitline.R
import com.habitline.data.AnalyticsComparison
import com.habitline.data.AnalyticsPeriod
import com.habitline.data.AnalyticsTotals
import com.habitline.data.ChallengeMode
import com.habitline.data.InsightKind
import com.habitline.data.LocalHabit
import com.habitline.data.ProgressAnalytics
import com.habitline.data.ProgressInsight
import com.habitline.data.ReportPeriod
import com.habitline.data.STREAK_TARGETS
import com.habitline.data.TRACKED_COMPLETION_TARGETS
import com.habitline.data.TargetProgress
import com.habitline.data.TargetProgressCalculator
import com.habitline.data.TrackerSnapshot
import com.habitline.data.levelFor
import com.habitline.data.trackedCompletions
import com.habitline.data.xp
import com.habitline.databinding.ScreenProgressBinding
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.NumberFormat
import java.time.LocalDate
import kotlin.math.abs
import kotlin.math.roundToInt

internal fun MainActivity.progressScreen(): ScreenRenderer {
    val screen = ProgressScreen(this, ScreenProgressBinding.inflate(layoutInflater, content, false))
    content.addView(screen.binding.root)
    return { snapshot, _, busy -> screen.render(snapshot, busy) }
}

private class ProgressScreen(private val activity: MainActivity, val binding: ScreenProgressBinding) {
    private val model = activity.model
    private val content get() = binding.progressContent
    private var snapshot: TrackerSnapshot? = null
    private var busy = false
    private var analyticsJob: Job? = null

    init {
        val labels = listOf(R.string.analytics, R.string.goals, R.string.rewards, R.string.challenges)
        for (label in labels) binding.progressTabs.addTab(binding.progressTabs.newTab().setText(label))
        binding.progressTabs.getTabAt(model.progressPanel.ordinal)?.select()
        binding.progressTabs.addOnTabSelectedListener(object : TabLayout.OnTabSelectedListener {
            override fun onTabSelected(tab: TabLayout.Tab) {
                model.progressPanel = ProgressPanel.entries[tab.position]
                redraw(resetScroll = true)
            }
            override fun onTabUnselected(tab: TabLayout.Tab) = Unit
            override fun onTabReselected(tab: TabLayout.Tab) = Unit
        })
        binding.root.doOnDetach { analyticsJob?.cancel() }
    }

    fun render(state: TrackerSnapshot, running: Boolean) {
        val changed = snapshot != state
        val controlsChanged = running != busy
        snapshot = state
        busy = running
        if (changed || (controlsChanged && model.progressPanel in listOf(ProgressPanel.GOALS, ProgressPanel.CHALLENGES))) {
            redraw(resetScroll = false)
        }
    }

    private fun redraw(resetScroll: Boolean) {
        val state = snapshot ?: return
        analyticsJob?.cancel()
        content.removeAllViews()
        if (resetScroll) binding.progressScroll.scrollTo(0, 0)
        when (model.progressPanel) {
            ProgressPanel.ANALYTICS -> analytics(state)
            ProgressPanel.GOALS -> targets(state, false)
            ProgressPanel.REWARDS -> rewards(state)
            ProgressPanel.CHALLENGES -> targets(state, true)
        }
    }

    private fun analytics(state: TrackerSnapshot) {
        if (state.habits.isEmpty()) {
            content.addView(
                activity.makeEmptyStateCard(
                    iconRes = R.drawable.ic_chart,
                    title = string(R.string.analytics),
                    subtitle = string(R.string.report_empty_habits)
                )
            )
            return
        }
        val selected = state.habits.firstOrNull { it.id == model.reportHabit }
        val range = model.reportPeriod

        val filters = content.card()
        val habitBtn = outlinedButton(selected?.let { label(state, it) } ?: string(R.string.all_habits), R.id.analytics_habit) {
            val choices = listOf(string(R.string.all_habits)) + state.habits.map { label(state, it) }
            choose(R.string.analytics, choices) { i ->
                model.reportHabit = state.habits.getOrNull(i - 1)?.id
                redraw(resetScroll = false)
            }
        }.apply {
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            setIconResource(R.drawable.ic_habits)
            iconSize = filters.dp(16)
        }
        filters.addView(habitBtn, LinearLayout.LayoutParams(-1, -2))

        val periodTrack = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            setBackgroundResource(R.drawable.bg_segmented_track)
            val pad = filters.dp(4)
            setPadding(pad, pad, pad, pad)
        }
        ReportPeriod.entries.forEachIndexed { index, period ->
            val isSelected = period == range
            val segBtn = MaterialButton(activity, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                if (isSelected) id = R.id.analytics_range
                text = periodLabel(period)
                setAllCaps(false)
                maxLines = 1
                ellipsize = android.text.TextUtils.TruncateAt.END
                textSize = 13f
                insetTop = 0
                insetBottom = 0
                setPadding(filters.dp(6), 0, filters.dp(6), 0)
                minHeight = filters.dp(48)
                cornerRadius = filters.dp(8)
                strokeWidth = 0
                elevation = 0f
                stateListAnimator = null
                backgroundTintList = ColorStateList.valueOf(
                    activity.getColor(if (isSelected) R.color.app_primary else android.R.color.transparent)
                )
                setTextColor(activity.getColor(if (isSelected) R.color.app_on_primary else R.color.app_muted))
                setTypeface(typeface, if (isSelected) Typeface.BOLD else Typeface.NORMAL)
                this.isSelected = isSelected
                setOnClickListener {
                    if (period != range) {
                        model.reportPeriod = period
                        model.reportOffset = 0
                        redraw(resetScroll = false)
                    } else {
                        choose(R.string.analytics, ReportPeriod.entries.map(::periodLabel)) { i ->
                            model.reportPeriod = ReportPeriod.entries[i]
                            model.reportOffset = 0
                            redraw(resetScroll = false)
                        }
                    }
                }
            }
            periodTrack.addView(segBtn, LinearLayout.LayoutParams(0, -2, 1f).apply {
                if (index < ReportPeriod.entries.lastIndex) marginEnd = filters.dp(4)
            })
        }
        filters.addView(periodTrack, LinearLayout.LayoutParams(-1, -2).apply { topMargin = filters.dp(8) })

        val navRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
        }
        filters.addView(navRow, LinearLayout.LayoutParams(-1, -2).apply { topMargin = filters.dp(8) })

        val output = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        content.addView(output, LinearLayout.LayoutParams(-1, -2))

        val loadingRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, output.dp(12), 0, output.dp(12))
        }
        loadingRow.addView(CircularProgressIndicator(activity).apply {
            isIndeterminate = true
            indicatorSize = output.dp(20)
            trackThickness = output.dp(3)
            setIndicatorColor(activity.getColor(R.color.app_primary))
        })
        loadingRow.addView(TextView(activity).apply {
            text = string(R.string.report_computing)
            setTextAppearance(R.style.Habitline_Caption)
            setPadding(output.dp(10), 0, 0, 0)
        })
        output.addView(loadingRow)

        val requestedOffset = model.reportOffset
        analyticsJob = activity.lifecycleScope.launch {
            try {
                val report = withContext(Dispatchers.Default) { report(state, range, selected?.id, requestedOffset) }
                output.removeAllViews()
                if (range != ReportPeriod.LIFETIME) {
                    val prev = outlinedButton(string(R.string.report_previous)) {
                        model.reportOffset = report.offset - 1
                        redraw(resetScroll = false)
                    }.apply { isEnabled = report.offset > report.firstOffset }
                    val next = outlinedButton(string(R.string.report_next)) {
                        model.reportOffset = report.offset + 1
                        redraw(resetScroll = false)
                    }.apply { isEnabled = report.offset < 0 }
                    navRow.addView(prev, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = filters.dp(8) })
                    navRow.addView(next, LinearLayout.LayoutParams(0, -2, 1f))
                } else {
                    navRow.visibility = View.GONE
                }
                showReport(output, state, range, report)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                android.util.Log.e("Habitline", "Could not calculate progress", error)
                output.removeAllViews()
                output.card().line(string(R.string.report_unavailable))
            }
        }
    }

    private fun report(state: TrackerSnapshot, range: ReportPeriod, id: String?, requested: Int): AnalyticsReport {
        val analytics = ProgressAnalytics(state)
        val earliest = analytics.earliestOffset(range)
        val offset = requested.coerceIn(earliest, 0)
        val selectedDates = { analytics.dates(range, offset) }
        val habits = state.habits.filter { id == null || it.id == id }
        val consistency = if (id == null) state.habits.map { habit ->
            habit to analytics.period(selectedDates(), habit.id, 0).totals
        }.filter { it.second.rate != null } else emptyList()
        val selected = analytics.period(selectedDates(), id)
        val lifetime = if (range == ReportPeriod.LIFETIME) selected else analytics.period(analytics.dates(ReportPeriod.LIFETIME), id, 0)
        return AnalyticsReport(
            selected, lifetime,
            analytics.comparison(ReportPeriod.WEEK, habitId = id), analytics.comparison(ReportPeriod.MONTH, habitId = id),
            if (range == ReportPeriod.LIFETIME) null else analytics.comparison(range, offset, id),
            habits.maxOfOrNull { analytics.currentStreak(it.id) } ?: 0,
            habits.maxOfOrNull { analytics.longestStreak(it.id) } ?: 0,
            analytics.insights(id), consistency, earliest, offset
        )
    }

    private fun showReport(output: LinearLayout, state: TrackerSnapshot, range: ReportPeriod, report: AnalyticsReport) {
        val totals = report.selected.totals
        val lifetime = report.lifetime.totals
        val stats = output.card()

        val headerRow = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
        }
        val periodHeading = TextView(activity).apply {
            text = if (range == ReportPeriod.LIFETIME) string(R.string.report_lifetime)
            else span(report.selected.daily.map { it.date })
            setTextAppearance(R.style.Habitline_Section)
            ViewCompat.setAccessibilityHeading(this, true)
        }
        headerRow.addView(periodHeading)

        val completionBadge = activity.makePillBadge(
            label = string(R.string.report_completion, percent(totals.rate)),
            backgroundColor = R.color.app_primary_soft,
            borderColor = R.color.app_primary_border,
            textColor = R.color.app_primary
        ).apply { id = R.id.analytics_completion }
        // Make sure the TextView inside the pill or a direct TextView carries the ID for uiautomator text matching
        val completionText = (completionBadge.getChildAt(completionBadge.childCount - 1) as TextView).apply {
            id = R.id.analytics_completion
        }
        completionBadge.id = View.NO_ID
        completionText.isClickable = false
        headerRow.addView(completionBadge, LinearLayout.LayoutParams(-2, -2).apply { topMargin = stats.dp(8) })
        stats.addView(headerRow)

        // Responsive Equal-Width KPI Grid (2x2 on compact, 4x1 on wide)
        data class KpiSpec(val label: String, val value: String, val sub: String, val icon: Int, val color: Int, val soft: Int)
        val kpis = listOf(
            KpiSpec(string(R.string.analytics_kpi_done), "${totals.completed}/${totals.scheduled}", string(R.string.report_counts, totals.completed, totals.scheduled, totals.missed), R.drawable.ic_check_filled, R.color.app_success, R.color.app_success_soft),
            KpiSpec(string(R.string.analytics_kpi_focus), percent(totals.focus), "${number(totals.points)} / ${number(totals.possible)} pts", R.drawable.ic_zap, R.color.accent_indigo, R.color.accent_indigo_soft),
            KpiSpec(string(R.string.analytics_kpi_streak), "${report.currentStreak}d", "Longest ${report.longestStreak}d", R.drawable.ic_flame, R.color.app_warning, R.color.app_warning_soft),
            KpiSpec(string(R.string.analytics_kpi_overall), percent(lifetime.rate), "${lifetime.completed} lifetime · ${number(lifetime.points)} pts", R.drawable.ic_trophy, R.color.app_primary, R.color.app_primary_soft)
        )
        val kpiTiles = kpis.map { kpi ->
            activity.makeStatTile(kpi.label, kpi.value, kpi.sub, kpi.icon, kpi.color, kpi.soft)
        }
        stats.addView(
            activity.makeEqualKpiGrid(kpiTiles, gapDp = 8),
            LinearLayout.LayoutParams(-1, -2).apply { topMargin = stats.dp(12) }
        )

        // Comparisons Box
        val compBox = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(stats.dp(12), stats.dp(12), stats.dp(12), stats.dp(8))
            background = GradientDrawable().apply {
                cornerRadius = stats.dp(12).toFloat()
                setColor(activity.getColor(R.color.app_surface_elevated))
                setStroke(stats.dp(1), activity.getColor(R.color.app_outline))
            }
        }
        compBox.line(string(R.string.analytics_comparisons_title), heading = true)
        compBox.caption(comparison(R.string.report_week_over_week, report.week))
        compBox.caption(comparison(R.string.report_month_over_month, report.month))
        report.matched?.let { compBox.caption(comparison(R.string.report_matched, it)) }
        if (totals.scheduled == 0) compBox.caption(string(R.string.report_no_opportunities))
        stats.addView(compBox, LinearLayout.LayoutParams(-1, -2).apply { topMargin = stats.dp(12) })

        // Daily Chart & Points Chart Card
        if (report.selected.daily.any { it.scheduled > 0 }) {
            val chart = output.card()
            chart.line(string(R.string.report_daily_chart), heading = true)
            if (range == ReportPeriod.LIFETIME) chart.caption(string(R.string.report_recent_chart))
            chart.caption(string(R.string.report_chart_legend))
            val rates = ProgressChart(activity).apply { show(report.selected.daily, points = false) }
            chart.addView(rates, LinearLayout.LayoutParams(-1, chart.dp(168)).apply {
                topMargin = chart.dp(8)
                bottomMargin = chart.dp(6)
            })
            chart.caption(span(report.selected.daily.map { it.date }))

            chart.line(string(R.string.report_points_chart), heading = true)
            val points = ProgressChart(activity).apply { show(report.selected.daily, points = true) }
            chart.addView(points, LinearLayout.LayoutParams(-1, chart.dp(116)).apply {
                topMargin = chart.dp(6)
                bottomMargin = chart.dp(12)
            })

            val actionsRow = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
            val detailsBtn = outlinedButton(string(R.string.report_daily_details)) {
                val days = report.selected.daily.map {
                    string(R.string.report_day_line, it.date.display(), it.completed, it.scheduled,
                        percent(it.focus?.toDouble()), number(it.points))
                }.toTypedArray()
                MaterialAlertDialogBuilder(activity).setTitle(R.string.report_daily_details)
                    .setItems(days, null).setPositiveButton(android.R.string.ok, null).show()
            }
            val calBtn = tonalButton(string(R.string.report_open_calendar)) { model.selectTab(Tab.CALENDAR) }
            actionsRow.addView(detailsBtn, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = chart.dp(8) })
            actionsRow.addView(calBtn, LinearLayout.LayoutParams(0, -2, 1f))
            chart.addView(actionsRow, LinearLayout.LayoutParams(-1, -2))
        }

        // Habit Consistency Card
        if (report.consistency.isNotEmpty()) {
            val card = output.card()
            card.line(string(R.string.report_consistency), heading = true)
            val ranked = report.consistency.sortedByDescending { it.second.rate }
            if (ranked.size > 1) {
                card.caption(string(R.string.report_high_low, ranked.first().first.name, ranked.last().first.name))
            }
            for ((habit, details) in ranked) {
                val pct = details.rate?.roundToInt() ?: 0
                val (rowCard, rowInner) = activity.makeCard(elevated = true, radiusDp = 14, paddingDp = 12)
                val top = LinearLayout(activity).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                }
                val nameTv = TextView(activity).apply {
                    text = "${habit.icon}  ${label(state, habit)}"
                    setTextAppearance(R.style.Habitline_CardTitle)
                }
                val pctTv = TextView(activity).apply {
                    text = "${details.completed}/${details.scheduled} · ${percent(details.rate)}"
                    setTextAppearance(R.style.Habitline_Caption)
                    setTextColor(activity.getColor(R.color.app_primary))
                    setTypeface(typeface, Typeface.BOLD)
                    fontFeatureSettings = "tnum"
                }
                top.addView(nameTv, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = card.dp(8) })
                top.addView(pctTv)
                rowInner.addView(top)
                val meterColor = if (pct >= 80) R.color.accent_teal else if (pct >= 50) R.color.app_primary else R.color.accent_coral
                rowInner.addView(activity.makeProgressMeter(pct, meterColor), LinearLayout.LayoutParams(-1, -2).apply { topMargin = card.dp(8) })
                rowCard.setOnClickListener {
                    model.reportHabit = habit.id
                    redraw(resetScroll = true)
                }
                card.addView(rowCard, LinearLayout.LayoutParams(-1, -2).apply { topMargin = card.dp(8) })
            }
        }

        // Progress Insights Card
        val insights = output.card()
        insights.line(string(R.string.report_insights), heading = true)
        if (report.insights.isEmpty()) insights.caption(string(R.string.report_insights_empty))
        for (item in report.insights) insight(insights, state, item)
    }

    private fun insight(card: LinearLayout, state: TrackerSnapshot, insight: ProgressInsight) {
        val (boxCard, box) = activity.makeCard(elevated = true, radiusDp = 14, paddingDp = 14)
        val title = state.habits.firstOrNull { it.id == insight.habitId }?.name ?: string(R.string.all_habits)
        val label = when (insight.kind) {
            InsightKind.STREAK -> R.string.report_current_streak
            InsightKind.CONSISTENCY -> R.string.report_consistency_month
            InsightKind.MOVEMENT -> if (insight.unit == ReportPeriod.WEEK) R.string.report_week_over_week else R.string.report_month_over_month
        }

        val header = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val iconRes = when {
            insight.kind == InsightKind.STREAK -> R.drawable.ic_flame
            insight.attention -> R.drawable.ic_trend_down
            else -> R.drawable.ic_trend_up
        }
        val tintRes = if (insight.attention) R.color.app_error else R.color.app_success
        val iconView = ImageView(activity).apply {
            setImageResource(iconRes)
            imageTintList = ColorStateList.valueOf(activity.getColor(tintRes))
        }
        header.addView(iconView, LinearLayout.LayoutParams(card.dp(18), card.dp(18)).apply { marginEnd = card.dp(8) })
        val headingView = TextView(activity).apply {
            text = string(R.string.report_insight_heading, title, string(label))
            setTextAppearance(R.style.Habitline_CardTitle)
        }
        header.addView(headingView, LinearLayout.LayoutParams(0, -2, 1f))
        box.addView(header)

        box.caption(
            if (insight.previousDates.isEmpty()) string(R.string.report_as_of, insight.currentDates.first().display())
            else string(R.string.report_insight_periods, span(insight.currentDates), span(insight.previousDates))
        )
        box.line(when (insight.kind) {
            InsightKind.STREAK -> string(R.string.report_streak_pattern, insight.value)
            InsightKind.CONSISTENCY -> string(R.string.report_occurrences, insight.value, insight.scheduled)
            InsightKind.MOVEMENT -> activity.resources.getQuantityString(
                if (insight.attention) R.plurals.report_move_down else R.plurals.report_move_up,
                abs(insight.value), abs(insight.value)
            )
        })
        if (insight.kind == InsightKind.CONSISTENCY && insight.attention) {
            box.caption(string(R.string.report_schedule_attention))
        }
        card.addView(boxCard, LinearLayout.LayoutParams(-1, -2).apply { topMargin = card.dp(8) })
    }

    private fun targets(state: TrackerSnapshot, challenge: Boolean) {
        val calculator = TargetProgressCalculator(state)
        content.action(string(if (challenge) R.string.new_challenge else R.string.new_goal), R.id.progress_add) {
            if (challenge) model.openChallenge(state) else model.openGoal(state)
        }.apply {
            isEnabled = !busy
            setIconResource(R.drawable.ic_add)
        }
        if (challenge) {
            val (noticeCard, noticeInner) = activity.makeCard(elevated = true, radiusDp = 14, paddingDp = 12)
            noticeInner.caption(string(R.string.local_challenges_notice))
            content.addView(noticeCard, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = content.dp(12) })
        }
        val rows = if (challenge) {
            state.progress.challenges.map {
                TargetRow(it.id, it.title, it.description, it.startDate, it.endDate, it.archivedOn,
                    state.progress.challengeLinks(it.id), calculator.challenge(it), it.kind) { model.openChallenge(state, it) }
            }
        } else state.progress.goals.map {
            TargetRow(it.id, it.title, it.description, it.startDate, it.targetDate, it.archivedOn,
                state.progress.goalLinks(it.id), calculator.goal(it), null) { model.openGoal(state, it) }
        }
        if (rows.isEmpty()) {
            content.addView(
                activity.makeEmptyStateCard(
                    iconRes = if (challenge) R.drawable.ic_trophy else R.drawable.ic_target,
                    title = string(if (challenge) R.string.challenges else R.string.goals),
                    subtitle = string(if (challenge) R.string.challenges_empty else R.string.goals_empty)
                )
            )
            return
        }
        val today = state.today.toString()
        val sections = rows.groupBy {
            when {
                it.archived != null -> R.string.target_section_history
                it.progress.complete -> R.string.target_section_complete
                it.end != null && (it.end < today || it.end < it.start) -> R.string.target_section_history
                activeTarget(it.start, it.end, it.archived, it.progress.complete, today) -> R.string.target_section_active
                else -> R.string.target_upcoming
            }
        }
        for (heading in listOf(R.string.target_section_active, R.string.target_upcoming, R.string.target_section_complete, R.string.target_section_history)) {
            val entries = sections[heading] ?: continue
            content.addView(activity.makeSectionHeading(string(heading), entries.size.toString()))
            for (row in entries) targetCard(state, row, challenge)
        }
    }

    private fun targetCard(state: TrackerSnapshot, row: TargetRow, challenge: Boolean) {
        val card = content.card(accent = row.progress.complete)
        val today = state.today.toString()

        val headerRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val titleTv = TextView(activity).apply {
            text = row.title
            setTextAppearance(R.style.Habitline_Section)
            ViewCompat.setAccessibilityHeading(this, true)
        }
        headerRow.addView(titleTv, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = card.dp(8) })
        val statusLabel = when {
            row.archived != null -> string(R.string.target_archived)
            row.progress.complete -> string(R.string.target_section_complete)
            row.end != null && row.end < row.start -> string(R.string.target_ended)
            row.start > today -> string(R.string.target_upcoming)
            row.end != null && row.end < today -> string(R.string.target_ended)
            else -> string(R.string.target_section_active)
        }
        val statusBadge = activity.makePillBadge(
            label = statusLabel,
            backgroundColor = if (row.progress.complete) R.color.app_success_soft else R.color.app_surface_elevated,
            borderColor = if (row.progress.complete) R.color.app_success else R.color.app_outline,
            textColor = if (row.progress.complete) R.color.app_success else R.color.app_muted
        )
        headerRow.addView(statusBadge)
        card.addView(headerRow)

        if (row.description.isNotBlank()) card.caption(row.description)
        card.caption(string(R.string.report_range, LocalDate.parse(row.start).display(),
            row.end?.let { LocalDate.parse(it).display() } ?: string(R.string.report_dash)))
        if (challenge) {
            card.addView(
                activity.makePillBadge(
                    string(if (row.mode == ChallengeMode.STREAK.key) R.string.challenge_streak else R.string.challenge_count)
                ),
                LinearLayout.LayoutParams(-2, -2).apply { bottomMargin = card.dp(8) }
            )
        }
        card.line(string(R.string.target_progress_display, row.progress.value, row.progress.target, percent(row.progress.percent.toDouble())))
        card.meter(row.progress.percent, if (row.progress.complete) R.color.accent_teal else R.color.app_primary)
        row.progress.reachedOn?.let { card.caption(string(R.string.target_completed_on, it.display())) }

        val names = state.habits.filter { it.id in row.links }.joinToString(", ") { "${it.icon} ${label(state, it)}" }
        card.caption(if (names.isEmpty()) string(R.string.target_no_links) else string(R.string.target_link_names, names))

        // Compact horizontal action bar
        val actionsRow = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
        val editBtn = tonalButton(string(if (challenge) R.string.edit_challenge else R.string.edit_goal)) { row.edit() }.apply {
            isEnabled = !busy
        }
        val archiveBtn = outlinedButton(string(if (row.archived != null) R.string.target_restore else R.string.target_archive)) {
            model.archiveTarget(row.id, challenge, row.archived == null)
        }.apply { isEnabled = !busy }
        val deleteBtn = dangerButton(string(R.string.delete)) {
            MaterialAlertDialogBuilder(activity).setTitle(R.string.delete)
                .setMessage(string(R.string.target_delete_message, row.title))
                .setNegativeButton(R.string.cancel, null)
                .setPositiveButton(R.string.delete) { _, _ -> model.deleteTarget(row.id, challenge) }.show()
        }.apply { isEnabled = !busy }

        actionsRow.addView(editBtn, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = card.dp(6) })
        actionsRow.addView(archiveBtn, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = card.dp(6) })
        actionsRow.addView(deleteBtn, LinearLayout.LayoutParams(-2, -2))
        card.addView(actionsRow, LinearLayout.LayoutParams(-1, -2).apply { topMargin = card.dp(6) })
    }

    private fun rewards(state: TrackerSnapshot) {
        val level = levelFor(state.progress.xp())
        val card = content.card(hero = true)

        val heroTop = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val trophyBadge = ImageView(activity).apply {
            setImageResource(R.drawable.ic_trophy)
            imageTintList = ColorStateList.valueOf(activity.getColor(R.color.app_on_primary))
            val p = card.dp(12)
            setPadding(p, p, p, p)
            setBackgroundResource(R.drawable.bg_brand_logo)
        }
        heroTop.addView(trophyBadge, LinearLayout.LayoutParams(card.dp(48), card.dp(48)).apply { marginEnd = card.dp(14) })

        val levelMeta = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        val levelTitle = TextView(activity).apply {
            id = R.id.rewards_level
            text = string(R.string.rewards_level, level.level)
            setTextAppearance(R.style.Habitline_Title)
            ViewCompat.setAccessibilityHeading(this, true)
        }
        val xpLine = TextView(activity).apply {
            text = string(R.string.rewards_xp, number(level.xp), number(level.nextLevelAt - level.xp), level.level + 1)
            setTextAppearance(R.style.Habitline_Body)
            setTextColor(activity.getColor(R.color.app_primary))
            setTypeface(typeface, Typeface.BOLD)
            fontFeatureSettings = "tnum"
        }
        levelMeta.addView(levelTitle)
        levelMeta.addView(xpLine)
        heroTop.addView(levelMeta, LinearLayout.LayoutParams(0, -2, 1f))
        card.addView(heroTop)

        val levelPct = ((level.xp - level.threshold) * 100 / (level.nextLevelAt - level.threshold)).toInt()
        card.addView(activity.makeProgressMeter(levelPct, R.color.accent_indigo), LinearLayout.LayoutParams(-1, -2).apply {
            topMargin = card.dp(14)
            bottomMargin = card.dp(8)
        })
        card.caption(string(R.string.rewards_hero_subtitle))

        // Upcoming Milestones Card
        val next = content.card()
        next.line(string(R.string.rewards_next), heading = true)
        val earned = state.progress.milestones.mapTo(mutableSetOf()) { it.kind to it.subjectId }
        val upcoming = TRACKED_COMPLETION_TARGETS.firstOrNull { ("tracked-completions" to it.toString()) !in earned }
        if (upcoming == null) {
            next.caption(string(R.string.rewards_all_reached))
        } else {
            val done = state.trackedCompletions().size
            next.line(string(R.string.rewards_next_tracked, done, upcoming))
            next.meter((done * 100 / upcoming.coerceAtLeast(1)).coerceIn(0, 100))
        }
        for (habit in state.habits.filterNot { state.latestSchedule(it.id)?.archived == true }) {
            val target = STREAK_TARGETS.firstOrNull { ("streak-$it" to habit.id) !in earned } ?: continue
            val streak = state.streak(habit.id)
            next.line(string(R.string.rewards_next_streak, habit.name, streak, target))
            next.meter((streak * 100 / target.coerceAtLeast(1)).coerceIn(0, 100))
        }

        // Earned Achievements Card
        val awards = content.card()
        awards.line(string(R.string.rewards_achievements), heading = true)
        if (state.progress.milestones.isEmpty()) {
            awards.caption(string(R.string.rewards_empty))
        }
        for (milestone in state.progress.milestones) {
            val (badgeCard, badgeInner) = activity.makeCard(elevated = true, radiusDp = 14, paddingDp = 12)
            val top = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val titleTv = TextView(activity).apply {
                text = milestone.title
                setTextAppearance(R.style.Habitline_CardTitle)
            }
            val datePill = activity.makePillBadge(LocalDate.parse(milestone.earnedOn).display())
            top.addView(titleTv, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = awards.dp(8) })
            top.addView(datePill)
            badgeInner.addView(top)
            badgeInner.caption(milestone.description)
            awards.addView(badgeCard, LinearLayout.LayoutParams(-1, -2).apply { topMargin = awards.dp(8) })
        }

        // Recent XP Activity Card
        val history = content.card()
        history.line(string(R.string.rewards_history), heading = true)
        if (state.progress.events.isEmpty()) history.caption(string(R.string.rewards_none))
        for (event in state.progress.events.asReversed().take(25)) {
            val habit = state.habits.firstOrNull { it.id == event.habitId }?.name ?: string(R.string.rewards_deleted_habit)
            val kind = if (event.kind == "award") R.string.rewards_event_award else R.string.rewards_event_reverse
            val (evCard, evInner) = activity.makeCard(elevated = true, radiusDp = 14, paddingDp = 12)
            evInner.orientation = LinearLayout.HORIZONTAL
            evInner.gravity = Gravity.CENTER_VERTICAL
            val leftCol = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
            leftCol.addView(TextView(activity).apply {
                text = string(R.string.rewards_event, string(kind), event.amount, habit, LocalDate.parse(event.day).display())
                setTextAppearance(R.style.Habitline_Body)
            })
            val positive = event.amount >= 0
            val xpPill = activity.makePillBadge(
                label = "${if (positive) "+" else ""}${event.amount} XP",
                backgroundColor = if (positive) R.color.app_success_soft else R.color.app_error_soft,
                borderColor = if (positive) R.color.app_success else R.color.app_error,
                textColor = if (positive) R.color.app_success else R.color.app_error
            )
            evInner.addView(leftCol, LinearLayout.LayoutParams(0, -2, 1f).apply { marginEnd = history.dp(8) })
            evInner.addView(xpPill)
            history.addView(evCard, LinearLayout.LayoutParams(-1, -2).apply { topMargin = history.dp(6) })
        }
    }

    private fun choose(title: Int, labels: List<String>, selected: (Int) -> Unit) {
        MaterialAlertDialogBuilder(activity).setTitle(title).setItems(labels.toTypedArray()) { _, which -> selected(which) }.show()
    }

    private fun label(state: TrackerSnapshot, habit: LocalHabit) =
        if (state.latestSchedule(habit.id)?.archived == true) string(R.string.archived_habit_name, habit.name) else habit.name

    private fun span(dates: List<LocalDate>): String = if (dates.isEmpty()) string(R.string.report_dash)
    else string(R.string.report_range, dates.first().display(), dates.last().display())

    private fun comparison(label: Int, result: AnalyticsComparison): String = string(
        R.string.report_comparison, string(label),
        result.change?.roundToInt()?.let {
            activity.resources.getQuantityString(R.plurals.report_change, abs(it), it)
        } ?: string(R.string.report_insufficient)
    )

    private fun periodLabel(period: ReportPeriod) = string(when (period) {
        ReportPeriod.WEEK -> R.string.report_week
        ReportPeriod.MONTH -> R.string.report_month
        ReportPeriod.LIFETIME -> R.string.report_lifetime
    })

    private fun percent(value: Double?) = value?.let { string(R.string.report_percent, it.roundToInt()) } ?: string(R.string.report_dash)
    private fun number(value: Number) = NumberFormat.getNumberInstance().apply { maximumFractionDigits = 2 }.format(value)
    private fun string(id: Int, vararg args: Any) = activity.getString(id, *args)

    private fun outlinedButton(label: String, viewId: Int = View.NO_ID, click: () -> Unit) =
        MaterialButton(activity, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
            id = viewId
            text = label
            setAllCaps(false)
            cornerRadius = activity.dpPx(10)
            minHeight = activity.dpPx(48)
            strokeColor = ColorStateList.valueOf(activity.getColor(R.color.app_outline_strong))
            backgroundTintList = ColorStateList.valueOf(activity.getColor(R.color.app_surface))
            setTextColor(activity.getColor(R.color.app_text))
            setOnClickListener { click() }
        }

    private fun tonalButton(label: String, viewId: Int = View.NO_ID, click: () -> Unit) =
        MaterialButton(activity, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
            id = viewId
            text = label
            setAllCaps(false)
            cornerRadius = activity.dpPx(10)
            minHeight = activity.dpPx(48)
            strokeColor = ColorStateList.valueOf(activity.getColor(R.color.app_primary_border))
            backgroundTintList = ColorStateList.valueOf(activity.getColor(R.color.app_primary_soft))
            setTextColor(activity.getColor(R.color.app_primary))
            setOnClickListener { click() }
        }

    private fun dangerButton(label: String, click: () -> Unit) =
        MaterialButton(activity, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
            text = label
            setAllCaps(false)
            cornerRadius = activity.dpPx(10)
            minHeight = activity.dpPx(48)
            strokeColor = ColorStateList.valueOf(activity.getColor(R.color.app_error))
            backgroundTintList = ColorStateList.valueOf(activity.getColor(R.color.app_error_soft))
            setTextColor(activity.getColor(R.color.app_error))
            setOnClickListener { click() }
        }
}

private data class AnalyticsReport(
    val selected: AnalyticsPeriod, val lifetime: AnalyticsPeriod, val week: AnalyticsComparison,
    val month: AnalyticsComparison, val matched: AnalyticsComparison?, val currentStreak: Int, val longestStreak: Int,
    val insights: List<ProgressInsight>, val consistency: List<Pair<LocalHabit, AnalyticsTotals>>,
    val firstOffset: Int, val offset: Int
)

internal fun activeTarget(start: String, end: String?, archived: String?, complete: Boolean, today: String) =
    archived == null && !complete && start <= today && (end == null || today <= end)

private data class TargetRow(
    val id: String, val title: String, val description: String, val start: String, val end: String?,
    val archived: String?, val links: Set<String>, val progress: TargetProgress, val mode: String?, val edit: () -> Unit
)

private fun LinearLayout.card(accent: Boolean = false, hero: Boolean = false): LinearLayout {
    val shell = MaterialCardView(context).apply {
        radius = dp(if (hero) 16 else 14).toFloat()
        cardElevation = 0f
        strokeWidth = dp(1)
        strokeColor = context.getColor(if (accent) R.color.app_primary_border else R.color.app_outline)
        setCardBackgroundColor(context.getColor(if (accent) R.color.app_primary_soft else R.color.app_surface))
    }
    addView(shell, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(12) })
    val padding = dp(16)
    return LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(padding, padding, padding, padding)
        shell.addView(this)
    }
}

private fun LinearLayout.line(label: CharSequence, heading: Boolean = false): TextView = TextView(context).apply {
    text = label
    setTextAppearance(if (heading) R.style.Habitline_Section else R.style.Habitline_Body)
    ViewCompat.setAccessibilityHeading(this, heading)
    this@line.addView(this, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(6) })
}

private fun LinearLayout.caption(label: CharSequence): TextView = TextView(context).apply {
    text = label
    setTextAppearance(R.style.Habitline_Caption)
    this@caption.addView(this, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(6) })
}

private fun LinearLayout.action(label: String, viewId: Int = View.NO_ID, click: () -> Unit): MaterialButton =
    MaterialButton(context).apply {
        id = viewId
        text = label
        setAllCaps(false)
        cornerRadius = dp(10)
        minHeight = dp(48)
        backgroundTintList = ColorStateList.valueOf(context.getColor(R.color.app_primary))
        setTextColor(context.getColor(R.color.app_on_primary))
        iconTint = ColorStateList.valueOf(context.getColor(R.color.app_on_primary))
        setOnClickListener { click() }
        this@action.addView(this, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(12) })
    }

private fun LinearLayout.meter(percent: Int, indicatorColorRes: Int = R.color.app_primary) {
    val view = context.makeProgressMeter(percent, indicatorColorRes)
    addView(view, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(10) })
}
