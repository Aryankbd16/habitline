package com.habitline.ui

import android.content.res.Configuration
import android.view.ContextThemeWrapper
import android.view.View
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.habitline.R
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AnalyticsLayoutTest {
    @Test fun statTilesMeasureInCompactAndWideGrids() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.runOnMainSync {
            for ((widthDp, expectedRows) in listOf(360 to 2, 600 to 1)) {
                val configuration = Configuration(instrumentation.targetContext.resources.configuration).apply {
                    screenWidthDp = widthDp
                }
                val context = ContextThemeWrapper(
                    instrumentation.targetContext.createConfigurationContext(configuration),
                    R.style.Theme_Habitline
                )
                val tiles = List(4) { context.makeStatTile("Completed", "1/1", "100%") }
                val grid = context.makeEqualKpiGrid(tiles)
                grid.measure(
                    View.MeasureSpec.makeMeasureSpec(context.dpPx(widthDp), View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
                )
                grid.layout(0, 0, grid.measuredWidth, grid.measuredHeight)
                assertEquals(expectedRows, grid.childCount)
                assertTrue(tiles.all { it.width > 0 && it.height > 0 })
            }
        }
    }
}
