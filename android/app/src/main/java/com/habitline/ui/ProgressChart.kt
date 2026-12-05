package com.habitline.ui

import android.content.Context
import android.graphics.Canvas
import android.graphics.DashPathEffect
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.util.AttributeSet
import android.view.View
import androidx.core.graphics.ColorUtils
import com.habitline.R
import com.habitline.data.AnalyticsDay
import kotlin.math.roundToInt

internal class ProgressChart @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null
) : View(context, attrs) {
    private var values = emptyList<Double?>()
    private var focus = emptyList<Int?>()
    private var scale = 100.0
    private var isPointsMode = false

    private val barPrimary = context.getColor(R.color.chart_bar)
    private val barEnd = context.getColor(R.color.chart_bar_end)
    private val pointsPrimary = context.getColor(R.color.chart_points)
    private val pointsEnd = context.getColor(R.color.chart_points_end)
    private val bars = Paint(Paint.ANTI_ALIAS_FLAG)
    private val emptyBarPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = context.getColor(R.color.app_surface_elevated)
    }
    private val grid = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = context.getColor(R.color.chart_grid)
        strokeWidth = dp(1).toFloat()
    }
    private val axisText = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = context.getColor(R.color.app_subtle)
        textSize = 10f * resources.displayMetrics.scaledDensity
    }
    private val line = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = context.getColor(R.color.chart_focus)
        style = Paint.Style.STROKE
        strokeWidth = dp(2.2f.toInt()).toFloat()
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        pathEffect = DashPathEffect(floatArrayOf(dp(4).toFloat(), dp(4).toFloat()), 0f)
    }
    private val dotFill = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = context.getColor(R.color.app_surface)
        style = Paint.Style.FILL
    }
    private val dotStroke = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = context.getColor(R.color.chart_focus)
        style = Paint.Style.STROKE
        strokeWidth = dp(2).toFloat()
    }
    private val barRect = RectF()
    private val barPath = Path()

    init {
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    fun show(rows: List<AnalyticsDay>, points: Boolean) {
        isPointsMode = points
        values = rows.map { if (points) it.points else it.rate }
        focus = if (points) emptyList() else rows.map { it.focus }
        scale = if (points) rows.maxOfOrNull { it.points }?.coerceAtLeast(1.0) ?: 1.0 else 100.0
        updateShader(height)
        invalidate()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        updateShader(h)
    }

    private fun updateShader(h: Int) {
        if (h <= 0) return
        val topCol = if (isPointsMode) pointsPrimary else barPrimary
        val botCol = if (isPointsMode) pointsEnd else barEnd
        bars.shader = LinearGradient(
            0f, dp(10).toFloat(), 0f, h.toFloat(),
            topCol, botCol, Shader.TileMode.CLAMP
        )
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (values.isEmpty()) return
        val labelWidth = dp(34).toFloat()
        val top = dp(10).toFloat()
        val bottomPad = dp(8).toFloat()
        val floor = height - bottomPad
        val chartLeft = labelWidth
        val chartWidth = (width - chartLeft).coerceAtLeast(1f)
        val band = chartWidth / values.size
        val inset = (band * 0.18f).coerceIn(dp(1).toFloat(), dp(6).toFloat())
        val span = (floor - top).coerceAtLeast(1f)
        val radius = ((band - inset * 2) * 0.35f).coerceIn(dp(2).toFloat(), dp(6).toFloat())

        // Draw horizontal gridlines and Y-axis ticks
        val steps = 2
        for (step in 0..steps) {
            val y = top + span * step / steps
            canvas.drawLine(chartLeft, y, width.toFloat(), y, grid)
            val tickValue = ((steps - step) * scale / steps).roundToInt()
            val label = if (isPointsMode) tickValue.toString() else "${tickValue}%"
            canvas.drawText(label, 0f, y + dp(3), axisText)
        }

        // Draw subtle empty track bars & value bars with rounded top corners
        val radii = floatArrayOf(radius, radius, radius, radius, 0f, 0f, 0f, 0f)
        for (index in values.indices) {
            val x = chartLeft + index * band
            val left = x + inset
            val right = (x + band - inset).coerceAtLeast(left + dp(2))
            if (!isPointsMode && values[index] == 0.0) {
                barRect.set(left, floor - dp(3), right, floor)
                barPath.reset()
                barPath.addRoundRect(barRect, radii, Path.Direction.CW)
                canvas.drawPath(barPath, emptyBarPaint)
                continue
            }
            val value = values[index] ?: continue
            if (value <= 0.0) continue
            val y = (floor - (span * value / scale).toFloat()).coerceAtMost(floor - dp(3))
            barRect.set(left, y, right, floor)
            barPath.reset()
            barPath.addRoundRect(barRect, radii, Path.Direction.CW)
            canvas.drawPath(barPath, bars)
        }

        // Draw dashed focus score trend line + dots
        var prevX: Float? = null
        var prevY: Float? = null
        val dotPoints = mutableListOf<Pair<Float, Float>>()
        for (index in focus.indices) {
            val value = focus[index]
            if (value != null) {
                val cx = chartLeft + band * (index + 0.5f)
                val cy = floor - span * value / 100f
                if (prevX != null && prevY != null) {
                    canvas.drawLine(prevX, prevY, cx, cy, line)
                }
                dotPoints.add(cx to cy)
                prevX = cx
                prevY = cy
            } else {
                prevX = null
                prevY = null
            }
        }
        if (dotPoints.size <= 35) {
            val r = dp(3).toFloat()
            for ((cx, cy) in dotPoints) {
                canvas.drawCircle(cx, cy, r, dotFill)
                canvas.drawCircle(cx, cy, r, dotStroke)
            }
        }
    }
}
