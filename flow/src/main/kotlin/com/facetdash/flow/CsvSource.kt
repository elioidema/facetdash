package com.facetdash.flow

import de.siegmar.fastcsv.reader.CsvReader
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.InputStreamReader
import java.nio.charset.Charset
import java.nio.file.FileSystems
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale

object CsvFileResolver {
    fun resolve(flowDir: Path, pattern: String): List<Path> {
        val hasGlob = pattern.contains('*') || pattern.contains('?') || pattern.contains('[')
        if (!hasGlob) {
            val single = flowDir.resolve(pattern).normalize()
            require(Files.exists(single)) { "Source file not found: $single" }
            return listOf(single)
        }

        val normalized = pattern.replace('\\', '/')
        val firstWildcard = normalized.indexOfFirst { it == '*' || it == '?' || it == '[' }
        val lastSlashBeforeWild = normalized.lastIndexOf('/', firstWildcard)
        val baseDir = if (lastSlashBeforeWild >= 0) {
            flowDir.resolve(normalized.substring(0, lastSlashBeforeWild)).normalize()
        } else {
            flowDir.normalize()
        }
        val globTail = if (lastSlashBeforeWild >= 0) normalized.substring(lastSlashBeforeWild + 1) else normalized
        require(Files.exists(baseDir)) { "Source directory not found: $baseDir" }

        val matcher = FileSystems.getDefault().getPathMatcher("glob:$globTail")
        val matched = Files.walk(baseDir).use { stream ->
            stream
                .filter { Files.isRegularFile(it) }
                .filter { p ->
                    val rel = baseDir.relativize(p)
                    matcher.matches(rel) || matcher.matches(p.fileName)
                }
                .sorted()
                .toList()
        }
        require(matched.isNotEmpty()) { "No source files matched pattern '$pattern' under $baseDir" }
        return matched
    }
}

/**
 * Streams one or more CSV files via FastCSV into a [RowSink], with UTF-8 BOM stripping,
 * byte-level progress reporting, and line-numbered error diagnostics.
 */
object CsvSource {
    fun stream(
        csvCfg: CsvConfig,
        csvFiles: List<Path>,
        mapper: DocumentMapper,
        sink: RowSink,
        maxBufferSize: Int? = null
    ) {
        val delimiter = csvCfg.delimiter.firstOrNull() ?: ','
        val quoteChar = csvCfg.quote.firstOrNull() ?: '"'
        val charset = Charset.forName(csvCfg.charset)
        val totalBytesAll = csvFiles.sumOf { Files.size(it) }
        var completedBytes = 0L

        for ((fileIdx, csvPath) in csvFiles.withIndex()) {
            if (sink.isLimitReached()) break
            val fileSize = Files.size(csvPath)
            val fileName = csvPath.fileName.toString()
            sink.setStage("reading CSV", fileName)

            val countingStream = CountingInputStream(BufferedInputStream(Files.newInputStream(csvPath), 65_536))
            val baseBytes = completedBytes
            sink.setByteProgress({ baseBytes + countingStream.bytesRead }, totalBytesAll)

            BufferedReader(InputStreamReader(countingStream, charset), 65_536).use { reader ->
                val csvBuilder = CsvReader.builder()
                    .fieldSeparator(delimiter)
                    .quoteCharacter(quoteChar)
                    .skipEmptyLines(csvCfg.skipEmptyLines)
                if (maxBufferSize != null) csvBuilder.maxBufferSize(maxBufferSize)
                val csvReader = csvBuilder.ofCsvRecord(reader)

                val iterator = csvReader.iterator()
                var lastLine = 1L
                try {
                    if (!iterator.hasNext()) {
                        println("   Skipping empty CSV [${fileIdx + 1}/${csvFiles.size}]: $fileName")
                        System.out.flush()
                        return@use
                    }

                    val headerIndex = HashMap<String, Int>()
                    var firstDataRecord: de.siegmar.fastcsv.reader.CsvRecord? = null
                    val colCount: Int

                    if (csvCfg.hasHeader) {
                        val headerRecord = iterator.next()
                        lastLine = headerRecord.startingLineNumber
                        colCount = headerRecord.fieldCount
                        for (i in 0 until colCount) {
                            val rawCol = headerRecord.getField(i)
                            val cleanCol = if (i == 0) rawCol.removePrefix("\uFEFF").trim() else rawCol.trim()
                            headerIndex[cleanCol] = i
                        }
                    } else {
                        firstDataRecord = iterator.next()
                        lastLine = firstDataRecord.startingLineNumber
                        colCount = firstDataRecord.fieldCount
                        for (i in 0 until colCount) {
                            headerIndex[i.toString()] = i
                        }
                    }

                    println(
                        String.format(
                            Locale.US,
                            "   Reading CSV [%d/%d]: %s (%.2f MB, %d cols, delim='%s')",
                            fileIdx + 1, csvFiles.size, fileName, fileSize / 1_048_576.0, colCount, delimiter
                        )
                    )
                    System.out.flush()

                    val compiled = mapper.compile(headerIndex)
                    var rowBuffer = Array(colCount) { "" }
                    val docMap = mapper.newDocMap(compiled.fieldNames.size)

                    fun feed(rec: de.siegmar.fastcsv.reader.CsvRecord, stripBomOnFirst: Boolean = false) {
                        lastLine = rec.startingLineNumber
                        if (rec.fieldCount > rowBuffer.size) rowBuffer = Array(rec.fieldCount) { "" }
                        for (i in 0 until rec.fieldCount) {
                            val v = rec.getField(i)
                            rowBuffer[i] = if (stripBomOnFirst && i == 0) v.removePrefix("\uFEFF") else v
                        }
                        for (i in rec.fieldCount until rowBuffer.size) rowBuffer[i] = ""
                        sink.emit("$fileName:line $lastLine", rowBuffer, compiled, docMap)
                    }

                    firstDataRecord?.let { feed(it, stripBomOnFirst = true) }
                    while (!sink.isLimitReached() && iterator.hasNext()) {
                        feed(iterator.next())
                    }
                } catch (ex: Exception) {
                    val msg = ex.message ?: ex.javaClass.simpleName
                    if (msg.contains("Indexing failed") || msg.contains("Failed mapping row at")) {
                        throw ex
                    }
                    val quoteHint = if (
                        msg.contains("quote", ignoreCase = true) ||
                        msg.contains("EOF", ignoreCase = true) ||
                        msg.contains("buffer", ignoreCase = true) ||
                        ex.javaClass.simpleName.contains("CsvParse")
                    ) {
                        " (Check csv.quote='$quoteChar', csv.delimiter='$delimiter', or unescaped quotes in the file.)"
                    } else ""
                    throw RuntimeException("CSV parse error in $fileName near line $lastLine: $msg$quoteHint", ex)
                }
            }
            completedBytes += fileSize
        }
    }
}
