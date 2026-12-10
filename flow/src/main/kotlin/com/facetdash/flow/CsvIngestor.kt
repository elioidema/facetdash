package com.facetdash.flow

import com.fasterxml.jackson.core.JsonFactory
import com.fasterxml.jackson.core.JsonGenerator
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import de.siegmar.fastcsv.reader.CsvReader
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.InputStreamReader
import java.nio.charset.Charset
import java.nio.charset.StandardCharsets
import java.nio.file.FileSystems
import java.nio.file.Files
import java.nio.file.Path
import java.sql.PreparedStatement
import java.sql.ResultSet
import java.sql.Timestamp
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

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
 * Unified high-throughput streaming ingestor supporting:
 *   - CSV files / globs (FastCSV)
 *   - JSONL / NDJSON files, globs, or stdin ("-" / --stdin)
 *   - SQL databases via JDBC (ResultSet cursor streaming + incremental watermark sync + dynamic vendor JARs)
 *   - Language-agnostic external command plugins (command.exec emitting JSONL to stdout)
 *   - Continuous near-real-time micro-batch streaming (--stream / stream.enabled) with softCommit
 */
class CsvIngestor(
    private val solr: SolrHttpClient
) {
    private val jsonFactory = JsonFactory()
    private val jsonMapper = ObjectMapper()

    data class RunOptions(
        val useStdin: Boolean = false,
        val streamOverride: Boolean = false,
        val flushIntervalMsOverride: Long? = null,
        val flushBatchSizeOverride: Int? = null,
        val maxEventsOverride: Long? = null,
        val stdinStream: InputStream = System.`in`,
        val configFile: String? = null
    )

    data class IngestResult(
        val totalRows: Long,
        val filteredRows: Long,
        val badRows: Long,
        val filesProcessed: Int,
        val swapped: Boolean,
        val streamSeconds: Double,
        val commitSeconds: Double,
        val totalSeconds: Double,
        val newWatermark: String? = null
    )

    private class RowStreamStats {
        var indexedRows: Long = 0L
        var filteredRows: Long = 0L
        var badRows: Long = 0L
        var lastLogRows: Long = 0L
        var inBatch: Int = 0
        var maxWatermark: String? = null
    }

    fun run(projectName: String, projectDir: Path, options: RunOptions = RunOptions()): IngestResult {
        val flowDir = projectDir.resolve("flow")
        val flowFiles = FlowConfigLoader.resolveFlowFiles(flowDir, options.configFile)
        if (flowFiles.size == 1) {
            return runSingleFile(projectName, projectDir, flowFiles.first(), options, isSingleFileRun = options.configFile != null)
        }
        require(!options.useStdin && !options.streamOverride) {
            "Multi-fact project '$projectName' has ${flowFiles.size} flow files (${flowFiles.joinToString { it.fileName.toString() }}). Pass --file <name.yaml> when using --stdin or --stream."
        }
        var totalRows = 0L
        var filteredRows = 0L
        var badRows = 0L
        var filesProcessed = 0
        var anySwapped = false
        var streamSec = 0.0
        var commitSec = 0.0
        var totalSec = 0.0
        var lastWm: String? = null
        for (f in flowFiles) {
            val r = runSingleFile(projectName, projectDir, f, options, isSingleFileRun = false)
            totalRows += r.totalRows
            filteredRows += r.filteredRows
            badRows += r.badRows
            filesProcessed += r.filesProcessed
            anySwapped = anySwapped || r.swapped
            streamSec += r.streamSeconds
            commitSec += r.commitSeconds
            totalSec += r.totalSeconds
            if (r.newWatermark != null) lastWm = r.newWatermark
        }
        return IngestResult(totalRows, filteredRows, badRows, filesProcessed, anySwapped, streamSec, commitSec, totalSec, lastWm)
    }

    private fun runSingleFile(
        projectName: String,
        projectDir: Path,
        configFile: Path,
        options: RunOptions,
        isSingleFileRun: Boolean
    ): IngestResult {
        val flowDir = projectDir.resolve("flow")
        val dataDir = projectDir.resolve("data")
        require(Files.exists(configFile)) { "Missing flow config: $configFile" }

        val config = FlowConfigLoader.load(configFile)
        val factName = FlowConfigLoader.effectiveFactName(configFile, config)
        val mergedHierarchies = FlowConfigLoader.loadMergedHierarchies(flowDir, config)
        val enricher = HierarchyEnricher.build(flowDir, mergedHierarchies)

        val useStdin = options.useStdin || (config.jsonl?.file?.trim() == "-")
        if (!useStdin) {
            require(config.activeSourceCount() == 1) {
                "${configFile.fileName} must define exactly one source block: 'csv:', 'jsonl:', 'jdbc:', or 'command:'"
            }
        }

        val isStreaming = options.streamOverride || (config.stream?.enabled == true)
        var mode = config.mode.lowercase()
        if (factName != null && mode == "replace") {
            mode = "replace_fact"
        }
        if (factName != null && mode == "swap") {
            if (isSingleFileRun) {
                error("Cannot use 'mode: swap' with --file on a single fact '$factName' (swap replaces the whole core). Use 'mode: replace_fact' or 'mode: upsert'.")
            } else {
                println("   Note: fact '$factName' uses 'replace_fact' instead of 'swap' so sibling facts in '$projectName' are preserved.")
                mode = "replace_fact"
            }
        }
        if (mode == "replace_fact") {
            require(factName != null) {
                "'mode: replace_fact' requires 'fact: <name>' in ${configFile.fileName} (or a named fact file like actuals.yaml)."
            }
        }
        if (isStreaming && (mode == "swap" || mode == "replace_fact")) {
            if (options.streamOverride) {
                println("   Note: --stream overrides mode '$mode' -> 'upsert' for live ingestion.")
                mode = "upsert"
            } else {
                error("Streaming mode (stream.enabled: true) cannot use 'mode: $mode'. Set 'mode: upsert' in ${configFile.fileName}.")
            }
        }

        val rowTransform: RowTransform? = config.transformScript?.let { scriptRel ->
            val scriptPath = flowDir.resolve(scriptRel).normalize()
            println("   Compiling transform script: $scriptPath")
            TransformCompiler.compile(scriptPath)
        }

        // Read incremental watermark if configured on JDBC or command plugin (scoped per fact when multi-fact)
        val watermarkFile = if (factName != null) dataDir.resolve(".watermark_$factName") else dataDir.resolve(".watermark")
        val watermarkColumn = if (!useStdin) (config.jdbc?.watermarkColumn ?: config.command?.watermarkColumn) else null
        val watermarkInitial = config.jdbc?.watermarkInitial ?: config.command?.watermarkInitial ?: "0"
        val activeWatermark: String? = watermarkColumn?.let {
            if (mode == "upsert" && Files.exists(watermarkFile)) {
                Files.readString(watermarkFile, StandardCharsets.UTF_8).trim().ifEmpty { watermarkInitial }
            } else {
                watermarkInitial
            }
        }

        if (isStreaming) {
            return runStreaming(
                projectName = projectName,
                flowDir = flowDir,
                dataDir = dataDir,
                watermarkFile = watermarkFile,
                config = config,
                factName = factName,
                enricher = enricher,
                mode = mode,
                useStdin = useStdin,
                watermarkColumn = watermarkColumn,
                activeWatermark = activeWatermark,
                rowTransform = rowTransform,
                options = options
            )
        }

        val csvFiles = if (!useStdin) config.csv?.let { CsvFileResolver.resolve(flowDir, it.file) } ?: emptyList() else emptyList()
        val jsonlFiles = if (!useStdin) config.jsonl?.let { CsvFileResolver.resolve(flowDir, it.file) } ?: emptyList() else emptyList()
        val factTag = if (factName != null) " [fact=$factName]" else ""

        when {
            useStdin -> {
                println("== Running JSONL stdin flow for project '$projectName'$factTag ==")
                println(
                    String.format(
                        Locale.US,
                        "   Source: stdin (JSONL) | Mode: %s | Batch: %d | Threads: %d",
                        mode, config.batchSize, config.threads
                    )
                )
            }
            config.csv != null -> {
                val totalBytes = csvFiles.sumOf { Files.size(it) }
                println("== Running CSV flow for project '$projectName'$factTag ==")
                println(
                    String.format(
                        Locale.US,
                        "   Files: %d (%.1f MB total) | Mode: %s | Batch: %d | Threads: %d",
                        csvFiles.size, totalBytes / 1_048_576.0, mode, config.batchSize, config.threads
                    )
                )
            }
            config.jsonl != null -> {
                val totalBytes = jsonlFiles.sumOf { Files.size(it) }
                println("== Running JSONL flow for project '$projectName'$factTag ==")
                println(
                    String.format(
                        Locale.US,
                        "   Files: %d (%.1f MB total) | Mode: %s | Batch: %d | Threads: %d",
                        jsonlFiles.size, totalBytes / 1_048_576.0, mode, config.batchSize, config.threads
                    )
                )
            }
            config.jdbc != null -> {
                println("== Running JDBC SQL flow for project '$projectName'$factTag ==")
                val wmInfo = if (watermarkColumn != null) " | Watermark($watermarkColumn)>$activeWatermark" else ""
                println(
                    String.format(
                        Locale.US,
                        "   URL: %s | FetchSize: %d | Mode: %s%s",
                        JdbcDriverLoader.redactJdbcUrl(JdbcDriverLoader.resolveJdbcUrl(flowDir, config.jdbc.url)),
                        config.jdbc.fetchSize, mode, wmInfo
                    )
                )
            }
            config.command != null -> {
                println("== Running command plugin flow for project '$projectName'$factTag ==")
                val wmInfo = if (watermarkColumn != null) " | Watermark($watermarkColumn)>$activeWatermark" else ""
                println(
                    String.format(
                        Locale.US,
                        "   Command: %s | Mode: %s | Batch: %d%s",
                        config.command.exec.joinToString(" "), mode, config.batchSize, wmInfo
                    )
                )
            }
        }

        // Determine target core (supports zero-downtime slot_a <-> slot_b atomic SWAP)
        val existingInfo = solr.getCoreInfo(projectName)
        var targetCore = projectName
        var stagingCore: String? = null
        var targetSlotDir: Path? = null

        if (mode == "swap") {
            if (existingInfo == null) {
                val slotA = dataDir.resolve("slot_a")
                solr.createCore(projectName, slotA)
                targetSlotDir = slotA
            } else {
                val activeFolder = existingInfo.instanceDir.fileName?.toString()
                if (activeFolder == "slot_a" || activeFolder == "slot_b") {
                    val nextSlotName = if (activeFolder == "slot_a") "slot_b" else "slot_a"
                    val nextSlotDir = dataDir.resolve(nextSlotName)
                    val stageName = "${projectName}__staging"
                    if (solr.coreExists(stageName)) {
                        solr.unloadCore(stageName, deleteData = true)
                    }
                    if (Files.exists(nextSlotDir)) {
                        nextSlotDir.toFile().deleteRecursively()
                    }
                    println("   Zero-downtime SWAP: active=$activeFolder -> staging=$nextSlotName ($stageName)")
                    solr.createCore(stageName, nextSlotDir)
                    targetCore = stageName
                    stagingCore = stageName
                    targetSlotDir = nextSlotDir
                } else {
                    println("   Note: core '$projectName' uses legacy data/ layout (not slot_a/slot_b); falling back to in-place replace.")
                    print("   Clearing existing index... ")
                    solr.deleteAll(projectName)
                    println("done.")
                }
            }
        } else {
            val defaultDir = if (Files.exists(dataDir.resolve("core.properties"))) dataDir else dataDir.resolve("slot_a")
            solr.ensureCore(projectName, defaultDir)
            if (mode == "replace") {
                print("   Clearing existing index... ")
                solr.deleteAll(projectName)
                println("done.")
            } else if (mode == "replace_fact" && factName != null) {
                val escapedFact = factName.replace("\\", "\\\\").replace("\"", "\\\"")
                print("   Staging atomic replace for fact '$factName' (uncommitted deleteByQuery)... ")
                solr.deleteByQuery(projectName, """dim_fact_type:"$escapedFact"""", commit = false)
                println("done.")
            }
        }

        val startNs = System.nanoTime()
        val threads = config.threads.coerceAtLeast(1)
        val batchSize = config.batchSize.coerceAtLeast(100)
        val sentinel = ByteArray(0)
        val queue = ArrayBlockingQueue<ByteArray>(threads * 2)
        val workerError = AtomicReference<Throwable?>(null)

        val executor = Executors.newFixedThreadPool(threads)
        repeat(threads) {
            executor.submit {
                try {
                    while (true) {
                        val batch = queue.take()
                        if (batch === sentinel) {
                            queue.put(sentinel)
                            break
                        }
                        if (workerError.get() != null) continue
                        solr.postJsonBatch(targetCore, batch)
                    }
                } catch (t: Throwable) {
                    workerError.compareAndSet(null, t)
                }
            }
        }

        val stats = RowStreamStats()
        val baos = ByteArrayOutputStream(batchSize * 256)
        var gen: JsonGenerator = startBatch(baos)

        val needsDocMap = (rowTransform != null) || !enricher.isEmpty || (factName != null)

        fun emitRow(
            sourceLabel: String,
            rowBuffer: Array<String>,
            fieldNames: List<String>,
            evaluators: List<(Array<String>) -> Any?>,
            filterFn: ((Array<String>) -> Boolean)?,
            docMap: LinkedHashMap<String, Any?>?
        ) {
            workerError.get()?.let { throw it }
            try {
                if (filterFn != null && !filterFn(rowBuffer)) {
                    stats.filteredRows++
                    return
                }

                if (needsDocMap && docMap != null) {
                    docMap.clear()
                    for (f in fieldNames.indices) {
                        val value = evaluators[f](rowBuffer)
                        if (value != null) docMap[fieldNames[f]] = value
                    }
                    if (rowTransform != null && !rowTransform.transform(docMap)) {
                        stats.filteredRows++
                        return
                    }
                    if (!enricher.isEmpty) {
                        enricher.enrich(docMap)
                    }
                    if (factName != null) {
                        docMap.putIfAbsent("dim_fact_type", factName)
                        val rawId = docMap["id"]?.toString()
                        if (!rawId.isNullOrEmpty() && !rawId.startsWith("$factName::")) {
                            docMap["id"] = "$factName::$rawId"
                        }
                    }
                    gen.writeStartObject()
                    for ((k, v) in docMap) {
                        if (v != null) writeJsonValue(gen, k, v)
                    }
                    gen.writeEndObject()
                } else {
                    val values = arrayOfNulls<Any>(fieldNames.size)
                    for (f in fieldNames.indices) {
                        values[f] = evaluators[f](rowBuffer)
                    }
                    gen.writeStartObject()
                    for (f in fieldNames.indices) {
                        val value = values[f] ?: continue
                        writeJsonValue(gen, fieldNames[f], value)
                    }
                    gen.writeEndObject()
                }

                stats.inBatch++
                stats.indexedRows++

                if (stats.inBatch >= batchSize) {
                    gen.writeEndArray()
                    gen.close()
                    queue.put(baos.toByteArray())
                    baos.reset()
                    gen = startBatch(baos)
                    stats.inBatch = 0

                    if (stats.indexedRows - stats.lastLogRows >= 250_000) {
                        val elapsedSec = (System.nanoTime() - startNs) / 1_000_000_000.0
                        println(
                            String.format(
                                Locale.US,
                                "   [%,10d rows] %,8.0f docs/sec | elapsed %.1fs",
                                stats.indexedRows, stats.indexedRows / elapsedSec, elapsedSec
                            )
                        )
                        stats.lastLogRows = stats.indexedRows
                    }
                }
            } catch (ex: Exception) {
                if (!config.skipBadRows) throw ex
                stats.badRows++
                if (stats.badRows <= 5) {
                    System.err.println("   [WARN] Skipped bad row #${stats.badRows} in $sourceLabel: ${ex.message}")
                }
            }
        }

        val sourcesProcessed: Int
        try {
            when {
                useStdin -> {
                    sourcesProcessed = 1
                    val cs = Charset.forName(config.jsonl?.charset ?: "UTF-8")
                    val reader = BufferedReader(InputStreamReader(options.stdinStream, cs))
                    streamJsonlReader(reader, "stdin", config, needsDocMap, stats, null, null, 0L, ::emitRow)
                }
                config.csv != null -> {
                    sourcesProcessed = csvFiles.size
                    streamCsvSources(config, config.csv, csvFiles, needsDocMap, ::emitRow)
                }
                config.jsonl != null -> {
                    sourcesProcessed = jsonlFiles.size
                    streamJsonlSources(config, config.jsonl, jsonlFiles, needsDocMap, stats, ::emitRow)
                }
                config.command != null -> {
                    sourcesProcessed = 1
                    streamCommandSource(
                        projectName = projectName,
                        flowDir = flowDir,
                        config = config,
                        cmdCfg = config.command,
                        activeWatermark = activeWatermark,
                        hasTransform = needsDocMap,
                        stats = stats,
                        stopRequested = null,
                        maxEvents = 0L,
                        activeProcessRef = null,
                        emitRow = ::emitRow
                    )
                }
                else -> {
                    sourcesProcessed = 1
                    streamJdbcSource(flowDir, config, config.jdbc!!, activeWatermark, needsDocMap, stats, ::emitRow)
                }
            }

            if (stats.inBatch > 0) {
                gen.writeEndArray()
                gen.close()
                queue.put(baos.toByteArray())
            } else {
                gen.close()
            }
        } catch (t: Throwable) {
            queue.put(sentinel)
            executor.shutdownNow()
            stagingCore?.let { runCatching { solr.unloadCore(it, deleteData = true) } }
            throw t
        }

        queue.put(sentinel)
        executor.shutdown()
        executor.awaitTermination(30, TimeUnit.MINUTES)
        workerError.get()?.let { err ->
            stagingCore?.let { runCatching { solr.unloadCore(it, deleteData = true) } }
            throw RuntimeException("Indexing failed", err)
        }

        val streamSec = (System.nanoTime() - startNs) / 1_000_000_000.0
        print("   Committing index (building DocValues & opening searcher)... ")
        val commitStartNs = System.nanoTime()
        solr.commit(targetCore)
        if (config.optimizeSegments != null && config.optimizeSegments > 0) {
            print("optimizing to ${config.optimizeSegments} segment(s)... ")
            solr.optimize(targetCore, config.optimizeSegments)
        }
        val commitSec = (System.nanoTime() - commitStartNs) / 1_000_000_000.0
        println(String.format(Locale.US, "done (%.2fs).", commitSec))

        var swapped = false
        if (stagingCore != null) {
            print("   Performing zero-downtime atomic SWAP ($projectName <-> $stagingCore)... ")
            solr.swapCores(projectName, stagingCore)
            targetSlotDir?.let { solr.writeRelativeCoreProperties(it, projectName) }
            solr.unloadCore(stagingCore, deleteData = true)
            swapped = true
            println("done!")
        }

        // Persist updated incremental watermark ONLY after commit/swap succeeds
        val savedWatermark = stats.maxWatermark?.also { wm ->
            Files.createDirectories(dataDir)
            Files.writeString(watermarkFile, wm, StandardCharsets.UTF_8)
            println("   Updated watermark ($watermarkColumn) -> $wm")
        }

        enricher.reportWarnings()
        val totalSec = (System.nanoTime() - startNs) / 1_000_000_000.0
        val rate = if (totalSec > 0) stats.indexedRows / totalSec else 0.0
        println(
            String.format(
                Locale.US,
                "== Ingested %,d rows (filtered: %,d, bad: %,d) in %.2fs (avg %,8.0f docs/sec; stream %.2fs + commit %.2fs) ==",
                stats.indexedRows, stats.filteredRows, stats.badRows, totalSec, rate, streamSec, commitSec
            )
        )
        return IngestResult(
            stats.indexedRows, stats.filteredRows, stats.badRows, sourcesProcessed,
            swapped, streamSec, commitSec, totalSec, savedWatermark
        )
    }

    private fun streamCsvSources(
        config: FlowConfig,
        csvCfg: CsvConfig,
        csvFiles: List<Path>,
        hasTransform: Boolean,
        emitRow: (String, Array<String>, List<String>, List<(Array<String>) -> Any?>, ((Array<String>) -> Boolean)?, LinkedHashMap<String, Any?>?) -> Unit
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

                val (fieldNames, evaluators, filterFn) = compileMappings(config, headerIndex)
                var rowBuffer = Array(colCount) { "" }
                val docMap = if (hasTransform) LinkedHashMap<String, Any?>(fieldNames.size * 2) else null

                fun feed(rec: de.siegmar.fastcsv.reader.CsvRecord) {
                    if (rec.fieldCount > rowBuffer.size) rowBuffer = Array(rec.fieldCount) { "" }
                    for (i in 0 until rec.fieldCount) rowBuffer[i] = rec.getField(i)
                    for (i in rec.fieldCount until rowBuffer.size) rowBuffer[i] = ""
                    emitRow(csvPath.fileName.toString(), rowBuffer, fieldNames, evaluators, filterFn, docMap)
                }

                firstDataRecord?.let { feed(it) }
                while (iterator.hasNext()) feed(iterator.next())
            }
        }
    }

    private fun runStreaming(
        projectName: String,
        flowDir: Path,
        dataDir: Path,
        watermarkFile: Path,
        config: FlowConfig,
        factName: String?,
        enricher: HierarchyEnricher,
        mode: String,
        useStdin: Boolean,
        watermarkColumn: String?,
        activeWatermark: String?,
        rowTransform: RowTransform?,
        options: RunOptions
    ): IngestResult {
        require(useStdin || config.command != null) {
            "Streaming mode requires either --stdin (or jsonl.file: '-') or a 'command:' source in flow.yaml."
        }

        val flushIntervalMs = (options.flushIntervalMsOverride ?: config.stream?.flushIntervalMs ?: 2000L).coerceAtLeast(100L)
        val flushBatchSize = (options.flushBatchSizeOverride ?: config.stream?.flushBatchSize ?: 200).coerceAtLeast(1)
        val maxEvents = options.maxEventsOverride ?: config.stream?.maxEvents ?: 0L

        val srcDesc = if (useStdin) "stdin (JSONL)" else config.command!!.exec.joinToString(" ")
        println("== Streaming live events into project '$projectName' ==")
        println(
            String.format(
                Locale.US,
                "   Source: %s | Mode: %s | Flush: %d docs or %dms | MaxEvents: %s",
                srcDesc, mode, flushBatchSize, flushIntervalMs, if (maxEvents > 0) maxEvents.toString() else "unlimited"
            )
        )

        val defaultDir = if (Files.exists(dataDir.resolve("core.properties"))) dataDir else dataDir.resolve("slot_a")
        solr.ensureCore(projectName, defaultDir)
        if (mode == "replace") {
            print("   Clearing existing index... ")
            solr.deleteAll(projectName)
            println("done.")
        }

        val startNs = System.nanoTime()
        val stats = RowStreamStats()
        val batchLock = Any()
        val flushLock = Any()
        val baos = ByteArrayOutputStream(flushBatchSize * 256)
        var gen: JsonGenerator = startBatch(baos)
        var lastSavedWatermark: String? = null
        val flushError = AtomicReference<Throwable?>(null)
        val stopRequested = AtomicBoolean(false)
        val activeProcessRef = AtomicReference<Process?>(null)
        val doneLatch = CountDownLatch(1)

        fun flushIfNonEmpty(softCommit: Boolean) {
            val payload: ByteArray
            val count: Int
            val wmSnapshot: String?
            synchronized(batchLock) {
                if (stats.inBatch <= 0) return
                gen.writeEndArray()
                gen.close()
                payload = baos.toByteArray()
                count = stats.inBatch
                wmSnapshot = stats.maxWatermark
                baos.reset()
                gen = startBatch(baos)
                stats.inBatch = 0
            }
            synchronized(flushLock) {
                solr.postJsonBatch(projectName, payload, softCommit = softCommit)
                if (wmSnapshot != null && wmSnapshot != lastSavedWatermark) {
                    Files.createDirectories(dataDir)
                    Files.writeString(watermarkFile, wmSnapshot, StandardCharsets.UTF_8)
                    lastSavedWatermark = wmSnapshot
                }
                val elapsedSec = (System.nanoTime() - startNs) / 1_000_000_000.0
                println(
                    String.format(
                        Locale.US,
                        "   [stream] flushed %d doc(s) (total: %,d | elapsed %.1fs)",
                        count, stats.indexedRows, elapsedSec
                    )
                )
            }
        }

        val scheduler = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "facetdash-stream-flusher").apply { isDaemon = true }
        }
        scheduler.scheduleWithFixedDelay({
            try {
                if (flushError.get() == null) flushIfNonEmpty(softCommit = true)
            } catch (t: Throwable) {
                flushError.compareAndSet(null, t)
            }
        }, flushIntervalMs, flushIntervalMs, TimeUnit.MILLISECONDS)

        val shutdownHook = Thread({
            stopRequested.set(true)
            activeProcessRef.get()?.destroy()
            runCatching { doneLatch.await(10, TimeUnit.SECONDS) }
        }, "facetdash-stream-shutdown")
        runCatching { Runtime.getRuntime().addShutdownHook(shutdownHook) }

        val needsDocMap = (rowTransform != null) || !enricher.isEmpty || (factName != null)

        fun emitStreamRow(
            sourceLabel: String,
            rowBuffer: Array<String>,
            fieldNames: List<String>,
            evaluators: List<(Array<String>) -> Any?>,
            filterFn: ((Array<String>) -> Boolean)?,
            docMap: LinkedHashMap<String, Any?>?
        ) {
            flushError.get()?.let { throw it }
            try {
                if (filterFn != null && !filterFn(rowBuffer)) {
                    stats.filteredRows++
                    return
                }
                var shouldFlush = false
                synchronized(batchLock) {
                    if (needsDocMap && docMap != null) {
                        docMap.clear()
                        for (f in fieldNames.indices) {
                            val value = evaluators[f](rowBuffer)
                            if (value != null) docMap[fieldNames[f]] = value
                        }
                        if (rowTransform != null && !rowTransform.transform(docMap)) {
                            stats.filteredRows++
                            return
                        }
                        if (!enricher.isEmpty) {
                            enricher.enrich(docMap)
                        }
                        if (factName != null) {
                            docMap.putIfAbsent("dim_fact_type", factName)
                            val rawId = docMap["id"]?.toString()
                            if (!rawId.isNullOrEmpty() && !rawId.startsWith("$factName::")) {
                                docMap["id"] = "$factName::$rawId"
                            }
                        }
                        gen.writeStartObject()
                        for ((k, v) in docMap) {
                            if (v != null) writeJsonValue(gen, k, v)
                        }
                        gen.writeEndObject()
                    } else {
                        val values = arrayOfNulls<Any>(fieldNames.size)
                        for (f in fieldNames.indices) {
                            values[f] = evaluators[f](rowBuffer)
                        }
                        gen.writeStartObject()
                        for (f in fieldNames.indices) {
                            val value = values[f] ?: continue
                            writeJsonValue(gen, fieldNames[f], value)
                        }
                        gen.writeEndObject()
                    }
                    stats.inBatch++
                    stats.indexedRows++
                    if (stats.inBatch >= flushBatchSize) shouldFlush = true
                }
                if (shouldFlush) flushIfNonEmpty(softCommit = true)
            } catch (ex: Exception) {
                if (!config.skipBadRows) throw ex
                stats.badRows++
                if (stats.badRows <= 5) {
                    System.err.println("   [WARN] Skipped bad stream row #${stats.badRows} in $sourceLabel: ${ex.message}")
                }
            }
        }

        var commitSec = 0.0
        try {
            if (useStdin) {
                val cs = Charset.forName(config.jsonl?.charset ?: "UTF-8")
                val reader = BufferedReader(InputStreamReader(options.stdinStream, cs))
                streamJsonlReader(reader, "stdin", config, needsDocMap, stats, null, stopRequested, maxEvents, ::emitStreamRow)
            } else {
                streamCommandSource(
                    projectName = projectName,
                    flowDir = flowDir,
                    config = config,
                    cmdCfg = config.command!!,
                    activeWatermark = activeWatermark,
                    hasTransform = needsDocMap,
                    stats = stats,
                    stopRequested = stopRequested,
                    maxEvents = maxEvents,
                    activeProcessRef = activeProcessRef,
                    emitRow = ::emitStreamRow
                )
            }
        } finally {
            scheduler.shutdownNow()
            activeProcessRef.get()?.let { proc ->
                if (proc.isAlive) {
                    proc.destroy()
                    if (!proc.waitFor(2, TimeUnit.SECONDS)) proc.destroyForcibly()
                }
            }
            try {
                flushIfNonEmpty(softCommit = false)
                synchronized(batchLock) { runCatching { gen.close() } }
                if (stats.indexedRows > 0) {
                    val c0 = System.nanoTime()
                    solr.commit(projectName)
                    commitSec = (System.nanoTime() - c0) / 1_000_000_000.0
                }
            } finally {
                doneLatch.countDown()
                runCatching { Runtime.getRuntime().removeShutdownHook(shutdownHook) }
            }
        }

        flushError.get()?.let { throw RuntimeException("Streaming flush failed", it) }

        enricher.reportWarnings()
        val totalSec = (System.nanoTime() - startNs) / 1_000_000_000.0
        val streamSec = (totalSec - commitSec).coerceAtLeast(0.0)
        val savedWatermark = stats.maxWatermark ?: lastSavedWatermark
        if (savedWatermark != null && savedWatermark != lastSavedWatermark) {
            Files.createDirectories(dataDir)
            Files.writeString(watermarkFile, savedWatermark, StandardCharsets.UTF_8)
            println("   Updated watermark ($watermarkColumn) -> $savedWatermark")
        }
        println(
            String.format(
                Locale.US,
                "== Streamed %,d rows (filtered: %,d, bad: %,d) in %.2fs ==",
                stats.indexedRows, stats.filteredRows, stats.badRows, totalSec
            )
        )
        return IngestResult(
            stats.indexedRows, stats.filteredRows, stats.badRows, 1,
            false, streamSec, commitSec, totalSec, savedWatermark
        )
    }

    private fun streamJsonlSources(
        config: FlowConfig,
        jsonlCfg: JsonlConfig,
        jsonlFiles: List<Path>,
        hasTransform: Boolean,
        stats: RowStreamStats,
        emitRow: (String, Array<String>, List<String>, List<(Array<String>) -> Any?>, ((Array<String>) -> Boolean)?, LinkedHashMap<String, Any?>?) -> Unit
    ) {
        val charset = Charset.forName(jsonlCfg.charset)
        for (file in jsonlFiles) {
            Files.newBufferedReader(file, charset).use { reader ->
                streamJsonlReader(reader, file.fileName.toString(), config, hasTransform, stats, null, null, 0L, emitRow)
            }
        }
    }

    private fun streamCommandSource(
        projectName: String,
        flowDir: Path,
        config: FlowConfig,
        cmdCfg: CommandConfig,
        activeWatermark: String?,
        hasTransform: Boolean,
        stats: RowStreamStats,
        stopRequested: AtomicBoolean?,
        maxEvents: Long,
        activeProcessRef: AtomicReference<Process?>?,
        emitRow: (String, Array<String>, List<String>, List<(Array<String>) -> Any?>, ((Array<String>) -> Boolean)?, LinkedHashMap<String, Any?>?) -> Unit
    ) {
        require(cmdCfg.exec.isNotEmpty() && cmdCfg.exec.first().isNotBlank()) {
            "command.exec must specify at least an executable."
        }
        val rawResolvedCmd = cmdCfg.exec.map { raw ->
            val withEnv = EnvInterpolator.resolve(raw) ?: ""
            if (activeWatermark != null) withEnv.replace("\${watermark}", activeWatermark) else withEnv
        }
        // Ensure Java command plugins emit UTF-8 on stdout even on Windows (where System.out defaults to Cp1252/OEM)
        val firstBin = rawResolvedCmd.firstOrNull()?.substringAfterLast('/')?.substringAfterLast('\\')?.lowercase() ?: ""
        val resolvedCmd = if (
            (firstBin == "java" || firstBin == "java.exe") &&
            rawResolvedCmd.none { it.startsWith("-Dstdout.encoding=") }
        ) {
            listOf(rawResolvedCmd.first(), "-Dstdout.encoding=${cmdCfg.charset}") + rawResolvedCmd.drop(1)
        } else {
            rawResolvedCmd
        }
        val pb = ProcessBuilder(resolvedCmd)
        pb.directory(flowDir.toFile())
        val env = pb.environment()
        env.putIfAbsent("PYTHONUTF8", "1")
        env.putIfAbsent("PYTHONIOENCODING", cmdCfg.charset)
        env.putIfAbsent("LANG", "C.UTF-8")
        env["FACETDASH_PROJECT"] = projectName
        if (activeWatermark != null) env["FACETDASH_WATERMARK"] = activeWatermark
        for ((k, v) in cmdCfg.env) {
            env[k] = EnvInterpolator.resolve(v) ?: ""
        }

        val process = pb.start()
        activeProcessRef?.set(process)

        val stderrThread = Thread({
            runCatching {
                BufferedReader(InputStreamReader(process.errorStream, Charset.forName(cmdCfg.charset))).use { errReader ->
                    while (true) {
                        val line = errReader.readLine() ?: break
                        System.err.println("   [plugin] $line")
                    }
                }
            }
        }, "facetdash-plugin-stderr").apply {
            isDaemon = true
            start()
        }

        var stoppedEarly = false
        try {
            BufferedReader(InputStreamReader(process.inputStream, Charset.forName(cmdCfg.charset))).use { stdoutReader ->
                stoppedEarly = streamJsonlReader(
                    reader = stdoutReader,
                    sourceLabel = resolvedCmd.first(),
                    config = config,
                    hasTransform = hasTransform,
                    stats = stats,
                    watermarkPath = cmdCfg.watermarkColumn,
                    stopRequested = stopRequested,
                    maxEvents = maxEvents,
                    emitRow = emitRow
                )
            }
        } finally {
            if (stoppedEarly || stopRequested?.get() == true) {
                if (process.isAlive) {
                    process.destroy()
                    if (!process.waitFor(2, TimeUnit.SECONDS)) process.destroyForcibly()
                }
            }
            activeProcessRef?.compareAndSet(process, null)
        }

        if (!stoppedEarly && stopRequested?.get() != true) {
            val exitCode = process.waitFor()
            runCatching { stderrThread.join(1000) }
            if (exitCode != 0) {
                error("Command plugin exited with code $exitCode: ${resolvedCmd.joinToString(" ")}")
            }
        }
    }

    private fun streamJsonlReader(
        reader: BufferedReader,
        sourceLabel: String,
        config: FlowConfig,
        hasTransform: Boolean,
        stats: RowStreamStats,
        watermarkPath: String?,
        stopRequested: AtomicBoolean?,
        maxEvents: Long,
        emitRow: (String, Array<String>, List<String>, List<(Array<String>) -> Any?>, ((Array<String>) -> Boolean)?, LinkedHashMap<String, Any?>?) -> Unit
    ): Boolean {
        val keyList = extractReferencedKeys(config)
        val headerIndex = HashMap<String, Int>(keyList.size * 2)
        keyList.forEachIndexed { idx, key -> headerIndex[key] = idx }
        val (fieldNames, evaluators, filterFn) = compileMappings(config, headerIndex)
        val rowBuffer = Array(keyList.size) { "" }
        val docMap = if (hasTransform) LinkedHashMap<String, Any?>(fieldNames.size * 2) else null

        var lineNum = 0L
        while (true) {
            if (stopRequested?.get() == true) return true
            if (maxEvents > 0 && stats.indexedRows >= maxEvents) return true
            val line = reader.readLine() ?: return false
            lineNum++
            if (line.isBlank()) continue
            try {
                val root = jsonMapper.readTree(line)
                for (i in keyList.indices) {
                    rowBuffer[i] = resolveJsonPath(root, keyList[i])
                }
                if (watermarkPath != null) {
                    val wmVal = resolveJsonPath(root, watermarkPath)
                    if (wmVal.isNotEmpty()) {
                        stats.maxWatermark = pickMaxWatermark(stats.maxWatermark, wmVal)
                    }
                }
                emitRow("$sourceLabel:$lineNum", rowBuffer, fieldNames, evaluators, filterFn, docMap)
            } catch (ex: Exception) {
                if (!config.skipBadRows) throw RuntimeException("Invalid JSON at $sourceLabel:$lineNum: ${ex.message}", ex)
                stats.badRows++
                if (stats.badRows <= 5) {
                    System.err.println("   [WARN] Skipped bad JSON line $sourceLabel:$lineNum: ${ex.message}")
                }
            }
        }
    }

    private fun extractReferencedKeys(config: FlowConfig): List<String> {
        val keys = linkedSetOf<String>()
        val varRegex = Regex("""\$\{([^}]+)}""")
        val fnArgRegex = Regex("""(?:double|long|int|bool|lower|upper|trim|coalesce|concat|replace|hierarchy|split|isoDate|truncDate|dateTrunc)\(([^)]+)\)""", RegexOption.IGNORE_CASE)

        fun scan(expr: String) {
            for (m in varRegex.findAll(expr)) keys.add(m.groupValues[1].trim())
            for (m in fnArgRegex.findAll(expr)) {
                for (rawArg in m.groupValues[1].split(',')) {
                    val a = rawArg.trim()
                    if (a.isEmpty() || a.startsWith("'") || a.startsWith("\"") || a.toDoubleOrNull() != null) continue
                    val clean = a.removePrefix("\${").removeSuffix("}")
                    if (!clean.contains('(')) keys.add(clean)
                }
            }
        }

        config.mapping.values.forEach(::scan)
        config.filter?.let(::scan)
        return keys.toList()
    }

    internal fun resolveJsonPath(root: JsonNode, dotPath: String): String {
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

    private fun streamJdbcSource(
        flowDir: Path,
        config: FlowConfig,
        jdbcCfg: JdbcConfig,
        activeWatermark: String?,
        hasTransform: Boolean,
        stats: RowStreamStats,
        emitRow: (String, Array<String>, List<String>, List<(Array<String>) -> Any?>, ((Array<String>) -> Boolean)?, LinkedHashMap<String, Any?>?) -> Unit
    ) {
        JdbcDriverLoader.openConnection(flowDir, jdbcCfg).use { opened ->
            val conn = opened.connection
            runCatching { conn.autoCommit = false }
            runCatching { conn.isReadOnly = true }

            val hasWatermarkParam = activeWatermark != null && jdbcCfg.query.contains(":watermark")
            val sqlToRun = if (hasWatermarkParam) jdbcCfg.query.replace(":watermark", "?") else jdbcCfg.query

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
                    // Bind numeric or ISO-8601 instant watermarks natively for SQL TIMESTAMP / BIGINT comparisons
                    val asLong = wm.toLongOrNull()
                    val asInstant = if (asLong == null && wm.endsWith("Z") && wm.contains('T')) {
                        runCatching { java.time.Instant.parse(wm) }.getOrNull()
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

                    val (fieldNames, evaluators, filterFn) = compileMappings(config, headerIndex)
                    val rowBuffer = Array(colCount) { "" }
                    val docMap = if (hasTransform) LinkedHashMap<String, Any?>(fieldNames.size * 2) else null

                    while (rs.next()) {
                        for (c in 1..colCount) {
                            rowBuffer[c - 1] = jdbcValueToString(rs.getObject(c))
                        }
                        if (wmColIdx != null) {
                            val wmVal = rowBuffer[wmColIdx]
                            if (wmVal.isNotEmpty()) {
                                stats.maxWatermark = pickMaxWatermark(stats.maxWatermark, wmVal)
                            }
                        }
                        emitRow("jdbc", rowBuffer, fieldNames, evaluators, filterFn, docMap)
                    }
                }
            }
        }
    }

    private fun pickMaxWatermark(current: String?, candidate: String): String {
        if (current == null) return candidate
        val curLong = current.toLongOrNull()
        val candLong = candidate.toLongOrNull()
        if (curLong != null && candLong != null) {
            return if (candLong >= curLong) candidate else current
        }
        return if (candidate >= current) candidate else current
    }

    private fun jdbcValueToString(value: Any?): String = when (value) {
        null -> ""
        is Timestamp -> value.toInstant().atOffset(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
        is java.sql.Date -> value.toLocalDate().toString()
        else -> value.toString()
    }

    private fun compileMappings(
        config: FlowConfig,
        headerIndex: Map<String, Int>
    ): Triple<List<String>, List<(Array<String>) -> Any?>, ((Array<String>) -> Boolean)?> {
        val fieldNames = ArrayList<String>(config.mapping.size)
        val evaluators = ArrayList<(Array<String>) -> Any?>(config.mapping.size)
        for ((solrField, expr) in config.mapping) {
            fieldNames.add(solrField)
            evaluators.add(ExpressionCompiler.compile(expr, headerIndex))
        }
        val filterFn = config.filter?.let { ExpressionCompiler.compileFilter(it, headerIndex) }
        return Triple(fieldNames, evaluators, filterFn)
    }

    private fun startBatch(baos: ByteArrayOutputStream): JsonGenerator {
        val gen = jsonFactory.createGenerator(baos)
        gen.writeStartArray()
        return gen
    }

    private fun writeJsonValue(gen: JsonGenerator, field: String, value: Any) {
        when (value) {
            is String -> gen.writeStringField(field, value)
            is Double -> gen.writeNumberField(field, value)
            is Long -> gen.writeNumberField(field, value)
            is Int -> gen.writeNumberField(field, value)
            is Boolean -> gen.writeBooleanField(field, value)
            is List<*> -> {
                if (value.isEmpty()) return
                gen.writeArrayFieldStart(field)
                for (item in value) {
                    if (item != null) gen.writeString(item.toString())
                }
                gen.writeEndArray()
            }
            else -> gen.writeStringField(field, value.toString())
        }
    }
}
