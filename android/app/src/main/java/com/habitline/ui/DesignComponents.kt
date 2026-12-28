package com.habitline.ui

import android.animation.ValueAnimator
import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.provider.Settings
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
import android.view.animation.OvershootInterpolator
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.ColorRes
import androidx.annotation.DrawableRes
import androidx.core.view.ViewCompat
import com.google.android.material.button.MaterialButton
import com.google.android.material.card.MaterialCardView
import com.google.android.material.progressindicator.LinearProgressIndicator
import com.habitline.R

internal fun Context.animationsEnabled(): Boolean {
    if (!ValueAnimator.areAnimatorsEnabled()) return false
    val scale = runCatching {
        Settings.Global.getFloat(contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    }.getOrDefault(1f)
    return scale > 0f
}

internal fun View.animatePop() {
    if (!context.animationsEnabled()) return
    animate().cancel()
    scaleX = 0.84f
    scaleY = 0.84f
    animate()
        .scaleX(1f)
        .scaleY(1f)
        .setDuration(240L)
        .setInterpolator(OvershootInterpolator(2.2f))
        .start()
}

internal fun View.animateRiseIn(delayMs: Long = 0L) {
    if (!context.animationsEnabled()) return
    animate().cancel()
    alpha = 0f
    translationY = dp(10).toFloat()
    animate()
        .alpha(1f)
        .translationY(0f)
        .setStartDelay(delayMs)
        .setDuration(220L)
        .setInterpolator(DecelerateInterpolator())
        .start()
}

internal fun View.performCompletionHaptic() {
    performHapticFeedback(
        HapticFeedbackConstants.CONTEXT_CLICK,
        HapticFeedbackConstants.FLAG_IGNORE_VIEW_SETTING
    )
}

internal fun Context.dpPx(value: Int): Int = (value * resources.displayMetrics.density).toInt()

internal fun Context.colorRes(@ColorRes id: Int): Int = getColor(id)

internal fun Context.makeCard(
    elevated: Boolean = false,
    accent: Boolean = false,
    radiusDp: Int = 14,
    paddingDp: Int = 16
): Pair<MaterialCardView, LinearLayout> {
    val card = MaterialCardView(this).apply {
        radius = dpPx(radiusDp).toFloat()
        cardElevation = 0f
        strokeWidth = dpPx(1)
        when {
            accent -> {
                setCardBackgroundColor(colorRes(R.color.app_primary_soft))
                strokeColor = colorRes(R.color.app_primary_border)
            }
            elevated -> {
                setCardBackgroundColor(colorRes(R.color.app_surface_elevated))
                strokeColor = colorRes(R.color.app_outline)
            }
            else -> {
                setCardBackgroundColor(colorRes(R.color.app_surface))
                strokeColor = colorRes(R.color.app_outline)
            }
        }
    }
    val inner = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        val pad = dpPx(paddingDp)
        setPadding(pad, pad, pad, pad)
    }
    card.addView(inner, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    return card to inner
}

internal fun Context.makePillBadge(
    label: CharSequence,
    @ColorRes backgroundColor: Int = R.color.app_surface_elevated,
    @ColorRes borderColor: Int = R.color.app_outline,
    @ColorRes textColor: Int = R.color.app_muted,
    @DrawableRes iconRes: Int? = null
): LinearLayout {
    val container = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        val hPad = dpPx(10)
        val vPad = dpPx(5)
        setPadding(hPad, vPad, hPad, vPad)
        background = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dpPx(999).toFloat()
            setColor(colorRes(backgroundColor))
            setStroke(dpPx(1), colorRes(borderColor))
        }
    }
    if (iconRes != null) {
        val icon = ImageView(this).apply {
            setImageResource(iconRes)
            imageTintList = ColorStateList.valueOf(colorRes(textColor))
        }
        container.addView(icon, LinearLayout.LayoutParams(dpPx(13), dpPx(13)).apply {
            marginEnd = dpPx(5)
        })
    }
    val tv = TextView(this).apply {
        text = label
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
        setTextColor(colorRes(textColor))
        setTypeface(typeface, Typeface.BOLD)
        fontFeatureSettings = "tnum"
        maxLines = 1
    }
    container.addView(tv)
    return container
}

internal fun Context.makeStatTile(
    label: String,
    value: String,
    subtitle: String? = null,
    @DrawableRes iconRes: Int? = null,
    @ColorRes accentColorRes: Int = R.color.app_primary,
    @ColorRes accentSoftRes: Int = R.color.app_primary_soft
): MaterialCardView {
    val (card, inner) = makeCard(elevated = true, radiusDp = 12, paddingDp = 12)
    inner.layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
    )
    val header = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
    }
    val labelView = TextView(this).apply {
        text = label
        setTextAppearance(R.style.Habitline_Label)
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
    }
    header.addView(labelView, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
        if (iconRes != null) marginEnd = dpPx(6)
    })
    if (iconRes != null) {
        val badge = ImageView(this).apply {
            setImageResource(iconRes)
            imageTintList = ColorStateList.valueOf(colorRes(accentColorRes))
            val p = dpPx(5)
            setPadding(p, p, p, p)
            background = GradientDrawable().apply {
                cornerRadius = dpPx(8).toFloat()
                setColor(colorRes(accentSoftRes))
            }
        }
        header.addView(badge, LinearLayout.LayoutParams(dpPx(24), dpPx(24)))
    }
    inner.addView(header)

    val valueView = TextView(this).apply {
        text = value
        setTextAppearance(R.style.Habitline_Metric)
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
        if (accentColorRes != R.color.app_primary) {
            setTextColor(colorRes(accentColorRes))
        }
        setPadding(0, dpPx(6), 0, 0)
    }
    inner.addView(valueView)

    if (!subtitle.isNullOrBlank()) {
        val subView = TextView(this).apply {
            text = subtitle
            setTextAppearance(R.style.Habitline_Caption)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            setPadding(0, dpPx(2), 0, 0)
        }
        inner.addView(subView)
    }
    return card
}

internal fun Context.makeEqualKpiGrid(tiles: List<MaterialCardView>, gapDp: Int = 8): LinearLayout {
    val columns = if (resources.configuration.screenWidthDp >= 600) 4 else 2
    val gap = dpPx(gapDp)
    val grid = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
    }
    tiles.chunked(columns).forEachIndexed { rowIndex, rowTiles ->
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setBaselineAligned(false)
        }
        rowTiles.forEachIndexed { colIndex, tile ->
            val lp = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f).apply {
                if (colIndex < rowTiles.lastIndex) marginEnd = gap
            }
            row.addView(tile, lp)
        }
        // Keep column proportions identical if a final row has fewer than `columns` tiles
        for (missing in rowTiles.size until columns) {
            val spacer = View(this)
            val lp = LinearLayout.LayoutParams(0, 1, 1f).apply {
                if (missing < columns - 1) marginEnd = gap
            }
            row.addView(spacer, lp)
        }
        grid.addView(
            row,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                if (rowIndex > 0) topMargin = gap
            }
        )
    }
    return grid
}

internal fun Context.makeProgressMeter(percent: Int, @ColorRes indicatorColorRes: Int = R.color.app_primary): LinearProgressIndicator {
    return LinearProgressIndicator(this).apply {
        max = 100
        setProgressCompat(percent.coerceIn(0, 100), animationsEnabled())
        trackThickness = dpPx(8)
        trackCornerRadius = dpPx(8)
        trackColor = colorRes(R.color.app_outline)
        setIndicatorColor(colorRes(indicatorColorRes))
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }
}

internal fun Context.makeSectionHeading(title: CharSequence, badgeText: String? = null): LinearLayout {
    val row = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(0, dpPx(4), 0, dpPx(8))
    }
    val heading = TextView(this).apply {
        text = title
        setTextAppearance(R.style.Habitline_Section)
        ViewCompat.setAccessibilityHeading(this, true)
    }
    row.addView(heading, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
    if (!badgeText.isNullOrBlank()) {
        row.addView(makePillBadge(badgeText))
    }
    return row
}

internal fun Context.makeEmptyStateCard(
    @DrawableRes iconRes: Int,
    title: String,
    subtitle: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null
): MaterialCardView {
    val (card, inner) = makeCard(elevated = false, radiusDp = 16, paddingDp = 24)
    inner.gravity = Gravity.CENTER_HORIZONTAL

    val iconHolder = ImageView(this).apply {
        setImageResource(iconRes)
        imageTintList = ColorStateList.valueOf(colorRes(R.color.app_primary))
        val p = dpPx(14)
        setPadding(p, p, p, p)
        background = GradientDrawable().apply {
            cornerRadius = dpPx(12).toFloat()
            setColor(colorRes(R.color.app_primary_soft))
            setStroke(dpPx(1), colorRes(R.color.app_primary_border))
        }
    }
    inner.addView(iconHolder, LinearLayout.LayoutParams(dpPx(54), dpPx(54)))

    val titleView = TextView(this).apply {
        text = title
        setTextAppearance(R.style.Habitline_Section)
        gravity = Gravity.CENTER
        setPadding(0, dpPx(14), 0, dpPx(6))
    }
    inner.addView(titleView)

    val subView = TextView(this).apply {
        text = subtitle
        setTextAppearance(R.style.Habitline_Caption)
        gravity = Gravity.CENTER
    }
    inner.addView(subView)

    if (actionLabel != null && onAction != null) {
        val btn = MaterialButton(this, null, com.google.android.material.R.attr.materialButtonStyle).apply {
            text = actionLabel
            setAllCaps(false)
            cornerRadius = dpPx(10)
            minHeight = dpPx(48)
            backgroundTintList = ColorStateList.valueOf(colorRes(R.color.app_primary))
            setTextColor(colorRes(R.color.app_on_primary))
            setOnClickListener { onAction() }
        }
        inner.addView(btn, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = dpPx(16)
        })
    }
    return card
}
