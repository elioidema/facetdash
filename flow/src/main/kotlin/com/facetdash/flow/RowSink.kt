package com.facetdash.flow

class RowStreamStats {
    @Volatile var indexedRows: Long = 0L
    @Volatile var filteredRows: Long = 0L
    @Volatile var badRows: Long = 0L
    var lastLogRows: Long = 0L
    var inBatch: Int = 0
    @Volatile var maxWatermark: String? = null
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
}
