package com.habitline.ui

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.util.AttributeSet
import android.view.View
import androidx.core.graphics.ColorUtils
import com.habitline.R
import com.habitline.data.TrackerSnapshot
import java.time.LocalDate

/**
 * 16-week consistency heatmap grid inspired by Habitline web's ContributionGrid.
 */
internal class ActivityHeatmapView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : View(context, attrs) {

    private val weeksCount = 16
    private var levels: IntArray = IntArray(weeksCount * 7)
    private var todayIndex: Int = -1

    private val emptyPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = context.getColor(R.color.app_surface_elevated)
    }
    private val emptyBorderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = dp(1).toFloat()
        color = context.getColor(R.color.app_outline)
    }
    private val accent = context.getColor(R.color.accent_amber)
    private val levelPaints = arrayOf(
        emptyPaint,
        Paint(Paint.ANTI_ALIAS_FLAG).apply { color = ColorUtils.setAlphaComponent(accent, 76) },
        Paint(Paint.ANTI_ALIAS_FLAG).apply { color = ColorUtils.setAlphaComponent(accent, 165) },
        Paint(Paint.ANTI_ALIAS_FLAG).apply { color = accent }
    )
    private val todayStrokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeWidth = dp(2).toFloat()
        color = context.getColor(R.color.app_primary)
    }
    private val cellRect = RectF()

    init {
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    fun bind(snapshot: TrackerSnapshot, habitId: String? = null) {
        val today = snapshot.today
        // Align grid so the rightmost column ends on Saturday of today's week (Sunday=0..Saturday=6)
        val todayDow = today.dayOfWeek.value % 7 // Sun=0, Mon=1, ..., Sat=6
        val endOfGrid = today.plusDays((6 - todayDow).toLong())
        val totalDays = weeksCount * 7
        val startOfGrid = endOfGrid.minusDays((totalDays - 1).toLong())

        val newLevels = IntArray(totalDays)
        var todayIdx = -1
        for (i in 0 until totalDays) {
            val day: LocalDate = startOfGrid.plusDays(i.toLong())
            if (day == today) todayIdx = i
            if (day > today) {
                newLevels[i] = -1
                continue
            }
            newLevels[i] = if (habitId != null) {
                if (snapshot.isDone(habitId, day)) 3 else 0
            } else {
                val p = snapshot.day(day)
                val pct = p.percent ?: 0
                when {
                    p.completed == 0 -> 0
                    pct >= 100 || (p.scheduled == 0 && p.completed > 0) -> 3
                    pct >= 50 -> 2
                    else -> 1
                }
            }
        }
        levels = newLevels
        todayIndex = todayIdx
        invalidate()
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val w = MeasureSpec.getSize(widthMeasureSpec)
        val gap = dp(4).toFloat()
        val cell = if (w > 0) ((w - gap * (weeksCount - 1)) / weeksCount).coerceIn(dp(10).toFloat(), dp(22).toFloat()) else dp(14).toFloat()
        val desiredH = (cell * 7 + gap * 6 + dp(4)).toInt()
        setMeasuredDimension(w, resolveSize(desiredH, heightMeasureSpec))
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (width <= 0 || height <= 0) return
        val gap = dp(4).toFloat()
        val cellW = (width - gap * (weeksCount - 1)) / weeksCount
        val cellH = (height - dp(4) - gap * 6) / 7f
        val cell = minOf(cellW, cellH)
        val totalW = cell * weeksCount + gap * (weeksCount - 1)
        val startX = (width - totalW) / 2f
        val startY = dp(2).toFloat()
        val corner = (cell * 0.28f).coerceAtLeast(dp(3).toFloat())

        for (i in levels.indices) {
            val level = levels[i]
            if (level < 0) continue
            val col = i / 7
            val row = i % 7
            val left = startX + col * (cell + gap)
            val top = startY + row * (cell + gap)
            cellRect.set(left, top, left + cell, top + cell)
            canvas.drawRoundRect(cellRect, corner, corner, levelPaints[level.coerceIn(0, 3)])
            if (level == 0) {
                canvas.drawRoundRect(cellRect, corner, corner, emptyBorderPaint)
            }
            if (i == todayIndex) {
                canvas.drawRoundRect(cellRect, corner, corner, todayStrokePaint)
            }
        }
    }
}
