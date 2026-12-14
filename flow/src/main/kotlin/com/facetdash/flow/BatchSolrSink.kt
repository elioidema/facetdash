package com.facetdash.flow

import com.fasterxml.jackson.core.JsonFactory
import com.fasterxml.jackson.core.JsonGenerator
import java.io.ByteArrayOutputStream
import java.util.Locale
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Multi-threaded batch Solr sink backed by a bounded queue.
 *
 * Workers catch per-batch errors inside their loop and enqueueing uses timed offers that
 * re-check [workerError], preventing the producer-queue deadlock if all workers fail.
 */
class BatchSolrSink(
    private val solr: SolrHttpClient,
    private val targetCore: String,
    private val mapper: DocumentMapper,
    batchSize: Int,
    threads: Int,
    private val skipBadRows: Boolean,
    private val startNs: Long = System.nanoTime()
) : RowSink {

    override val stats = RowStreamStats()

    private val effectiveThreads = threads.coerceAtLeast(1)
    private val effectiveBatchSize = batchSize.coerceAtLeast(100)
    private val jsonFactory = JsonFactory()
    private val sentinel = ByteArray(0)
    private val queue = ArrayBlockingQueue<ByteArray>(effectiveThreads * 2)
    private val workerError = AtomicReference<Throwable?>(null)
    private val executor = Executors.newFixedThreadPool(effectiveThreads)

    private val baos = ByteArrayOutputStream(effectiveBatchSize * 256)
    private var gen: JsonGenerator = startBatch(baos)

    init {
        repeat(effectiveThreads) {
            executor.submit {
                try {
                    while (!Thread.currentThread().isInterrupted) {
                        val batch = queue.take()
                        if (batch === sentinel) {
                            queue.offer(sentinel)
                            break
                        }
                        if (workerError.get() != null) continue
                        try {
                            solr.postJsonBatch(targetCore, batch)
                        } catch (t: Throwable) {
                            workerError.compareAndSet(null, t)
                        }
                    }
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            }
        }
    }

    override fun emit(
        sourceLabel: String,
        rowBuffer: Array<String>,
        mapping: CompiledMapping,
        docMap: LinkedHashMap<String, Any?>?,
        watermarkValue: String?
    ) {
        workerError.get()?.let { throw it }
        try {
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

            if (stats.inBatch >= effectiveBatchSize) {
                gen.writeEndArray()
                gen.close()
                enqueueBatch(baos.toByteArray())
                baos.reset()
                gen = startBatch(baos)
                stats.inBatch = 0

                if (stats.indexedRows - stats.lastLogRows >= 250_000) {
                    val elapsedSec = (System.nanoTime() - startNs) / 1_000_000_000.0
                    println(
                        String.format(
                            Locale.US,
                            "   [%,10d rows] %,8.0f docs/sec | elapsed %.1fs",
                            stats.indexedRows, stats.indexedRows / elapsedSec, elapsedSec
                        )
                    )
                    stats.lastLogRows = stats.indexedRows
                }
            }
        } catch (ex: Exception) {
            if (!skipBadRows) throw ex
            stats.badRows++
            if (stats.badRows <= 5) {
                System.err.println("   [WARN] Skipped bad row #${stats.badRows} in $sourceLabel: ${ex.message}")
            }
        }
    }

    override fun recordBadRow(sourceLabel: String, message: String?, cause: Throwable) {
        if (!skipBadRows) {
            throw RuntimeException("Invalid row at $sourceLabel: $message", cause)
        }
        stats.badRows++
        if (stats.badRows <= 5) {
            System.err.println("   [WARN] Skipped bad row #${stats.badRows} in $sourceLabel: $message")
        }
    }

    fun finish() {
        if (stats.inBatch > 0) {
            gen.writeEndArray()
            gen.close()
            enqueueBatch(baos.toByteArray())
            stats.inBatch = 0
        } else {
            runCatching { gen.close() }
        }

        if (workerError.get() == null) {
            enqueueSentinel()
            executor.shutdown()
            executor.awaitTermination(30, TimeUnit.MINUTES)
        } else {
            queue.clear()
            executor.shutdownNow()
            executor.awaitTermination(30, TimeUnit.SECONDS)
        }

        workerError.get()?.let { err ->
            throw RuntimeException("Indexing failed", err)
        }
    }

    fun abort() {
        runCatching { gen.close() }
        queue.clear()
        executor.shutdownNow()
        runCatching { executor.awaitTermination(10, TimeUnit.SECONDS) }
    }

    private fun enqueueBatch(bytes: ByteArray) {
        while (true) {
            workerError.get()?.let { throw RuntimeException("Indexing failed", it) }
            if (queue.offer(bytes, 100, TimeUnit.MILLISECONDS)) return
        }
    }

    private fun enqueueSentinel() {
        while (workerError.get() == null) {
            if (queue.offer(sentinel, 100, TimeUnit.MILLISECONDS)) return
        }
    }

    private fun startBatch(out: ByteArrayOutputStream): JsonGenerator {
        val g = jsonFactory.createGenerator(out)
        g.writeStartArray()
        return g
    }
}
