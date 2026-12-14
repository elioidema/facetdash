package com.facetdash.flow

import com.fasterxml.jackson.core.JsonFactory
import com.fasterxml.jackson.core.JsonGenerator
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.ByteArrayOutputStream
import java.util.Locale
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Multi-threaded batch Solr sink backed by a bounded queue.
 *
 * Features:
 *   - Non-deadlocking worker error handling (errors caught per batch; timed offer re-checks workerError)
 *   - Immediate stderr reporting whenever Solr rejects a batch
 *   - Periodic live CLI progress heartbeat (rows read, docs acked by Solr, batches, optional % bytes, bad/filtered counts)
 */
class BatchSolrSink(
    private val solr: SolrHttpClient,
    private val targetCore: String,
    private val mapper: DocumentMapper,
    batchSize: Int,
    threads: Int,
    private val skipBadRows: Boolean,
    private val startNs: Long = System.nanoTime(),
    progressIntervalMs: Long = 3_000L
) : RowSink {

    private data class QueuedBatch(
        val batchNumber: Long,
        val docCount: Int,
        val payload: ByteArray
    )

    override val stats = RowStreamStats()

    private val effectiveThreads = threads.coerceAtLeast(1)
    private val effectiveBatchSize = batchSize.coerceAtLeast(100)
    private val jsonFactory = JsonFactory()
    private val sentinel = QueuedBatch(-1L, 0, ByteArray(0))
    private val queue = ArrayBlockingQueue<QueuedBatch>(effectiveThreads * 2)
    private val workerError = AtomicReference<Throwable?>(null)
    private val executor = Executors.newFixedThreadPool(effectiveThreads)

    private val batchesQueued = AtomicLong(0L)
    private val batchesAcked = AtomicLong(0L)
    private val docsAcked = AtomicLong(0L)
    private val currentStage = AtomicReference("reading")
    private val currentDetail = AtomicReference("")
    @Volatile private var bytesReadProvider: (() -> Long)? = null
    @Volatile private var totalBytes: Long = -1L

    private val baos = ByteArrayOutputStream(effectiveBatchSize * 256)
    private var gen: JsonGenerator = startBatch(baos)

    private val progressScheduler = if (progressIntervalMs > 0) {
        Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "facetdash-batch-progress").apply { isDaemon = true }
        }.also { sched ->
            sched.scheduleWithFixedDelay(
                { runCatching { printProgressLine() } },
                progressIntervalMs,
                progressIntervalMs,
                TimeUnit.MILLISECONDS
            )
        }
    } else null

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
                            solr.postJsonBatch(targetCore, batch.payload)
                            batchesAcked.incrementAndGet()
                            docsAcked.addAndGet(batch.docCount.toLong())
                        } catch (t: Throwable) {
                            if (workerError.compareAndSet(null, t)) {
                                System.err.println(
                                    "   [ERROR] Solr rejected batch #${batch.batchNumber} (${batch.docCount} docs): ${summarizeError(t)}"
                                )
                                System.err.flush()
                            }
                        }
                    }
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                }
            }
        }
    }

    override fun setStage(stage: String, detail: String) {
        currentStage.set(stage)
        currentDetail.set(detail)
    }

    override fun setByteProgress(bytesReadProvider: () -> Long, totalBytes: Long) {
        this.bytesReadProvider = bytesReadProvider
        this.totalBytes = totalBytes
    }

    override fun emit(
        sourceLabel: String,
        rowBuffer: Array<String>,
        mapping: CompiledMapping,
        docMap: LinkedHashMap<String, Any?>?,
        watermarkValue: String?
    ) {
        workerError.get()?.let { throw RuntimeException("Indexing failed: ${summarizeError(it)}", it) }

        var batchToEnqueue: QueuedBatch? = null
        try {
            val outcome = mapper.writeRow(gen, mapping, rowBuffer, docMap)
            if (outcome == MapOutcome.FILTERED) {
                stats.filteredRows++
                return
            }
            if (!watermarkValue.isNullOrEmpty()) {
                stats.maxWatermark = WatermarkStore.pickMax(stats.maxWatermark, watermarkValue)
            }
            stats.inBatch++
            stats.indexedRows++

            if (stats.inBatch >= effectiveBatchSize) {
                gen.writeEndArray()
                gen.close()
                val batchNum = batchesQueued.incrementAndGet()
                batchToEnqueue = QueuedBatch(batchNum, stats.inBatch, baos.toByteArray())
                baos.reset()
                gen = startBatch(baos)
                stats.inBatch = 0
            }
        } catch (ex: Exception) {
            if (!skipBadRows) {
                throw RuntimeException("Failed mapping row at $sourceLabel: ${ex.message}", ex)
            }
            logBadRow(sourceLabel, ex.message)
            return
        }

        // Enqueue OUTSIDE the skipBadRows catch so Solr worker failures are never swallowed as bad rows
        if (batchToEnqueue != null) {
            enqueueBatch(batchToEnqueue)
        }
    }

    override fun recordBadRow(sourceLabel: String, message: String?, cause: Throwable) {
        if (!skipBadRows) {
            throw RuntimeException("Invalid row at $sourceLabel: $message", cause)
        }
        logBadRow(sourceLabel, message)
    }

    private fun logBadRow(sourceLabel: String, message: String?) {
        stats.badRows++
        val n = stats.badRows
        if (n <= 5 || n == 100L || n == 1_000L || (n % 10_000L == 0L)) {
            System.err.println("   [WARN] Skipped bad row #$n in $sourceLabel: $message")
            System.err.flush()
        }
    }

    fun finish() {
        try {
            if (stats.inBatch > 0) {
                gen.writeEndArray()
                gen.close()
                val batchNum = batchesQueued.incrementAndGet()
                val finalBatch = QueuedBatch(batchNum, stats.inBatch, baos.toByteArray())
                stats.inBatch = 0
                enqueueBatch(finalBatch)
            } else {
                runCatching { gen.close() }
            }

            val remaining = batchesQueued.get() - batchesAcked.get()
            setStage("draining", "")
            if (remaining > 0 && workerError.get() == null) {
                println(
                    String.format(
                        Locale.US,
                        "   Finished reading %,d rows; waiting for %,d remaining Solr batch(es)...",
                        stats.indexedRows, remaining
                    )
                )
                System.out.flush()
            }

            if (workerError.get() == null) {
                enqueueSentinel()
            }
            if (workerError.get() == null) {
                executor.shutdown()
                while (!executor.awaitTermination(500, TimeUnit.MILLISECONDS)) {
                    if (workerError.get() != null) {
                        queue.clear()
                        executor.shutdownNow()
                        break
                    }
                }
            } else {
                queue.clear()
                executor.shutdownNow()
                executor.awaitTermination(30, TimeUnit.SECONDS)
            }

            workerError.get()?.let { err ->
                throw RuntimeException("Indexing failed: ${summarizeError(err)}", err)
            }
        } finally {
            stopProgressScheduler()
        }
    }

    fun abort() {
        stopProgressScheduler()
        runCatching { gen.close() }
        queue.clear()
        executor.shutdownNow()
        runCatching { executor.awaitTermination(10, TimeUnit.SECONDS) }
    }

    private fun stopProgressScheduler() {
        progressScheduler?.shutdownNow()
    }

    internal fun formatProgressLine(nowNs: Long = System.nanoTime()): String {
        val elapsedSec = ((nowNs - startNs) / 1_000_000_000.0).coerceAtLeast(0.001)
        val readRows = stats.indexedRows
        val ackedDocs = docsAcked.get()
        val queuedBatches = batchesQueued.get()
        val ackedBatches = batchesAcked.get()
        val inFlight = (queuedBatches - ackedBatches).coerceAtLeast(0L)
        val stage = currentStage.get()
        val detail = currentDetail.get()

        val pctPart = bytesReadProvider?.let { provider ->
            val total = totalBytes
            if (total > 0) {
                val pct = (provider().coerceAtMost(total) * 100.0 / total)
                String.format(Locale.US, " | %.1f%%", pct)
            } else ""
        } ?: ""

        val extras = buildString {
            if (stats.filteredRows > 0) append(String.format(Locale.US, " | filtered: %,d", stats.filteredRows))
            if (stats.badRows > 0) append(String.format(Locale.US, " | bad: %,d", stats.badRows))
        }

        if (stage == "draining") {
            return String.format(
                Locale.US,
                "   [progress] draining Solr batches: %,d/%,d done (%,d in flight) | %,d/%,d docs acked%s | %.1fs",
                ackedBatches, queuedBatches, inFlight, ackedDocs, readRows, extras, elapsedSec
            )
        }

        val rate = readRows / elapsedSec
        val stageLabel = if (detail.isNotEmpty()) "$stage $detail" else stage
        return if (readRows == 0L && stats.filteredRows == 0L && stats.badRows == 0L) {
            String.format(
                Locale.US,
                "   [progress] %s... (0 rows so far%s | %.1fs)",
                stageLabel, pctPart, elapsedSec
            )
        } else {
            String.format(
                Locale.US,
                "   [progress] %,d rows read | %,d acked by Solr (%,d/%,d batches, %,d queued)%s | %,8.0f rows/s%s | %.1fs",
                readRows, ackedDocs, ackedBatches, queuedBatches, inFlight, pctPart, rate, extras, elapsedSec
            )
        }
    }

    private fun printProgressLine() {
        println(formatProgressLine())
        System.out.flush()
    }

    private fun enqueueBatch(batch: QueuedBatch) {
        while (true) {
            workerError.get()?.let { throw RuntimeException("Indexing failed: ${summarizeError(it)}", it) }
            if (queue.offer(batch, 100, TimeUnit.MILLISECONDS)) return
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

    companion object {
        private val errorJsonMapper = ObjectMapper()

        /**
         * Extracts a concise human-readable message from a Solr error response or exception.
         */
        fun summarizeError(t: Throwable): String {
            val raw = t.message?.trim().orEmpty().ifEmpty { t.javaClass.simpleName }
            val jsonStart = raw.indexOf('{')
            if (jsonStart >= 0) {
                val prefix = raw.substring(0, jsonStart).trim().trimEnd(':')
                val parsedMsg = runCatching {
                    errorJsonMapper.readTree(raw.substring(jsonStart)).path("error").path("msg").asText("")
                }.getOrNull()?.trim()
                if (!parsedMsg.isNullOrEmpty()) {
                    return if (prefix.isNotEmpty()) "$prefix: $parsedMsg" else parsedMsg
                }
            }
            return if (raw.length > 400) raw.substring(0, 400) + "..." else raw
        }
    }
}
