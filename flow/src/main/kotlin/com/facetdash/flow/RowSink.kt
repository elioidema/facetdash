package com.facetdash.flow

import com.fasterxml.jackson.core.JsonFactory
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.ByteArrayOutputStream
import java.io.FilterInputStream
import java.io.InputStream
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicLong

class RowStreamStats {
    @Volatile var indexedRows: Long = 0L
    @Volatile var filteredRows: Long = 0L
    @Volatile var badRows: Long = 0L
    var lastLogRows: Long = 0L
    var inBatch: Int = 0
    @Volatile var maxWatermark: String? = null
}

/**
 * Lightweight byte counter wrapping an [InputStream] so file sources can report live
 * read progress percentages without overhead.
 */
class CountingInputStream(input: InputStream) : FilterInputStream(input) {
    private val count = AtomicLong(0L)
    val bytesRead: Long get() = count.get()

    override fun read(): Int {
        val b = super.read()
        if (b >= 0) count.incrementAndGet()
        return b
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        val n = super.read(b, off, len)
        if (n > 0) count.addAndGet(n.toLong())
        return n
    }

    override fun skip(n: Long): Long {
        val skipped = super.skip(n)
        if (skipped > 0) count.addAndGet(skipped)
        return skipped
    }
}

/**
 * Target sink receiving mapped rows from any source adapter (CSV, JSONL, JDBC, command).
 */
interface RowSink {
    val stats: RowStreamStats

    fun emit(
        sourceLabel: String,
        rowBuffer: Array<String>,
        mapping: CompiledMapping,
        docMap: LinkedHashMap<String, Any?>?,
        watermarkValue: String? = null
    )

    fun recordBadRow(sourceLabel: String, message: String?, cause: Throwable)

    fun setStage(stage: String, detail: String = "") {}

    fun setByteProgress(bytesReadProvider: () -> Long, totalBytes: Long) {}

    fun isLimitReached(): Boolean = false
}

/**
 * Offline preview sink used by `flow run <project> --dry-run [--limit N]`.
 * Evaluates all mapping expressions, filters, transforms, and hierarchies, collecting
 * up to [limit] pretty-printed Solr JSON documents without touching Solr.
 */
class DryRunSink(
    private val mapper: DocumentMapper,
    private val limit: Int,
    private val skipBadRows: Boolean
) : RowSink {
    override val stats = RowStreamStats()
    private val jsonFactory = JsonFactory()
    private val prettyMapper = ObjectMapper()
    private val captured = mutableListOf<String>()

    val documents: List<String> get() = captured

    override fun isLimitReached(): Boolean = stats.indexedRows >= limit

    override fun emit(
        sourceLabel: String,
        rowBuffer: Array<String>,
        mapping: CompiledMapping,
        docMap: LinkedHashMap<String, Any?>?,
        watermarkValue: String?
    ) {
        if (isLimitReached()) return
        val baos = ByteArrayOutputStream(512)
        try {
            jsonFactory.createGenerator(baos).use { gen ->
                val outcome = mapper.writeRow(gen, mapping, rowBuffer, docMap)
                if (outcome == MapOutcome.FILTERED) {
                    stats.filteredRows++
                    return
                }
            }
            val rawJson = baos.toString(StandardCharsets.UTF_8)
            val pretty = prettyMapper.writerWithDefaultPrettyPrinter()
                .writeValueAsString(prettyMapper.readTree(rawJson))
            captured.add(pretty)
            stats.indexedRows++
            if (watermarkValue != null) {
                stats.maxWatermark = WatermarkStore.pickMax(stats.maxWatermark, watermarkValue)
            }
        } catch (ex: Exception) {
            recordBadRow(sourceLabel, ex.message, ex)
        }
    }

    override fun recordBadRow(sourceLabel: String, message: String?, cause: Throwable) {
        if (skipBadRows) {
            stats.badRows++
            if (stats.badRows <= 10L) {
                System.err.println("   [WARN] Skipped bad row #${stats.badRows} in $sourceLabel: ${message ?: cause.javaClass.simpleName}")
            }
        } else {
            throw RuntimeException("Failed mapping row at $sourceLabel: ${message ?: cause.javaClass.simpleName}", cause)
        }
    }
}
