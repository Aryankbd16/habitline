package com.habitline.pairing

import android.os.Build
import android.os.Debug
import android.util.Log
import com.habitline.backup.jsonObject
import com.habitline.sync.PROJECTION_PAGE
import com.habitline.sync.SYNC_BATCH_COUNT
import com.habitline.sync.SYNC_FRAME_BYTES
import com.habitline.sync.SYNC_OPERATION_BYTES
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

internal class ReplicaMemoryProbe(private val records: Int) {
    private data class Sample(val heapKiB: Long, val rssKiB: Long, val highWaterKiB: Long, val pssKiB: Int)

    private fun sample(): Sample {
        val runtime = Runtime.getRuntime()
        val used = (runtime.totalMemory() - runtime.freeMemory()) / 1024
        var rss = -1L
        var highWater = -1L
        File("/proc/self/status").bufferedReader().useLines { lines ->
            for (line in lines) {
                if (line.startsWith("VmRSS:")) rss = line.substringAfter(':').trim().substringBefore(' ').toLong()
                if (line.startsWith("VmHWM:")) highWater = line.substringAfter(':').trim().substringBefore(' ').toLong()
            }
        }
        val memory = Debug.MemoryInfo().also(Debug::getMemoryInfo)
        return Sample(used,rss,highWater,memory.totalPss)
    }

    suspend fun <T> measure(phase: String, work: suspend () -> T): T {
        val baseline = sample()
        var peak = baseline
        var samples = 1
        fun observe() {
            val next = sample()
            peak = Sample(maxOf(peak.heapKiB,next.heapKiB),maxOf(peak.rssKiB,next.rssKiB),
                maxOf(peak.highWaterKiB,next.highWaterKiB),maxOf(peak.pssKiB,next.pssKiB))
            samples++
        }
        val running = AtomicBoolean(true)
        val start = System.nanoTime()
        val sampler = thread(name = "Habitline memory sampler") {
            while (running.get()) {
                observe()
                Thread.sleep(50)
            }
        }
        try { return work() } finally {
            running.set(false)
            sampler.join()
            observe()
            Log.i("HabitlinePairingTest", "replica-memory " + jsonObject(
                "api" to Build.VERSION.SDK_INT,"records" to records,"phase" to phase,"samples" to samples,
                "elapsedMs" to (System.nanoTime() - start) / 1_000_000,"page" to PROJECTION_PAGE,
                "batch" to SYNC_BATCH_COUNT,"operationBytes" to SYNC_OPERATION_BYTES,"frameBytes" to SYNC_FRAME_BYTES,
                "baselineHeapKiB" to baseline.heapKiB,"peakHeapKiB" to peak.heapKiB,
                "baselineRssKiB" to baseline.rssKiB,"sampledPeakRssKiB" to peak.rssKiB,
                "previousHighWaterKiB" to baseline.highWaterKiB,"highWaterKiB" to peak.highWaterKiB,
                "baselinePssKiB" to baseline.pssKiB,"sampledPeakPssKiB" to peak.pssKiB).toString())
        }
    }
}
