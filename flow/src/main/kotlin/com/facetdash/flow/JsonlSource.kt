package com.facetdash.flow

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.BufferedReader
import java.nio.charset.Charset
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Streams JSONL / NDJSON files, stdin, or subprocess stdout into a [RowSink].
 */
object JsonlSource {
    private val jsonMapper = ObjectMapper()

    fun streamFiles(
        jsonlCfg: JsonlConfig,
        jsonlFiles: List<Path>,
        mapper: DocumentMapper,
        sink: RowSink
    ) {
        val charset = Charset.forName(jsonlCfg.charset)
        for (file in jsonlFiles) {
            Files.newBufferedReader(file, charset).use { reader ->
                streamReader(
                    reader = reader,
                    sourceLabel = file.fileName.toString(),
                    mapper = mapper,
                    sink = sink,
                    watermarkPath = null,
                    stopRequested = null,
                    maxEvents = 0L
                )
            }
        }
    }

    fun streamReader(
        reader: BufferedReader,
        sourceLabel: String,
        mapper: DocumentMapper,
        sink: RowSink,
        watermarkPath: String? = null,
        stopRequested: AtomicBoolean? = null,
        maxEvents: Long = 0L
    ): Boolean {
        val keyList = mapper.extractReferencedKeys()
        val headerIndex = HashMap<String, Int>(keyList.size * 2)
        keyList.forEachIndexed { idx, key -> headerIndex[key] = idx }
        val compiled = mapper.compile(headerIndex)
        val rowBuffer = Array(keyList.size) { "" }
        val docMap = mapper.newDocMap(compiled.fieldNames.size)

        var lineNum = 0L
        while (true) {
            if (stopRequested?.get() == true) return true
            if (maxEvents > 0 && sink.stats.indexedRows >= maxEvents) return true
            val line = reader.readLine() ?: return false
            lineNum++
            if (line.isBlank()) continue
            try {
                val root = jsonMapper.readTree(line)
                for (i in keyList.indices) {
                    rowBuffer[i] = resolveJsonPath(root, keyList[i])
                }
                val wmVal = watermarkPath?.let { resolveJsonPath(root, it) }?.takeIf { it.isNotEmpty() }
                sink.emit("$sourceLabel:$lineNum", rowBuffer, compiled, docMap, wmVal)
            } catch (ex: Exception) {
                sink.recordBadRow("$sourceLabel:$lineNum", ex.message, ex)
            }
        }
    }

    fun resolveJsonPath(root: JsonNode, dotPath: String): String {
        var cur: JsonNode? = root
        for (part in dotPath.split('.')) {
            val node = cur ?: return ""
            cur = if (node.isArray) {
                val idx = part.toIntOrNull() ?: return ""
                node.get(idx)
            } else {
                node.get(part)
            } ?: return ""
        }
        if (cur == null || cur.isNull || cur.isMissingNode) return ""
        return if (cur.isValueNode) cur.asText() else cur.toString()
    }
}
