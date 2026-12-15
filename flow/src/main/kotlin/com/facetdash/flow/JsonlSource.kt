package com.facetdash.flow

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.InputStreamReader
import java.nio.charset.Charset
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale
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
        val totalBytesAll = jsonlFiles.sumOf { Files.size(it) }
        var completedBytes = 0L

        for ((idx, file) in jsonlFiles.withIndex()) {
            if (sink.isLimitReached()) break
            val fileSize = Files.size(file)
            val fileName = file.fileName.toString()
            sink.setStage("reading JSONL", fileName)
            println(String.format(Locale.US, "   Reading JSONL [%d/%d]: %s (%.2f MB)", idx + 1, jsonlFiles.size, fileName, fileSize / 1_048_576.0))
            System.out.flush()

            val countingStream = CountingInputStream(BufferedInputStream(Files.newInputStream(file), 65_536))
            val baseBytes = completedBytes
            sink.setByteProgress({ baseBytes + countingStream.bytesRead }, totalBytesAll)

            BufferedReader(InputStreamReader(countingStream, charset), 65_536).use { reader ->
                streamReader(
                    reader = reader,
                    sourceLabel = fileName,
                    mapper = mapper,
                    sink = sink,
                    watermarkPath = null,
                    stopRequested = null,
                    maxEvents = 0L
                )
            }
            completedBytes += fileSize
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
            if (sink.isLimitReached() || (maxEvents > 0 && sink.stats.indexedRows >= maxEvents)) return true
            val line = reader.readLine() ?: return false
            lineNum++
            if (line.isBlank()) continue
            var wmVal: String?
            try {
                val root = jsonMapper.readTree(line)
                for (i in keyList.indices) {
                    rowBuffer[i] = resolveJsonPath(root, keyList[i])
                }
                wmVal = watermarkPath?.let { resolveJsonPath(root, it) }?.takeIf { it.isNotEmpty() }
            } catch (ex: Exception) {
                sink.recordBadRow("$sourceLabel:$lineNum", ex.message, ex)
                continue
            }
            // Emit OUTSIDE JSON parse try/catch so Solr sink failures are never swallowed as bad JSON
            sink.emit("$sourceLabel:$lineNum", rowBuffer, compiled, docMap, wmVal)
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
