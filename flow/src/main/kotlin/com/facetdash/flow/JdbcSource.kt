package com.facetdash.flow

import java.nio.file.Path
import java.sql.PreparedStatement
import java.sql.ResultSet
import java.sql.Timestamp
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * Streams rows from any JDBC SQL database cursor into a [RowSink], with optional
 * `:watermark` parameter binding and incremental watermark tracking.
 */
object JdbcSource {
    fun stream(
        flowDir: Path,
        jdbcCfg: JdbcConfig,
        activeWatermark: String?,
        mapper: DocumentMapper,
        sink: RowSink
    ) {
        sink.setStage("connecting JDBC", "")
        println("   Connecting to JDBC source...")
        System.out.flush()
        JdbcDriverLoader.openConnection(flowDir, jdbcCfg).use { opened ->
            val conn = opened.connection
            runCatching { conn.autoCommit = false }
            runCatching { conn.isReadOnly = true }

            val hasWatermarkParam = activeWatermark != null && jdbcCfg.query.contains(":watermark")
            val sqlToRun = if (hasWatermarkParam) jdbcCfg.query.replace(":watermark", "?") else jdbcCfg.query

            sink.setStage("executing SQL", "")
            println("   Executing SQL query...")
            System.out.flush()
            val stmt: PreparedStatement = conn.prepareStatement(
                sqlToRun,
                ResultSet.TYPE_FORWARD_ONLY,
                ResultSet.CONCUR_READ_ONLY
            )
            stmt.use { ps ->
                if (jdbcCfg.fetchSize > 0) {
                    runCatching { ps.fetchSize = jdbcCfg.fetchSize }
                }
                if (hasWatermarkParam) {
                    val wm = activeWatermark!!
                    val asLong = wm.toLongOrNull()
                    val asInstant = if (asLong == null && wm.endsWith("Z") && wm.contains('T')) {
                        runCatching { Instant.parse(wm) }.getOrNull()
                    } else null
                    when {
                        asLong != null -> ps.setLong(1, asLong)
                        asInstant != null -> ps.setTimestamp(1, Timestamp.from(asInstant))
                        else -> ps.setString(1, wm)
                    }
                }

                ps.executeQuery().use { rs ->
                    val meta = rs.metaData
                    val colCount = meta.columnCount
                    val headerIndex = HashMap<String, Int>(colCount * 4)
                    for (c in 1..colCount) {
                        val label = meta.getColumnLabel(c).trim()
                        headerIndex[label] = c - 1
                        headerIndex.putIfAbsent(label.lowercase(), c - 1)
                        headerIndex.putIfAbsent((c - 1).toString(), c - 1)
                    }

                    val wmColIdx: Int? = jdbcCfg.watermarkColumn?.let { wmCol ->
                        headerIndex[wmCol] ?: headerIndex[wmCol.lowercase()]
                            ?: error("jdbc.watermark_column '$wmCol' not found in SQL result columns: ${headerIndex.keys}")
                    }

                    val compiled = mapper.compile(headerIndex)
                    sink.setStage("streaming JDBC", "")
                    println("   SQL cursor ready ($colCount columns); streaming rows...")
                    System.out.flush()
                    val rowBuffer = Array(colCount) { "" }
                    val docMap = mapper.newDocMap(compiled.fieldNames.size)

                    while (rs.next()) {
                        for (c in 1..colCount) {
                            rowBuffer[c - 1] = jdbcValueToString(rs.getObject(c))
                        }
                        val wmVal = wmColIdx?.let { rowBuffer[it] }?.takeIf { it.isNotEmpty() }
                        sink.emit("jdbc", rowBuffer, compiled, docMap, wmVal)
                    }
                }
            }
        }
    }

    internal fun jdbcValueToString(value: Any?): String = when (value) {
        null -> ""
        is Timestamp -> value.toInstant().atOffset(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
        is java.sql.Date -> value.toLocalDate().toString()
        else -> value.toString()
    }
}
