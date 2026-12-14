package com.facetdash.flow

import com.fasterxml.jackson.core.JsonFactory
import com.fasterxml.jackson.core.JsonGenerator
import java.io.ByteArrayOutputStream
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Near-real-time micro-batch Solr sink with periodic soft-commits and monotonic watermark
 * persistence.
 *
 * Enforces a strict lock ordering (`flushLock -> batchLock`) so periodic flushes and
 * batch-threshold flushes are strictly serialized and watermarks can never regress.
 */
class StreamingSolrSink(
    private val solr: SolrHttpClient,
    private val projectName: String,
    private val mapper: DocumentMapper,
    private val watermarkStore: WatermarkStore,
    flushBatchSize: Int,
    flushIntervalMs: Long,
    private val skipBadRows: Boolean,
    private val startNs: Long = System.nanoTime()
) : RowSink {

    override val stats = RowStreamStats()

    private val effectiveFlushBatchSize = flushBatchSize.coerceAtLeast(1)
    private val effectiveFlushIntervalMs = flushIntervalMs.coerceAtLeast(100L)
    private val jsonFactory = JsonFactory()
    private val batchLock = Any()
    private val flushLock = Any()
    private val baos = ByteArrayOutputStream(effectiveFlushBatchSize * 256)
    private var gen: JsonGenerator = startBatch(baos)
    @Volatile private var lastSavedWatermark: String? = null
    private val flushError = AtomicReference<Throwable?>(null)

    private val scheduler = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "facetdash-stream-flusher").apply { isDaemon = true }
    }

    init {
        scheduler.scheduleWithFixedDelay({
            try {
                if (flushError.get() == null) flushIfNonEmpty(softCommit = true)
            } catch (t: Throwable) {
                flushError.compareAndSet(null, t)
            }
        }, effectiveFlushIntervalMs, effectiveFlushIntervalMs, TimeUnit.MILLISECONDS)
    }

    override fun emit(
        sourceLabel: String,
        rowBuffer: Array<String>,
        mapping: CompiledMapping,
        docMap: LinkedHashMap<String, Any?>?,
        watermarkValue: String?
    ) {
        flushError.get()?.let { throw it }
        try {
            var shouldFlush = false
            synchronized(batchLock) {
                if (!watermarkValue.isNullOrEmpty()) {
                    stats.maxWatermark = WatermarkStore.pickMax(stats.maxWatermark, watermarkValue)
                }
                val outcome = mapper.writeRow(gen, mapping, rowBuffer, docMap)
                if (outcome == MapOutcome.FILTERED) {
                    stats.filteredRows++
                    return
                }
                stats.inBatch++
                stats.indexedRows++
                if (stats.inBatch >= effectiveFlushBatchSize) shouldFlush = true
            }
            if (shouldFlush) flushIfNonEmpty(softCommit = true)
        } catch (ex: Exception) {
            if (!skipBadRows) throw ex
            stats.badRows++
            if (stats.badRows <= 5) {
                System.err.println("   [WARN] Skipped bad stream row #${stats.badRows} in $sourceLabel: ${ex.message}")
            }
        }
    }

    override fun recordBadRow(sourceLabel: String, message: String?, cause: Throwable) {
        if (!skipBadRows) {
            throw RuntimeException("Invalid row at $sourceLabel: $message", cause)
        }
        stats.badRows++
        if (stats.badRows <= 5) {
            System.err.println("   [WARN] Skipped bad stream row #${stats.badRows} in $sourceLabel: $message")
        }
    }

    fun flushIfNonEmpty(softCommit: Boolean) {
        synchronized(flushLock) {
            val payload: ByteArray
            val count: Int
            val totalIndexed: Long
            val wmSnapshot: String?
            synchronized(batchLock) {
                if (stats.inBatch <= 0) return
                gen.writeEndArray()
                gen.close()
                payload = baos.toByteArray()
                count = stats.inBatch
                totalIndexed = stats.indexedRows
                wmSnapshot = stats.maxWatermark
                baos.reset()
                gen = startBatch(baos)
                stats.inBatch = 0
            }

            solr.postJsonBatch(projectName, payload, softCommit = softCommit)
            if (wmSnapshot != null) {
                val nextWm = WatermarkStore.pickMax(lastSavedWatermark, wmSnapshot)
                if (nextWm != lastSavedWatermark) {
                    watermarkStore.save(nextWm)
                    lastSavedWatermark = nextWm
                }
            }
            val elapsedSec = (System.nanoTime() - startNs) / 1_000_000_000.0
            println(
                String.format(
                    Locale.US,
                    "   [stream] flushed %d doc(s) (total: %,d | elapsed %.1fs)",
                    count, totalIndexed, elapsedSec
                )
            )
        }
    }

    data class CloseResult(
        val commitSeconds: Double,
        val savedWatermark: String?
    )

    fun closeAndCommit(watermarkColumn: String?): CloseResult {
        scheduler.shutdownNow()
        runCatching { scheduler.awaitTermination(5, TimeUnit.SECONDS) }

        var commitSec = 0.0
        flushIfNonEmpty(softCommit = false)
        synchronized(batchLock) { runCatching { gen.close() } }

        if (stats.indexedRows > 0) {
            val c0 = System.nanoTime()
            solr.commit(projectName)
            commitSec = (System.nanoTime() - c0) / 1_000_000_000.0
        }

        flushError.get()?.let { throw RuntimeException("Streaming flush failed", it) }

        val finalWm = synchronized(flushLock) {
            val latest = stats.maxWatermark
            val candidate = if (latest != null) WatermarkStore.pickMax(lastSavedWatermark, latest) else lastSavedWatermark
            if (candidate != null && candidate != lastSavedWatermark) {
                watermarkStore.save(candidate)
                lastSavedWatermark = candidate
                println("   Updated watermark ($watermarkColumn) -> $candidate")
            }
            candidate
        }

        return CloseResult(commitSec, finalWm)
    }

    private fun startBatch(out: ByteArrayOutputStream): JsonGenerator {
        val g = jsonFactory.createGenerator(out)
        g.writeStartArray()
        return g
    }
}
