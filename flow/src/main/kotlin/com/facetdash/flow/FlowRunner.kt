package com.facetdash.flow

import java.io.BufferedReader
import java.io.InputStream
import java.io.InputStreamReader
import java.nio.charset.Charset
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * High-throughput ingestion orchestrator coordinating flow resolution, core swap lifecycle
 * ([CoreSwapManager]), incremental watermarks ([WatermarkStore]), unified mapping
 * ([DocumentMapper]), source adapters ([CsvSource], [JsonlSource], [JdbcSource], [CommandSource]),
 * and Solr sinks ([BatchSolrSink], [StreamingSolrSink]).
 */
class FlowRunner(
    private val solr: SolrHttpClient
) {
    private val coreSwap = CoreSwapManager(solr)

    data class RunOptions(
        val useStdin: Boolean = false,
        val streamOverride: Boolean = false,
        val flushIntervalMsOverride: Long? = null,
        val flushBatchSizeOverride: Int? = null,
        val maxEventsOverride: Long? = null,
        val stdinStream: InputStream = System.`in`,
        val configFile: String? = null,
        val dryRun: Boolean = false,
        val dryRunLimit: Int = 5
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
        val mode = resolveEffectiveMode(projectName, configFile, config, factName, isStreaming, options.streamOverride, isSingleFileRun)

        val rowTransform: RowTransform? = config.transformScript?.let { scriptRel ->
            val scriptPath = flowDir.resolve(scriptRel).normalize()
            println("   Compiling transform script: $scriptPath")
            TransformCompiler.compile(scriptPath)
        }

        val mapper = DocumentMapper(config, factName, enricher, rowTransform)
        val watermarkStore = WatermarkStore(dataDir, factName)
        val watermarkColumn = if (!useStdin) (config.jdbc?.watermarkColumn ?: config.command?.watermarkColumn) else null
        val watermarkInitial = config.jdbc?.watermarkInitial ?: config.command?.watermarkInitial ?: "0"
        val activeWatermark = watermarkStore.readInitial(mode, watermarkColumn, watermarkInitial)

        if (options.dryRun) {
            return runDryRun(
                projectName = projectName,
                flowDir = flowDir,
                config = config,
                factName = factName,
                mapper = mapper,
                enricher = enricher,
                useStdin = useStdin,
                activeWatermark = activeWatermark,
                options = options
            )
        }

        return if (isStreaming) {
            runStreaming(
                projectName = projectName,
                flowDir = flowDir,
                dataDir = dataDir,
                config = config,
                mapper = mapper,
                enricher = enricher,
                watermarkStore = watermarkStore,
                mode = mode,
                useStdin = useStdin,
                watermarkColumn = watermarkColumn,
                activeWatermark = activeWatermark,
                options = options
            )
        } else {
            runBatch(
                projectName = projectName,
                flowDir = flowDir,
                dataDir = dataDir,
                config = config,
                factName = factName,
                mapper = mapper,
                enricher = enricher,
                watermarkStore = watermarkStore,
                mode = mode,
                useStdin = useStdin,
                watermarkColumn = watermarkColumn,
                activeWatermark = activeWatermark,
                options = options
            )
        }
    }

    private fun resolveEffectiveMode(
        projectName: String,
        configFile: Path,
        config: FlowConfig,
        factName: String?,
        isStreaming: Boolean,
        streamOverride: Boolean,
        isSingleFileRun: Boolean
    ): String {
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
            if (streamOverride) {
                println("   Note: --stream overrides mode '$mode' -> 'upsert' for live ingestion.")
                mode = "upsert"
            } else {
                error("Streaming mode (stream.enabled: true) cannot use 'mode: $mode'. Set 'mode: upsert' in ${configFile.fileName}.")
            }
        }
        return mode
    }

    private fun runDryRun(
        projectName: String,
        flowDir: Path,
        config: FlowConfig,
        factName: String?,
        mapper: DocumentMapper,
        enricher: HierarchyEnricher,
        useStdin: Boolean,
        activeWatermark: String?,
        options: RunOptions
    ): IngestResult {
        val limit = options.dryRunLimit.coerceAtLeast(1)
        val factTag = if (factName != null) " [fact=$factName]" else ""
        println("== Dry-run preview for project '$projectName'$factTag (limit: $limit doc(s), Solr untouched) ==")
        val startNs = System.nanoTime()
        val sink = DryRunSink(mapper, limit, config.skipBadRows)

        val sourcesProcessed = when {
            useStdin -> {
                val cs = Charset.forName(config.jsonl?.charset ?: "UTF-8")
                val reader = BufferedReader(InputStreamReader(options.stdinStream, cs))
                JsonlSource.streamReader(reader, "stdin", mapper, sink, maxEvents = limit.toLong())
                1
            }
            config.csv != null -> {
                val csvFiles = CsvFileResolver.resolve(flowDir, config.csv.file)
                CsvSource.stream(config.csv, csvFiles, mapper, sink)
                csvFiles.size
            }
            config.jsonl != null -> {
                val jsonlFiles = CsvFileResolver.resolve(flowDir, config.jsonl.file)
                JsonlSource.streamFiles(config.jsonl, jsonlFiles, mapper, sink)
                jsonlFiles.size
            }
            config.command != null -> {
                CommandSource.stream(
                    projectName = projectName,
                    flowDir = flowDir,
                    cmdCfg = config.command,
                    activeWatermark = activeWatermark,
                    mapper = mapper,
                    sink = sink,
                    maxEvents = limit.toLong()
                )
                1
            }
            else -> {
                JdbcSource.stream(flowDir, config.jdbc!!, activeWatermark, mapper, sink)
                1
            }
        }

        sink.documents.forEachIndexed { idx, json ->
            println("--- Document #${idx + 1} ---")
            println(json)
        }
        enricher.reportWarnings()
        val totalSec = (System.nanoTime() - startNs) / 1_000_000_000.0
        println(
            String.format(
                Locale.US,
                "== Dry-run complete: previewed %,d doc(s) (filtered: %,d, bad: %,d) in %.2fs ==",
                sink.stats.indexedRows, sink.stats.filteredRows, sink.stats.badRows, totalSec
            )
        )
        return IngestResult(
            sink.stats.indexedRows, sink.stats.filteredRows, sink.stats.badRows, sourcesProcessed,
            false, totalSec, 0.0, totalSec, sink.stats.maxWatermark
        )
    }

    private fun runBatch(
        projectName: String,
        flowDir: Path,
        dataDir: Path,
        config: FlowConfig,
        factName: String?,
        mapper: DocumentMapper,
        enricher: HierarchyEnricher,
        watermarkStore: WatermarkStore,
        mode: String,
        useStdin: Boolean,
        watermarkColumn: String?,
        activeWatermark: String?,
        options: RunOptions
    ): IngestResult {
        val csvFiles = if (!useStdin) config.csv?.let { CsvFileResolver.resolve(flowDir, it.file) } ?: emptyList() else emptyList()
        val jsonlFiles = if (!useStdin) config.jsonl?.let { CsvFileResolver.resolve(flowDir, it.file) } ?: emptyList() else emptyList()
        logBatchHeader(projectName, flowDir, config, factName, mode, useStdin, csvFiles, jsonlFiles, watermarkColumn, activeWatermark)

        val target = coreSwap.prepareTarget(projectName, dataDir, mode, factName)
        val startNs = System.nanoTime()
        val sink = BatchSolrSink(
            solr = solr,
            targetCore = target.targetCore,
            mapper = mapper,
            batchSize = config.batchSize,
            threads = config.threads,
            skipBadRows = config.skipBadRows,
            startNs = startNs
        )

        val sourcesProcessed: Int
        try {
            sourcesProcessed = when {
                useStdin -> {
                    val cs = Charset.forName(config.jsonl?.charset ?: "UTF-8")
                    val reader = BufferedReader(InputStreamReader(options.stdinStream, cs))
                    JsonlSource.streamReader(reader, "stdin", mapper, sink)
                    1
                }
                config.csv != null -> {
                    CsvSource.stream(config.csv, csvFiles, mapper, sink)
                    csvFiles.size
                }
                config.jsonl != null -> {
                    JsonlSource.streamFiles(config.jsonl, jsonlFiles, mapper, sink)
                    jsonlFiles.size
                }
                config.command != null -> {
                    CommandSource.stream(
                        projectName = projectName,
                        flowDir = flowDir,
                        cmdCfg = config.command,
                        activeWatermark = activeWatermark,
                        mapper = mapper,
                        sink = sink
                    )
                    1
                }
                else -> {
                    JdbcSource.stream(flowDir, config.jdbc!!, activeWatermark, mapper, sink)
                    1
                }
            }
            sink.finish()
        } catch (t: Throwable) {
            sink.abort()
            coreSwap.abort(target)
            throw t
        }

        val streamSec = (System.nanoTime() - startNs) / 1_000_000_000.0
        val finalized = coreSwap.commitAndFinalize(target, config.optimizeSegments)

        // Persist updated incremental watermark ONLY after commit/swap succeeds
        val savedWatermark = sink.stats.maxWatermark?.also { wm ->
            watermarkStore.save(wm)
            println("   Updated watermark ($watermarkColumn) -> $wm")
        }

        enricher.reportWarnings()
        val totalSec = (System.nanoTime() - startNs) / 1_000_000_000.0
        val rate = if (totalSec > 0) sink.stats.indexedRows / totalSec else 0.0
        println(
            String.format(
                Locale.US,
                "== Ingested %,d rows (filtered: %,d, bad: %,d) in %.2fs (avg %,8.0f docs/sec; stream %.2fs + commit %.2fs) ==",
                sink.stats.indexedRows, sink.stats.filteredRows, sink.stats.badRows, totalSec, rate, streamSec, finalized.commitSeconds
            )
        )
        return IngestResult(
            sink.stats.indexedRows, sink.stats.filteredRows, sink.stats.badRows, sourcesProcessed,
            finalized.swapped, streamSec, finalized.commitSeconds, totalSec, savedWatermark
        )
    }

    private fun runStreaming(
        projectName: String,
        flowDir: Path,
        dataDir: Path,
        config: FlowConfig,
        mapper: DocumentMapper,
        enricher: HierarchyEnricher,
        watermarkStore: WatermarkStore,
        mode: String,
        useStdin: Boolean,
        watermarkColumn: String?,
        activeWatermark: String?,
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

        coreSwap.prepareStreamingTarget(projectName, dataDir, mode)

        val startNs = System.nanoTime()
        val sink = StreamingSolrSink(
            solr = solr,
            projectName = projectName,
            mapper = mapper,
            watermarkStore = watermarkStore,
            flushBatchSize = flushBatchSize,
            flushIntervalMs = flushIntervalMs,
            skipBadRows = config.skipBadRows,
            startNs = startNs
        )
        val stopRequested = AtomicBoolean(false)
        val activeProcessRef = AtomicReference<Process?>(null)
        val doneLatch = CountDownLatch(1)

        val shutdownHook = Thread({
            stopRequested.set(true)
            activeProcessRef.get()?.destroy()
            runCatching { doneLatch.await(10, TimeUnit.SECONDS) }
        }, "facetdash-stream-shutdown")
        runCatching { Runtime.getRuntime().addShutdownHook(shutdownHook) }

        var closeResult: StreamingSolrSink.CloseResult? = null
        var sourceFailed = false
        try {
            if (useStdin) {
                val cs = Charset.forName(config.jsonl?.charset ?: "UTF-8")
                val reader = BufferedReader(InputStreamReader(options.stdinStream, cs))
                JsonlSource.streamReader(reader, "stdin", mapper, sink, null, stopRequested, maxEvents)
            } else {
                CommandSource.stream(
                    projectName = projectName,
                    flowDir = flowDir,
                    cmdCfg = config.command!!,
                    activeWatermark = activeWatermark,
                    mapper = mapper,
                    sink = sink,
                    stopRequested = stopRequested,
                    maxEvents = maxEvents,
                    activeProcessRef = activeProcessRef
                )
            }
        } catch (t: Throwable) {
            sourceFailed = true
            throw t
        } finally {
            activeProcessRef.get()?.let { proc ->
                if (proc.isAlive) {
                    proc.destroy()
                    if (!proc.waitFor(2, TimeUnit.SECONDS)) proc.destroyForcibly()
                }
            }
            try {
                if (sourceFailed) {
                    sink.abort()
                } else {
                    closeResult = sink.closeAndCommit(watermarkColumn)
                }
            } finally {
                doneLatch.countDown()
                runCatching { Runtime.getRuntime().removeShutdownHook(shutdownHook) }
            }
        }

        val finalClose = closeResult!!
        enricher.reportWarnings()
        val totalSec = (System.nanoTime() - startNs) / 1_000_000_000.0
        val streamSec = (totalSec - finalClose.commitSeconds).coerceAtLeast(0.0)
        println(
            String.format(
                Locale.US,
                "== Streamed %,d rows (filtered: %,d, bad: %,d) in %.2fs ==",
                sink.stats.indexedRows, sink.stats.filteredRows, sink.stats.badRows, totalSec
            )
        )
        return IngestResult(
            sink.stats.indexedRows, sink.stats.filteredRows, sink.stats.badRows, 1,
            false, streamSec, finalClose.commitSeconds, totalSec, finalClose.savedWatermark
        )
    }

    private fun logBatchHeader(
        projectName: String,
        flowDir: Path,
        config: FlowConfig,
        factName: String?,
        mode: String,
        useStdin: Boolean,
        csvFiles: List<Path>,
        jsonlFiles: List<Path>,
        watermarkColumn: String?,
        activeWatermark: String?
    ) {
        val factTag = if (factName != null) " [fact=$factName]" else ""
        when {
            useStdin -> {
                println("== Running JSONL stdin flow for project '$projectName'$factTag ==")
                println(String.format(Locale.US, "   Source: stdin (JSONL) | Mode: %s | Batch: %d | Threads: %d", mode, config.batchSize, config.threads))
            }
            config.csv != null -> {
                val totalBytes = csvFiles.sumOf { Files.size(it) }
                println("== Running CSV flow for project '$projectName'$factTag ==")
                println(String.format(Locale.US, "   Files: %d (%.1f MB total) | Mode: %s | Batch: %d | Threads: %d", csvFiles.size, totalBytes / 1_048_576.0, mode, config.batchSize, config.threads))
            }
            config.jsonl != null -> {
                val totalBytes = jsonlFiles.sumOf { Files.size(it) }
                println("== Running JSONL flow for project '$projectName'$factTag ==")
                println(String.format(Locale.US, "   Files: %d (%.1f MB total) | Mode: %s | Batch: %d | Threads: %d", jsonlFiles.size, totalBytes / 1_048_576.0, mode, config.batchSize, config.threads))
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
                println(String.format(Locale.US, "   Command: %s | Mode: %s | Batch: %d%s", config.command.exec.joinToString(" "), mode, config.batchSize, wmInfo))
            }
        }
    }
}
