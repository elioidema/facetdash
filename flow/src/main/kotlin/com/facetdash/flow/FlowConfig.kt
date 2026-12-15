package com.facetdash.flow

import com.fasterxml.jackson.annotation.JsonIgnoreProperties
import com.fasterxml.jackson.annotation.JsonProperty
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.dataformat.yaml.YAMLFactory
import com.fasterxml.jackson.module.kotlin.KotlinModule
import com.fasterxml.jackson.module.kotlin.readValue
import java.nio.file.Files
import java.nio.file.Path

@JsonIgnoreProperties(ignoreUnknown = true)
data class FlowConfig(
    /** Optional fact name stamped into `dim_fact_type` and used to namespace `id` in multi-fact cores */
    val fact: String? = null,
    /** "replace", "replace_fact", "swap" (zero-downtime slot_a/slot_b atomic swap), or "upsert" */
    val mode: String = "replace",
    @JsonProperty("batch_size") val batchSize: Int = 5000,
    val threads: Int = 6,
    /** Optional: optimize index to N segments after a replace/swap load (e.g. 1 or 4) */
    @JsonProperty("optimize_segments") val optimizeSegments: Int? = null,
    @JsonProperty("skip_bad_rows") val skipBadRows: Boolean = false,
    /** Optional row filter expression (e.g. "long(quantity) > 0") */
    val filter: String? = null,
    val csv: CsvConfig? = null,
    val jsonl: JsonlConfig? = null,
    val jdbc: JdbcConfig? = null,
    val command: CommandConfig? = null,
    val stream: StreamConfig? = null,
    /** Optional per-file hierarchy rollup definitions (merged over project-level flow/hierarchies.yaml) */
    val hierarchies: Map<String, HierarchyConfig> = emptyMap(),
    val mapping: Map<String, String>
) {
    val transformScript: String?
        get() = csv?.transformScript ?: jsonl?.transformScript ?: jdbc?.transformScript ?: command?.transformScript

    fun activeSourceCount(): Int = listOfNotNull(csv, jsonl, jdbc, command).size
}

@JsonIgnoreProperties(ignoreUnknown = true)
data class HierarchiesFile(
    val hierarchies: Map<String, HierarchyConfig> = emptyMap()
)

@JsonIgnoreProperties(ignoreUnknown = true)
data class HierarchyConfig(
    /** "calendar" (built-in date rollup) or "lookup" (CSV/inline parent hierarchy table) */
    val type: String = "lookup",
    /** For type=lookup: CSV path relative to flow/ (e.g. "sources/org_hierarchy.csv") */
    val file: String? = null,
    val delimiter: String = ",",
    val charset: String = "UTF-8",
    /** Optional inline rows for small lookup hierarchies instead of an external CSV */
    val rows: List<Map<String, String>> = emptyList(),
    /** Ordered levels from coarsest -> finest (e.g. year -> quarter -> month -> day, or division -> department -> team) */
    val levels: List<HierarchyLevelConfig> = emptyList(),
    /** Optional Solr hier_* field populated with slash-encoded paths ("0/A", "1/A/B", ...) */
    @JsonProperty("path_field") val pathField: String? = null,
    /** Behavior when a lookup key is not found: "warn" (default), "error", or "ignore" */
    @JsonProperty("on_unmapped") val onUnmapped: String = "warn"
)

@JsonIgnoreProperties(ignoreUnknown = true)
data class HierarchyLevelConfig(
    /** Target Solr field name for this level (e.g. "dt_month", "dim_department") */
    val field: String,
    /** For type=calendar: "year", "quarter", "month", "week", or "day" */
    val grain: String? = null,
    /** For type=lookup: column name in lookup CSV / inline rows (defaults to field name) */
    val column: String? = null
)

@JsonIgnoreProperties(ignoreUnknown = true)
data class CsvConfig(
    // Single CSV file path or glob pattern relative to flow/ (e.g. "sources/sales_*.csv")
    val file: String,
    val delimiter: String = ",",
    val quote: String = "\"",
    @JsonProperty("has_header") val hasHeader: Boolean = true,
    @JsonProperty("skip_empty_lines") val skipEmptyLines: Boolean = true,
    val charset: String = "UTF-8",
    // Optional Java transform class relative to flow/ (compiled in-memory via JDK 21 javac)
    @JsonProperty("transform_script") val transformScript: String? = null
)

@JsonIgnoreProperties(ignoreUnknown = true)
data class JsonlConfig(
    // Single JSONL/NDJSON file path or glob pattern relative to flow/ (e.g. "sources/events_*.jsonl")
    val file: String,
    val charset: String = "UTF-8",
    @JsonProperty("transform_script") val transformScript: String? = null
)

@JsonIgnoreProperties(ignoreUnknown = true)
data class JdbcConfig(
    // JDBC connection URL (supports ${env:VAR} interpolation)
    val url: String,
    val user: String? = null,
    val password: String? = null,
    // Optional explicit JDBC driver class name (auto-discovered via ServiceLoader if omitted)
    val driver: String? = null,
    // Optional driver JAR path relative to flow/ (also auto-scans flow/drivers/ and engine/app/drivers/)
    @JsonProperty("driver_jar") val driverJar: String? = null,
    // SQL SELECT query (supports :watermark placeholder when watermark_column is configured)
    val query: String,
    @JsonProperty("fetch_size") val fetchSize: Int = 5000,
    // Optional incremental sync watermark column (stored in <project>/data/.watermark after commit)
    @JsonProperty("watermark_column") val watermarkColumn: String? = null,
    @JsonProperty("watermark_initial") val watermarkInitial: String = "0",
    // Optional Java transform class relative to flow/
    @JsonProperty("transform_script") val transformScript: String? = null
)

@JsonIgnoreProperties(ignoreUnknown = true)
data class CommandConfig(
    /** Executable and arguments (e.g. ["python", "sources/fetch_api.py"]), run with cwd = projects/<name>/flow/ */
    val exec: List<String> = emptyList(),
    /** Optional extra environment variables passed to the command (supports ${env:VAR} interpolation) */
    val env: Map<String, String> = emptyMap(),
    val charset: String = "UTF-8",
    /** Optional incremental watermark JSON dot-path (passed via FACETDASH_WATERMARK env var and ${watermark} arg placeholder) */
    @JsonProperty("watermark_column") val watermarkColumn: String? = null,
    @JsonProperty("watermark_initial") val watermarkInitial: String = "0",
    /** Optional Java transform class relative to flow/ */
    @JsonProperty("transform_script") val transformScript: String? = null
)

@JsonIgnoreProperties(ignoreUnknown = true)
data class StreamConfig(
    val enabled: Boolean = false,
    /** Flush & soft-commit buffered events to Solr at least every N milliseconds */
    @JsonProperty("flush_interval_ms") val flushIntervalMs: Long = 2000L,
    /** Flush early whenever N events accumulate in the streaming buffer */
    @JsonProperty("flush_batch_size") val flushBatchSize: Int = 200,
    /** Optional stop limit (0 = stream continuously until EOF or Ctrl+C) */
    @JsonProperty("max_events") val maxEvents: Long = 0L
)

object EnvInterpolator {
    private val envRegex = Regex("""\$\{env:([A-Za-z0-9_]+)(?::-(.*?))?}""")

    fun resolve(value: String?): String? {
        if (value == null) return null
        return envRegex.replace(value) { m ->
            val varName = m.groupValues[1]
            val defaultVal = m.groupValues[2]
            System.getenv(varName) ?: defaultVal
        }
    }
}

object FlowConfigLoader {
    private val yamlMapper: ObjectMapper = ObjectMapper(YAMLFactory())
        .registerModule(KotlinModule.Builder().build())

    private val sharedFileNames = setOf("hierarchies.yaml", "hierarchies.yml")

    fun load(path: Path): FlowConfig = yamlMapper.readValue(path.toFile())

    fun isHierarchiesFileName(fileName: String): Boolean = fileName.lowercase() in sharedFileNames

    /**
     * Loads optional project-level `flow/hierarchies.yaml` (or `.yml`) and merges any
     * per-file `config.hierarchies` overrides on top.
     */
    fun loadMergedHierarchies(flowDir: Path, config: FlowConfig): Map<String, HierarchyConfig> {
        val merged = LinkedHashMap<String, HierarchyConfig>()
        val shared = listOf("hierarchies.yaml", "hierarchies.yml")
            .map { flowDir.resolve(it) }
            .firstOrNull { Files.isRegularFile(it) }
        if (shared != null) {
            val parsed: HierarchiesFile = yamlMapper.readValue(shared.toFile())
            merged.putAll(parsed.hierarchies)
        }
        merged.putAll(config.hierarchies)
        return merged
    }

    /**
     * Resolves which flow YAML files should run for a project:
     *   - If `explicitFile` is provided (e.g. `--file actuals.yaml`), returns just that file.
     *   - Otherwise, if `flow/flow.yaml` exists, returns `[flow.yaml]` (classic single-fact mode).
     *   - Otherwise, returns all `.yaml` / `.yml` files under `flow/` (excluding `hierarchies.yaml`) sorted by name.
     */
    fun resolveFlowFiles(flowDir: Path, explicitFile: String? = null): List<Path> {
        if (!explicitFile.isNullOrBlank()) {
            val p = flowDir.resolve(explicitFile).normalize()
            require(Files.isRegularFile(p)) { "Missing flow config: $p" }
            require(!isHierarchiesFileName(p.fileName.toString())) {
                "'${p.fileName}' is a shared hierarchies definition, not an executable fact flow."
            }
            return listOf(p)
        }
        val defaultFile = flowDir.resolve("flow.yaml")
        if (Files.isRegularFile(defaultFile)) {
            return listOf(defaultFile)
        }
        if (!Files.isDirectory(flowDir)) {
            error("Missing flow directory: $flowDir")
        }
        val discovered = Files.list(flowDir).use { stream ->
            stream
                .filter { Files.isRegularFile(it) }
                .filter { p ->
                    val name = p.fileName.toString().lowercase()
                    (name.endsWith(".yaml") || name.endsWith(".yml")) && !isHierarchiesFileName(name)
                }
                .sorted()
                .toList()
        }
        require(discovered.isNotEmpty()) {
            "Missing flow config: expected $defaultFile or fact YAML files under $flowDir"
        }
        return discovered
    }

    /**
     * Computes the effective fact name for a flow config file:
     *   - Explicit `config.fact` always wins.
     *   - For multi-fact files (filename != `flow.yaml` / `flow.yml`), defaults to the filename stem (e.g. `actuals.yaml` -> `actuals`).
     *   - For single-file `flow.yaml` without `fact:`, returns `null` (preserves classic single-fact behavior).
     */
    fun effectiveFactName(configFile: Path, config: FlowConfig): String? {
        config.fact?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        val fileName = configFile.fileName.toString()
        val lower = fileName.lowercase()
        if (lower == "flow.yaml" || lower == "flow.yml") return null
        return fileName.substringBeforeLast('.').trim().takeIf { it.isNotEmpty() }
    }
}
