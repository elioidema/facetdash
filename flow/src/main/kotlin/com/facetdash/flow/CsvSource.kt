package com.facetdash.flow

import de.siegmar.fastcsv.reader.CsvReader
import java.nio.charset.Charset
import java.nio.file.FileSystems
import java.nio.file.Files
import java.nio.file.Path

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
 * Streams one or more CSV files via FastCSV into a [RowSink].
 */
object CsvSource {
    fun stream(
        csvCfg: CsvConfig,
        csvFiles: List<Path>,
        mapper: DocumentMapper,
        sink: RowSink
    ) {
        val delimiter = csvCfg.delimiter.firstOrNull() ?: ','
        val charset = Charset.forName(csvCfg.charset)

        for (csvPath in csvFiles) {
            Files.newBufferedReader(csvPath, charset).use { reader ->
                val csvReader = CsvReader.builder()
                    .fieldSeparator(delimiter)
                    .ofCsvRecord(reader)

                val iterator = csvReader.iterator()
                if (!iterator.hasNext()) return@use

                val headerIndex = HashMap<String, Int>()
                var firstDataRecord: de.siegmar.fastcsv.reader.CsvRecord? = null
                val colCount: Int

                if (csvCfg.hasHeader) {
                    val headerRecord = iterator.next()
                    colCount = headerRecord.fieldCount
                    for (i in 0 until colCount) {
                        headerIndex[headerRecord.getField(i).trim()] = i
                    }
                } else {
                    firstDataRecord = iterator.next()
                    colCount = firstDataRecord.fieldCount
                    for (i in 0 until colCount) {
                        headerIndex[i.toString()] = i
                    }
                }

                val compiled = mapper.compile(headerIndex)
                var rowBuffer = Array(colCount) { "" }
                val docMap = mapper.newDocMap(compiled.fieldNames.size)

                fun feed(rec: de.siegmar.fastcsv.reader.CsvRecord) {
                    if (rec.fieldCount > rowBuffer.size) rowBuffer = Array(rec.fieldCount) { "" }
                    for (i in 0 until rec.fieldCount) rowBuffer[i] = rec.getField(i)
                    for (i in rec.fieldCount until rowBuffer.size) rowBuffer[i] = ""
                    sink.emit(csvPath.fileName.toString(), rowBuffer, compiled, docMap)
                }

                firstDataRecord?.let { feed(it) }
                while (iterator.hasNext()) feed(iterator.next())
            }
        }
    }
}
