package com.facetdash.flow

import java.io.FilterInputStream
import java.io.InputStream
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
}
