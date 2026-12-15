package com.facetdash.flow

import java.nio.file.Path
import java.sql.PreparedStatement
import java.sql.ResultSet
import java.sql.Time
import java.sql.Timestamp
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

/**
 * Streams rows from any JDBC SQL database cursor into a [RowSink], with word-boundary
 * `:watermark` parameter binding across all occurrences and JDBC 4.2 temporal conversion.
 */
object JdbcSource {
    private val WATERMARK_PARAM_RE = Regex(""":watermark\b""")

    internal fun rewriteWatermarkSql(sql: String): Pair<String, Int> {
        var count = 0
        val rewritten = WATERMARK_PARAM_RE.replace(sql) {
            count++
            "?"
        }
        return rewritten to count
    }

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

            val (sqlToRun, watermarkParamCount) = if (activeWatermark != null) {
                rewriteWatermarkSql(jdbcCfg.query)
            } else {
                jdbcCfg.query to 0
            }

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
                if (watermarkParamCount > 0 && activeWatermark != null) {
                    val asLong = activeWatermark.toLongOrNull()
                    val asInstant = if (asLong == null && activeWatermark.endsWith("Z") && activeWatermark.contains('T')) {
                        runCatching { Instant.parse(activeWatermark) }.getOrNull()
                    } else null
                    for (paramIdx in 1..watermarkParamCount) {
                        when {
                            asLong != null -> ps.setLong(paramIdx, asLong)
                            asInstant != null -> ps.setTimestamp(paramIdx, Timestamp.from(asInstant))
                            else -> ps.setString(paramIdx, activeWatermark)
                        }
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

                    while (!sink.isLimitReached() && rs.next()) {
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
        is Instant -> value.atOffset(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
        is OffsetDateTime -> value.toInstant().atOffset(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
        is ZonedDateTime -> value.toInstant().atOffset(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
        is LocalDateTime -> value.atOffset(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
        is LocalDate -> value.toString()
        is java.sql.Date -> value.toLocalDate().toString()
        is Time -> value.toLocalTime().toString()
        else -> value.toString()
    }
}
