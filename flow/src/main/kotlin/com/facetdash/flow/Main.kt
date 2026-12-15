package com.facetdash.flow

import com.facetdash.flow.demo.SyntheticDataGenerator
import com.facetdash.flow.demo.SyntheticIndustry
import com.facetdash.flow.demo.SyntheticLanguage
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import kotlin.system.exitProcess

internal class CliExitException(val code: Int, message: String? = null) : RuntimeException(message)

fun main(args: Array<String>) {
    val code = runCli(args)
    if (code != 0) exitProcess(code)
}

internal fun runCli(args: Array<String>): Int {
    return try {
        executeCli(args)
    } catch (e: CliExitException) {
        e.code
    } catch (e: Exception) {
        System.err.println("ERROR: ${BatchSolrSink.summarizeError(e)}")
        var cause = e.cause
        var depth = 0
        while (cause != null && depth < 3) {
            val causeMsg = BatchSolrSink.summarizeError(cause)
            if (causeMsg.isNotBlank() && e.message?.contains(causeMsg) != true) {
                System.err.println("   Caused by: $causeMsg")
            }
            cause = cause.cause
            depth++
        }
        System.err.flush()
        1
    }
}

private fun executeCli(args: Array<String>): Int {
    if (args.isEmpty()) {
        printUsage()
        return 1
    }

    val command = args[0].lowercase()
    if (command == "help" || command == "--help" || command == "-h") {
        printUsage()
        return 0
    }
    val positional = mutableListOf<String>()
    val options = mutableMapOf<String, String>()

    val booleanFlags = setOf("stdin", "stream", "dry-run", "help")
    var i = 1
    while (i < args.size) {
        val a = args[i]
        if (a == "-h" || a == "--help") {
            printUsage()
            return 0
        } else if (a.startsWith("--")) {
            val eqIdx = a.indexOf('=')
            if (eqIdx > 0) {
                options[a.substring(2, eqIdx)] = a.substring(eqIdx + 1)
            } else {
                val key = a.substring(2)
                if (key in booleanFlags || i + 1 >= args.size || args[i + 1].startsWith("--")) {
                    options[key] = "true"
                } else {
                    options[key] = args[++i]
                }
            }
        } else {
            positional.add(a)
        }
        i++
    }

    val projectsDir = Paths.get(
        options["projects-dir"]
            ?: System.getenv("FACETDASH_PROJECTS_DIR")
            ?: "../projects"
    ).toAbsolutePath().normalize()

    val solrUrl = options["solr"]
        ?: System.getenv("FACETDASH_SOLR_URL")
        ?: "http://localhost:8080/solr"
    val solrUser = options["solr-user"] ?: System.getenv("FACETDASH_SOLR_USER")
    val solrPass = options["solr-pass"] ?: System.getenv("FACETDASH_SOLR_PASS")
    fun openSolrClient() = SolrHttpClient(solrUrl, solrUser, solrPass)

    when (command) {
        "init" -> {
            val project = positional.firstOrNull() ?: fail("Usage: flow init <project-name>")
            initProject(projectsDir.resolve(project), project)
        }
        "generate" -> {
            val project = positional.firstOrNull()
                ?: fail("Usage: flow generate <project-name> [--rows N] [--industry retail|helpdesk|website|finance|jdbc|wikimedia] [--language en|nl]")
            val industry = try {
                options["industry"]?.let { SyntheticIndustry.parse(it) }
                    ?: SyntheticIndustry.inferFromProjectName(project)
            } catch (e: IllegalArgumentException) {
                fail(e.message ?: "Invalid --industry value.")
            }
            val language = try {
                SyntheticLanguage.parse(options["language"] ?: "en")
            } catch (e: IllegalArgumentException) {
                fail(e.message ?: "Invalid --language value.")
            }
            val projectDir = projectsDir.resolve(project)
            if (!industry.generatesCsv) {
                println("== Scaffolding ${industry.cliName} sample project '$project' -> $projectDir ==")
                SyntheticDataGenerator.scaffoldProjectIfMissing(
                    projectDir = projectDir,
                    projectName = project,
                    industry = industry,
                    language = language
                )
                if (industry == SyntheticIndustry.JDBC) {
                    println("   Next steps:")
                    println("     1. Seed embedded H2 DB: java projects/$project/flow/sources/StoreDb.java --init")
                    println("     2. Ingest into Solr:    flow run $project")
                } else if (industry == SyntheticIndustry.WIKIMEDIA) {
                    println("   Next step:")
                    println("     Stream live edits:      flow run $project --max-events 500")
                }
            } else {
                val defaultRows = if (industry == SyntheticIndustry.FINANCE) 36_000L else 5_000_000L
                val rows = options["rows"]?.let { raw ->
                    raw.toLongOrNull()?.takeIf { it > 0 } ?: fail("Invalid --rows value '$raw'. Must be a positive integer.")
                } ?: defaultRows
                val explicitOut = options["output"]?.let { Paths.get(it) }
                val outFile = explicitOut ?: projectDir.resolve("flow/sources/${industry.defaultCsvName}")
                if (explicitOut == null) {
                    SyntheticDataGenerator.scaffoldProjectIfMissing(
                        projectDir = projectDir,
                        projectName = project,
                        industry = industry,
                        language = language,
                        csvFileName = industry.defaultCsvName
                    )
                }
                SyntheticDataGenerator.generate(outFile, rows, industry, language)
            }
        }
        "validate" -> {
            val project = positional.firstOrNull() ?: fail("Usage: flow validate <project-name> [--file <name.yaml>]")
            val report = ProjectValidator.validate(project, projectsDir.resolve(project), options["file"])
            if (!report.isValid) return 1
        }
        "stats" -> {
            val project = positional.firstOrNull() ?: fail("Usage: flow stats <project-name>")
            val solr = openSolrClient()
            if (!solr.isAlive()) fail("Cannot reach Solr at $solrUrl. Start the engine first.")
            ProjectValidator.printStats(project, projectsDir.resolve(project), solr)
        }
        "optimize" -> {
            val project = positional.firstOrNull() ?: fail("Usage: flow optimize <project-name> [--segments 4]")
            val segments = options["segments"]?.toIntOrNull() ?: 4
            val solr = openSolrClient()
            if (!solr.isAlive()) fail("Cannot reach Solr at $solrUrl. Start the engine first.")
            val before = solr.getCoreInfo(project) ?: fail("Core '$project' is not loaded in Solr.")
            println("== Optimizing '$project' (${before.segmentCount} segments -> max $segments segments) ==")
            val t0 = System.nanoTime()
            solr.optimize(project, segments)
            val sec = (System.nanoTime() - t0) / 1_000_000_000.0
            val after = solr.getCoreInfo(project)!!
            println(String.format(java.util.Locale.US, "== Done in %.2fs: %d segments (%.1f MB) ==", sec, after.segmentCount, after.sizeInBytes / 1_048_576.0))
        }
        "run" -> {
            val project = positional.firstOrNull()
                ?: fail("Usage: flow run <project-name> [--file <name.yaml>] [--dry-run] [--limit N] [--stdin] [--stream] [--flush-ms N] [--flush-batch N] [--max-events N]")
            val dryRun = options["dry-run"]?.equals("true", ignoreCase = true) == true
            val dryRunLimit = options["limit"]?.let { raw ->
                raw.toIntOrNull()?.takeIf { it > 0 } ?: fail("Invalid --limit value '$raw'. Must be a positive integer.")
            } ?: 5
            val solr = openSolrClient()
            if (!dryRun && !solr.isAlive()) {
                fail("Cannot reach Solr at $solrUrl. Start the engine first via engine/bin/start.cmd (or start.sh).")
            }
            val runOptions = FlowRunner.RunOptions(
                useStdin = options["stdin"]?.equals("true", ignoreCase = true) == true,
                streamOverride = options["stream"]?.equals("true", ignoreCase = true) == true,
                flushIntervalMsOverride = options["flush-ms"]?.toLongOrNull(),
                flushBatchSizeOverride = options["flush-batch"]?.toIntOrNull(),
                maxEventsOverride = options["max-events"]?.toLongOrNull(),
                configFile = options["file"],
                dryRun = dryRun,
                dryRunLimit = dryRunLimit
            )
            FlowRunner(solr).run(project, projectsDir.resolve(project), runOptions)
        }
        "reload" -> {
            val project = positional.firstOrNull() ?: fail("Usage: flow reload <project-name>")
            val solr = openSolrClient()
            if (!solr.isAlive()) {
                fail("Cannot reach Solr at $solrUrl. Start the engine first via engine/bin/start.cmd (or start.sh).")
            }
            reloadProjectCore(project, projectsDir.resolve(project), solr)
        }
        "bench" -> {
            val project = positional.firstOrNull() ?: fail("Usage: flow bench <project-name> [--iterations 25]")
            val iterations = options["iterations"]?.toIntOrNull() ?: 25
            val solr = openSolrClient()
            if (!solr.isAlive()) {
                fail("Cannot reach Solr at $solrUrl. Start the engine first via engine/bin/start.cmd (or start.sh).")
            }
            BenchmarkRunner(solr).run(project, projectsDir.resolve(project), iterations)
        }
        else -> {
            System.err.println("Unknown command: $command")
            printUsage()
            return 1
        }
    }
    return 0
}

internal fun initProject(projectDir: Path, name: String) {
    // Use data/slot_a/ so zero-downtime mode: swap alternates cleanly between slot_a and slot_b
    val slotADir = projectDir.resolve("data/slot_a")
    val flowDir = projectDir.resolve("flow")
    val dashDir = projectDir.resolve("dashboards")
    Files.createDirectories(slotADir)
    Files.createDirectories(flowDir.resolve("sources"))
    Files.createDirectories(dashDir)

    val coreProps = slotADir.resolve("core.properties")
    if (!Files.exists(coreProps)) {
        Files.writeString(coreProps, "name=$name\nconfigSet=facetdash_default\ndataDir=index\n", StandardCharsets.UTF_8)
    }

    val gitIgnore = projectDir.resolve(".gitignore")
    if (!Files.exists(gitIgnore)) {
        Files.writeString(
            gitIgnore,
            """
            # Keep dashboards/ and flow/ in Git; exclude transient locks, logs, and local binary indexes
            **/write.lock
            **/tlog/
            data/
            """.trimIndent() + "\n",
            StandardCharsets.UTF_8
        )
    }

    val flowYaml = flowDir.resolve("flow.yaml")
    if (!Files.exists(flowYaml)) {
        Files.writeString(
            flowYaml,
            """
            # yaml-language-server: ${'$'}schema=https://facetda.sh/schemas/flow.schema.json
            mode: swap                          # "swap" (zero-downtime), "replace", or "upsert"
            batch_size: 5000
            threads: 6
            skip_bad_rows: false
            csv:
              file: "sources/*.csv"
              delimiter: ","
              has_header: true
            mapping:
              id: "${'$'}{id}"
              txt_title: "${'$'}{title}"
              dim_category: "${'$'}{category}"
              num_value: "double(value)"
            """.trimIndent() + "\n",
            StandardCharsets.UTF_8
        )
    }

    val dashYaml = dashDir.resolve("overview.yaml")
    if (!Files.exists(dashYaml)) {
        Files.writeString(
            dashYaml,
            """
            # yaml-language-server: ${'$'}schema=https://facetda.sh/schemas/dashboard.schema.json
            id: overview
            title: "$name Explorer"
            default_search:
              fields: ["txt_title^3", "_text_"]
              placeholder: "Search records..."
            kpis:
              - { id: total_records, label: "Records", expr: "count()", format: integer }
              - { id: total_value,   label: "Total Value", expr: "sum(num_value)", format: number }
              - { id: avg_value,     label: "Average", expr: "avg(num_value)", format: number }
            facets:
              - { field: dim_category, label: "Category", type: terms, multi_select: OR, limit: 15, metric: "sum(num_value)", sort_by: metric_desc }
            charts: []
            records_table:
              page_size: 25
              columns:
                - { field: txt_title, label: "Title" }
                - { field: dim_category, label: "Category" }
                - { field: num_value, label: "Value", format: number }
            """.trimIndent() + "\n",
            StandardCharsets.UTF_8
        )
    }
    println("Initialized portable project '$name' (swap-ready slot_a layout) at: $projectDir")
}

internal fun detectActiveCoreDir(dataDir: Path): Path? {
    val candidates = listOf(dataDir.resolve("slot_a"), dataDir.resolve("slot_b"), dataDir)
    // Prefer a slot/dir with an explicit core.properties; fall back to one with an index/ directory
    val withProps = candidates.filter { Files.exists(it.resolve("core.properties")) }
    if (withProps.size == 1) return withProps.first()
    if (withProps.size > 1) {
        return withProps.maxByOrNull { Files.getLastModifiedTime(it.resolve("core.properties")).toMillis() }
    }
    val withIndex = candidates.filter { Files.isDirectory(it.resolve("index")) }
    if (withIndex.isNotEmpty()) {
        return withIndex.maxByOrNull { Files.getLastModifiedTime(it.resolve("index")).toMillis() }
    }
    return null
}

internal fun reloadProjectCore(projectName: String, projectDir: Path, solr: SolrHttpClient): CoreInfo {
    val dataDir = projectDir.resolve("data")
    if (!Files.isDirectory(dataDir)) {
        fail("Project data directory not found: $dataDir")
    }
    val coreDir = detectActiveCoreDir(dataDir)
        ?: fail("No Solr index or core.properties found under $dataDir. Run 'flow run $projectName' first.")

    println("== Reloading project '$projectName' from $coreDir ==")
    if (solr.coreExists(projectName)) {
        print("   Unloading existing core (keeping data)... ")
        solr.unloadCore(projectName, deleteData = false)
        println("done.")
    }
    print("   Registering core in Solr... ")
    solr.loadExistingCore(projectName, coreDir)
    val info = solr.getCoreInfo(projectName)
        ?: fail("Core '$projectName' did not appear after reload.")
    println(
        String.format(
            java.util.Locale.US,
            "done (%,d docs, %.1f MB).",
            info.numDocs, info.sizeInBytes / 1_048_576.0
        )
    )
    return info
}

private fun printUsage() {
    println(
        """
        FacetDash Flow CLI (Pure JVM + Apache Solr)

        Usage:
          flow <command> <project> [options]

        Commands:
          init <project>                      Create a new swap-ready project (data/, flow/, dashboards/)
          validate <project> [--file <yaml>]  Validate flow config(s), hierarchies, transforms, and dashboards
          stats <project>                     Show live Solr core stats (docs, size, segments, dashboards)
          reload <project>                    Safely unload and reload an on-disk project core in Solr
          optimize <project> [--segments N]   Merge Lucene segments for faster analytics (default: 4)
          bench <project> [--iterations N]    Run faceted analytics latency benchmark suite

          generate <project> [options]        Generate synthetic demo data (+ flow config & dashboard if new)
            --rows <N>                        Number of rows to generate (default: 5000000; finance actuals default: 36000)
            --industry <name>                 Dataset domain: retail | helpdesk | website | finance | jdbc | wikimedia
                                                retail    - Orders, SKUs, categories, revenue & margins
                                                helpdesk  - Support tickets, searchable text, resolution & SLA hours
                                                website   - Sessions, traffic sources, landing pages & conversions
                                                finance   - Multi-fact actuals (day/team/GL) + monthly budget (month/dept/acct)
                                                jdbc      - Embedded H2 SQL music store with incremental watermarks
                                                wikimedia - Live Wikipedia & Wikidata SSE JSONL stream
            --language <code>                 Dataset & dashboard language: en | nl (default: en)
            --output <path>                   Write CSV to a custom file path (skips project scaffolding)

          run <project> [options]             Ingest CSV, JSONL, JDBC, command plugin, or stdin into Solr
            --file <name.yaml>                Run a specific fact flow file inside flow/ (e.g. actuals.yaml)
            --dry-run                         Preview mapped Solr JSON documents without touching Solr
            --limit <N>                       Max documents to print with --dry-run (default: 5)
            --stdin                           Read JSONL records from standard input (overrides source path)
            --stream                          Near-real-time micro-batch mode (softCommit + Ctrl+C flush)
            --flush-ms <N>                    Streaming flush interval in ms (default: 2000)
            --flush-batch <N>                 Streaming micro-batch size (default: 200)
            --max-events <N>                  Stop streaming after N indexed events (default: unlimited)

        Global options:
          --projects-dir <path>               Path to projects/ folder (default: ../projects)
          --solr <url>                        Solr base URL (default: http://localhost:8080/solr)
          --solr-user <user>                  Optional Solr BasicAuth username (or env FACETDASH_SOLR_USER)
          --solr-pass <pass>                  Optional Solr BasicAuth password (or env FACETDASH_SOLR_PASS)
          --help, -h                          Show this help text

        Examples:
          flow generate demo_retail --rows 100000
          flow generate my_helpdesk --rows 50000 --industry helpdesk --language nl
          flow generate my_site --rows 100000 --industry website --language en
          flow generate demo_finance --rows 36000 --industry finance --language en
          flow run demo_finance
          flow run demo_finance --file actuals.yaml
        """.trimIndent()
    )
}

private fun fail(msg: String): Nothing {
    System.err.println("ERROR: $msg")
    throw CliExitException(1, msg)
}
