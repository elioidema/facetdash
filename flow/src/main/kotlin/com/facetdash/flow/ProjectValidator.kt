package com.facetdash.flow

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.dataformat.yaml.YAMLFactory
import de.siegmar.fastcsv.reader.CsvReader
import java.nio.charset.Charset
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale

data class ValidationReport(
    val errors: List<String>,
    val warnings: List<String>,
    val csvFilesMatched: Int,
    val dashboardsChecked: Int
) {
    val isValid: Boolean get() = errors.isEmpty()
}

object ProjectValidator {
    private val yamlMapper = ObjectMapper(YAMLFactory())
    private val jsonMapper = ObjectMapper()

    private val VALID_MODES = setOf("replace", "replace_fact", "swap", "upsert")
    private val VALID_FORMATS = setOf("currency", "currency_full", "integer", "number", "percent", "date", "datetime")
    private val VALID_FACET_TYPES = setOf("terms", "hierarchy", "range", "date_range")
    private val VALID_CHART_FACET_TYPES = setOf("terms", "date_range", "range")
    private val VALID_CHART_TYPES = setOf("line", "bar", "horizontal_bar", "pie", "donut", "stacked_bar", "stacked_area", "newline")
    private val VALID_MULTI_SELECT = setOf("OR", "AND")
    private val VALID_FACET_SORTS = setOf("metric_desc", "count_desc")
    private val VALID_LANGUAGES = setOf("en", "nl")
    private val ISO_CURRENCY_RE = Regex("^[A-Za-z]{3}$")
    private val SOLR_DATE_GAP_RE = Regex("^\\+?\\d+\\s*(YEAR|YEARS|MONTH|MONTHS|WEEK|WEEKS|DAY|DAYS|HOUR|HOURS|MINUTE|MINUTES)$", RegexOption.IGNORE_CASE)

    fun validate(projectName: String, projectDir: Path, explicitFile: String? = null): ValidationReport {
        val errors = mutableListOf<String>()
        val warnings = mutableListOf<String>()
        var csvCount = 0
        var dashCount = 0

        if (!Files.isDirectory(projectDir)) {
            return ValidationReport(listOf("Project directory does not exist: $projectDir"), emptyList(), 0, 0)
        }

        // 1. Validate required 3-folder structure
        for (sub in listOf("data", "flow", "dashboards")) {
            if (!Files.isDirectory(projectDir.resolve(sub))) {
                errors.add("Missing required folder '$sub/' in $projectDir")
            }
        }

        // 2. Validate flow/*.yaml (single flow.yaml or multiple fact flow files + optional hierarchies.yaml)
        val flowDir = projectDir.resolve("flow")
        val flowFiles = if (Files.isDirectory(flowDir)) {
            try {
                FlowConfigLoader.resolveFlowFiles(flowDir, explicitFile)
            } catch (e: Exception) {
                if (!explicitFile.isNullOrBlank()) {
                    errors.add(e.message ?: "Missing flow config: $explicitFile")
                } else {
                    warnings.add("No flow YAML files found in flow/ (ingestion not configured yet).")
                }
                emptyList()
            }
        } else {
            emptyList()
        }

        for (flowYaml in flowFiles) {
            csvCount += validateFlowFile(flowDir, flowYaml, errors, warnings)
        }

        // 3. Validate dashboards/*.yaml|yml|json
        val dashDir = projectDir.resolve("dashboards")
        if (Files.isDirectory(dashDir)) {
            val dashFiles = Files.list(dashDir).use { s ->
                s.filter { Files.isRegularFile(it) }
                    .filter { it.fileName.toString().matches(Regex(".*\\.(ya?ml|json)$", RegexOption.IGNORE_CASE)) }
                    .sorted()
                    .toList()
            }
            if (dashFiles.isEmpty()) {
                warnings.add("No dashboard definitions (*.yaml / *.json) found in dashboards/.")
            }
            for (df in dashFiles) {
                dashCount++
                validateDashboardFile(df, errors, warnings)
            }
        }

        println("== Validation report for project '$projectName' ==")
        println("   CSV files matched: $csvCount | Dashboards checked: $dashCount")
        for (w in warnings) println("   [WARN]  $w")
        for (e in errors) println("   [ERROR] $e")
        if (errors.isEmpty()) println("   [OK] Project configuration is valid.")
        return ValidationReport(errors, warnings, csvCount, dashCount)
    }

    private fun validateFlowFile(
        flowDir: Path,
        flowYaml: Path,
        errors: MutableList<String>,
        warnings: MutableList<String>
    ): Int {
        val fileLabel = flowYaml.fileName.toString()
        var filesMatched = 0
        try {
            val cfg = FlowConfigLoader.load(flowYaml)
            val factName = FlowConfigLoader.effectiveFactName(flowYaml, cfg)
            if (cfg.mode.lowercase() !in VALID_MODES) {
                errors.add("$fileLabel: invalid flow mode '${cfg.mode}'. Expected: replace, replace_fact, swap, or upsert.")
            }
            if (cfg.mode.equals("replace_fact", ignoreCase = true) && factName == null) {
                errors.add("$fileLabel: 'mode: replace_fact' requires 'fact: <name>' (or a named fact file).")
            }
            if (cfg.mapping.isEmpty()) {
                errors.add("$fileLabel: 'mapping' must define at least one field (including 'id').")
            } else if (!cfg.mapping.containsKey("id")) {
                errors.add("$fileLabel: 'mapping' is missing required unique key field 'id'.")
            }
            if (cfg.activeSourceCount() != 1) {
                errors.add("$fileLabel: must specify exactly one source block: 'csv:', 'jsonl:', 'jdbc:', or 'command:'.")
            }
            if (cfg.stream?.enabled == true && cfg.mode.lowercase() in setOf("swap", "replace_fact")) {
                errors.add("$fileLabel: cannot combine 'stream.enabled: true' with 'mode: ${cfg.mode}'. Use 'mode: upsert' for streaming.")
            }

            // Validate merged hierarchies (project-level flow/hierarchies.yaml + per-file overrides)
            try {
                val mergedH = FlowConfigLoader.loadMergedHierarchies(flowDir, cfg)
                HierarchyEnricher.build(flowDir, mergedH)
            } catch (e: Exception) {
                errors.add("$fileLabel hierarchies validation failed: ${e.message}")
            }

            var compiledAgainstRealHeaders = false

            // Validate CSV source if configured
            cfg.csv?.let { csvCfg ->
                val files = try {
                    CsvFileResolver.resolve(flowDir, csvCfg.file)
                } catch (e: Exception) {
                    warnings.add("$fileLabel CSV check skipped: ${e.message}")
                    emptyList()
                }
                filesMatched += files.size

                if (files.isNotEmpty()) {
                    val firstCsv = files.first()
                    val delim = csvCfg.delimiter.firstOrNull() ?: ','
                    Files.newBufferedReader(firstCsv, Charset.forName(csvCfg.charset)).use { r ->
                        val it = CsvReader.builder().fieldSeparator(delim).ofCsvRecord(r).iterator()
                        if (!it.hasNext()) {
                            errors.add("$fileLabel: CSV file is empty: $firstCsv")
                        } else {
                            val headerRec = it.next()
                            val headerIdx = HashMap<String, Int>()
                            for (i in 0 until headerRec.fieldCount) {
                                val key = if (csvCfg.hasHeader) headerRec.getField(i).trim() else i.toString()
                                headerIdx[key] = i
                            }
                            validateExpressionsWithHeader(fileLabel, cfg, headerIdx, errors)
                            compiledAgainstRealHeaders = true
                        }
                    }
                }
            }

            // Validate JSONL source if configured
            cfg.jsonl?.let { jsonlCfg ->
                if (jsonlCfg.file.trim() != "-") {
                    val files = try {
                        CsvFileResolver.resolve(flowDir, jsonlCfg.file)
                    } catch (e: Exception) {
                        warnings.add("$fileLabel JSONL check skipped: ${e.message}")
                        emptyList()
                    }
                    filesMatched += files.size
                    if (files.isNotEmpty()) {
                        val firstFile = files.first()
                        val cs = Charset.forName(jsonlCfg.charset)
                        Files.newBufferedReader(firstFile, cs).use { r ->
                            val firstNonBlank = generateSequence { r.readLine() }.firstOrNull { it.isNotBlank() }
                            if (firstNonBlank != null) {
                                try {
                                    jsonMapper.readTree(firstNonBlank)
                                } catch (e: Exception) {
                                    errors.add("$fileLabel: first JSONL line in ${firstFile.fileName} is invalid JSON: ${e.message}")
                                }
                            }
                        }
                    }
                }
            }

            // Validate external command plugin source if configured (does not execute it)
            cfg.command?.let { cmdCfg ->
                if (cmdCfg.exec.isEmpty() || cmdCfg.exec.first().isBlank()) {
                    errors.add("$fileLabel: command.exec must be a non-empty list of [executable, ...args].")
                }
            }

            // Validate JDBC source if configured
            cfg.jdbc?.let { jdbcCfg ->
                val resolvedUrl = EnvInterpolator.resolve(jdbcCfg.url)?.trim()
                if (resolvedUrl.isNullOrEmpty()) {
                    errors.add("$fileLabel: jdbc.url is empty or unresolved.")
                }
                if (jdbcCfg.query.isBlank()) {
                    errors.add("$fileLabel: jdbc.query must not be blank.")
                }
                jdbcCfg.driverJar?.let { jarRel ->
                    val jarPath = flowDir.resolve(jarRel).normalize()
                    if (!Files.exists(jarPath)) {
                        errors.add("$fileLabel: jdbc.driver_jar not found: $jarPath")
                    }
                }
            }

            // Always compile mapping & filter expressions across ALL source types (jsonl, jdbc, command, or CSV without files yet)
            if (!compiledAgainstRealHeaders && cfg.mapping.isNotEmpty()) {
                val syntheticKeys = LinkedHashSet<String>()
                cfg.mapping.values.forEach { syntheticKeys.addAll(ExpressionCompiler.extractKeys(it)) }
                cfg.filter?.let { syntheticKeys.addAll(ExpressionCompiler.extractFilterKeys(it)) }
                val syntheticHeader = syntheticKeys.withIndex().associate { it.value to it.index }
                validateExpressionsWithHeader(fileLabel, cfg, syntheticHeader, errors)
            }

            // Validate transform_script compiles cleanly
            cfg.transformScript?.let { scriptRel ->
                try {
                    TransformCompiler.compile(flowDir.resolve(scriptRel).normalize())
                } catch (e: Exception) {
                    errors.add("$fileLabel transform_script '$scriptRel' failed: ${e.message}")
                }
            }
        } catch (e: Exception) {
            errors.add("Failed to parse flow/$fileLabel: ${e.message}")
        }
        return filesMatched
    }

    private fun validateExpressionsWithHeader(
        fileLabel: String,
        cfg: FlowConfig,
        headerIdx: Map<String, Int>,
        errors: MutableList<String>
    ) {
        for ((field, expr) in cfg.mapping) {
            try {
                ExpressionCompiler.compile(expr, headerIdx)
            } catch (e: Exception) {
                errors.add("$fileLabel mapping '$field: $expr' failed: ${e.message}")
            }
        }
        cfg.filter?.let { fExpr ->
            try {
                ExpressionCompiler.compileFilter(fExpr, headerIdx)
            } catch (e: Exception) {
                errors.add("$fileLabel filter '$fExpr' failed: ${e.message}")
            }
        }
    }

    private fun validateDashboardFile(
        df: Path,
        errors: MutableList<String>,
        warnings: MutableList<String>
    ) {
        val label = df.fileName.toString()
        try {
            val mapper = if (label.endsWith(".json", true)) jsonMapper else yamlMapper
            val node = mapper.readTree(df.toFile())
            if (node == null || !node.isObject) {
                errors.add("$label: dashboard root must be a YAML/JSON object.")
                return
            }

            if (!hasNonBlankText(node, "id")) errors.add("$label: missing required 'id' field.")
            val titleNode = node.path("title")
            if (titleNode.isMissingNode || titleNode.isNull || (titleNode.isTextual && titleNode.asText().isBlank())) {
                errors.add("$label: missing required 'title' field.")
            }

            // Top-level currency & language checks
            if (node.hasNonNull("currency")) {
                val cur = node.path("currency").asText().trim()
                if (!ISO_CURRENCY_RE.matches(cur)) {
                    errors.add("$label: invalid currency '$cur' (expected 3-letter ISO-4217 code like EUR or USD).")
                }
            }
            if (node.hasNonNull("language")) {
                val lang = node.path("language").asText().trim().lowercase()
                if (lang !in VALID_LANGUAGES) {
                    warnings.add("$label: language '$lang' is not in built-in UI locales ($VALID_LANGUAGES); UI will fall back to English.")
                }
            }

            validateKpis(label, node, errors)
            validateFacets(label, node, errors)
            validateCharts(label, node, errors)
            validatePivots(label, node, errors)
            validateRecordsTable(label, node, errors, warnings)
        } catch (e: Exception) {
            errors.add("$label: invalid syntax — ${e.message}")
        }
    }

    private fun validateKpis(label: String, root: JsonNode, errors: MutableList<String>) {
        if (!root.has("kpis") || root.path("kpis").isNull) return
        val kpis = root.path("kpis")
        if (!kpis.isArray) {
            errors.add("$label: 'kpis' must be a list.")
            return
        }
        val seenIds = HashSet<String>()
        kpis.forEachIndexed { idx, k ->
            val id = k.path("id").asText("").trim()
            if (id.isEmpty()) {
                errors.add("$label: kpis[$idx] missing required 'id'.")
            } else if (!seenIds.add(id)) {
                errors.add("$label: duplicate KPI id '$id'.")
            }
            if (!hasNonBlankText(k, "expr") && !hasNonBlankText(k, "derived")) {
                errors.add("$label: kpis[$idx] ('$id') must define 'expr' or 'derived'.")
            }
            validateOptionalFormat(label, "kpis[$idx]", k, "format", errors)
        }
    }

    private fun validateFacets(label: String, root: JsonNode, errors: MutableList<String>) {
        if (!root.has("facets") || root.path("facets").isNull) return
        val facets = root.path("facets")
        if (!facets.isArray) {
            errors.add("$label: 'facets' must be a list.")
            return
        }
        facets.forEachIndexed { idx, f ->
            if (!hasNonBlankText(f, "field")) {
                errors.add("$label: facet entry missing 'field' (index $idx).")
            }
            val type = f.path("type").asText("terms").trim()
            if (f.hasNonNull("type") && type !in VALID_FACET_TYPES) {
                errors.add("$label: facet[$idx] invalid type '$type'. Expected one of: ${VALID_FACET_TYPES.joinToString(", ")}.")
            }
            if (f.hasNonNull("multi_select")) {
                val ms = f.path("multi_select").asText("").trim().uppercase()
                if (ms !in VALID_MULTI_SELECT) {
                    errors.add("$label: facet[$idx] invalid multi_select '$ms'. Expected OR or AND.")
                }
            }
            if (f.hasNonNull("sort_by")) {
                val sb = f.path("sort_by").asText("").trim()
                if (sb !in VALID_FACET_SORTS) {
                    errors.add("$label: facet[$idx] invalid sort_by '$sb'. Expected metric_desc or count_desc.")
                }
            }
            validateOptionalFormat(label, "facet[$idx]", f, "metric_format", errors)
            validateOptionalFormat(label, "facet[$idx]", f, "format", errors)
            if (type == "date_range" && f.hasNonNull("gap")) {
                val gap = f.path("gap").asText("").trim()
                if (!SOLR_DATE_GAP_RE.matches(gap)) {
                    errors.add("$label: facet[$idx] invalid date_range gap '$gap' (e.g. +1DAY, +1MONTH, +6MONTHS).")
                }
            }
        }
    }

    private fun validateCharts(label: String, root: JsonNode, errors: MutableList<String>) {
        if (!root.has("charts") || root.path("charts").isNull) return
        val charts = root.path("charts")
        if (!charts.isArray) {
            errors.add("$label: 'charts' must be a list.")
            return
        }
        val seenIds = HashSet<String>()
        charts.forEachIndexed { idx, ch ->
            val chType = ch.path("type").asText("bar").trim()
            if (ch.hasNonNull("type") && chType !in VALID_CHART_TYPES) {
                errors.add("$label: charts[$idx] invalid type '$chType'. Expected one of: ${VALID_CHART_TYPES.joinToString(", ")}.")
                return@forEachIndexed
            }
            if (chType == "newline") return@forEachIndexed

            val id = ch.path("id").asText("").trim()
            if (id.isEmpty()) {
                errors.add("$label: charts[$idx] missing required 'id'.")
            } else if (!seenIds.add(id)) {
                errors.add("$label: duplicate chart id '$id'.")
            }

            val facet = ch.path("facet")
            if (!facet.isObject || !hasNonBlankText(facet, "field")) {
                errors.add("$label: charts[$idx] ('$id') missing 'facet.field'.")
            } else {
                val fType = facet.path("type").asText("terms").trim()
                if (facet.hasNonNull("type") && fType !in VALID_CHART_FACET_TYPES) {
                    errors.add("$label: charts[$idx] ('$id') invalid facet.type '$fType'. Expected one of: ${VALID_CHART_FACET_TYPES.joinToString(", ")}.")
                }
                if (fType == "date_range" && facet.hasNonNull("gap")) {
                    val gap = facet.path("gap").asText("").trim()
                    if (!SOLR_DATE_GAP_RE.matches(gap)) {
                        errors.add("$label: charts[$idx] ('$id') invalid date_range gap '$gap'.")
                    }
                }
            }

            if (chType == "stacked_bar" || chType == "stacked_area") {
                if (!ch.path("stack_by").isObject || !hasNonBlankText(ch.path("stack_by"), "field")) {
                    errors.add("$label: charts[$idx] ('$id') of type '$chType' requires 'stack_by.field'.")
                }
            }

            validateMetricsArray(label, "charts[$idx]", ch.path("metrics"), allowYAxis = true, errors = errors)
        }
    }

    private fun validatePivots(label: String, root: JsonNode, errors: MutableList<String>) {
        if (!root.has("pivots") || root.path("pivots").isNull) return
        val pivots = root.path("pivots")
        if (!pivots.isArray) {
            errors.add("$label: 'pivots' must be a list.")
            return
        }
        val seenIds = HashSet<String>()
        pivots.forEachIndexed { idx, pv ->
            val id = pv.path("id").asText("").trim()
            if (id.isEmpty()) {
                errors.add("$label: pivots[$idx] missing required 'id'.")
            } else if (!seenIds.add(id)) {
                errors.add("$label: duplicate pivot id '$id'.")
            }
            if (!pv.path("rows").isObject || !hasNonBlankText(pv.path("rows"), "field")) {
                errors.add("$label: pivots[$idx] ('$id') missing 'rows.field'.")
            }
            if (!pv.path("cols").isObject || !hasNonBlankText(pv.path("cols"), "field")) {
                errors.add("$label: pivots[$idx] ('$id') missing 'cols.field'.")
            }
            validateMetricsArray(label, "pivots[$idx]", pv.path("metrics"), allowYAxis = false, errors = errors)
        }
    }

    private fun validateRecordsTable(
        label: String,
        root: JsonNode,
        errors: MutableList<String>,
        warnings: MutableList<String>
    ) {
        if (!root.has("records_table") || root.path("records_table").isNull) return
        val rt = root.path("records_table")
        if (!rt.isObject) {
            errors.add("$label: 'records_table' must be an object.")
            return
        }
        if (rt.hasNonNull("page_size")) {
            val ps = rt.path("page_size")
            if (!ps.isIntegralNumber || ps.asInt() <= 0) {
                errors.add("$label: records_table.page_size must be a positive integer.")
            }
        }
        if (rt.hasNonNull("default_sort")) {
            val sortField = rt.path("default_sort").asText("").trim().split(Regex("\\s+")).firstOrNull().orEmpty()
            if (sortField == "_text_" || sortField.startsWith("txt_")) {
                warnings.add("$label: records_table.default_sort references tokenized text field '$sortField', which Solr cannot sort on.")
            }
        }
        val cols = rt.path("columns")
        if (rt.has("columns") && !cols.isNull) {
            if (!cols.isArray || cols.isEmpty) {
                errors.add("$label: records_table.columns must be a non-empty list.")
            } else {
                cols.forEachIndexed { idx, col ->
                    if (!hasNonBlankText(col, "field")) {
                        errors.add("$label: records_table.columns[$idx] missing required 'field'.")
                    }
                    validateOptionalFormat(label, "records_table.columns[$idx]", col, "format", errors)
                }
            }
        }
    }

    private fun validateMetricsArray(
        label: String,
        owner: String,
        metricsNode: JsonNode,
        allowYAxis: Boolean,
        errors: MutableList<String>
    ) {
        if (metricsNode.isMissingNode || metricsNode.isNull) return
        if (!metricsNode.isArray || metricsNode.isEmpty) {
            errors.add("$label: $owner.metrics must be a non-empty list.")
            return
        }
        metricsNode.forEachIndexed { mIdx, m ->
            if (!hasNonBlankText(m, "id")) {
                errors.add("$label: $owner.metrics[$mIdx] missing required 'id'.")
            }
            if (!hasNonBlankText(m, "expr") && !hasNonBlankText(m, "derived")) {
                errors.add("$label: $owner.metrics[$mIdx] must define 'expr' or 'derived'.")
            }
            validateOptionalFormat(label, "$owner.metrics[$mIdx]", m, "format", errors)
            if (allowYAxis && m.hasNonNull("yAxisIndex")) {
                val yIdx = m.path("yAxisIndex")
                if (!yIdx.isIntegralNumber || yIdx.asInt() !in setOf(0, 1)) {
                    errors.add("$label: $owner.metrics[$mIdx] invalid yAxisIndex '${yIdx.asText()}' (expected 0 or 1).")
                }
            }
        }
    }

    private fun validateOptionalFormat(
        label: String,
        owner: String,
        node: JsonNode,
        key: String,
        errors: MutableList<String>
    ) {
        if (!node.hasNonNull(key)) return
        val fmt = node.path(key).asText("").trim()
        if (fmt !in VALID_FORMATS) {
            errors.add("$label: $owner invalid $key '$fmt'. Expected one of: ${VALID_FORMATS.joinToString(", ")}.")
        }
    }

    private fun hasNonBlankText(node: JsonNode, field: String): Boolean =
        node.hasNonNull(field) && node.path(field).asText("").isNotBlank()

    fun printStats(projectName: String, projectDir: Path, solr: SolrHttpClient) {
        println("== Project Stats: '$projectName' ==")
        println("   Path: $projectDir")
        val info = solr.getCoreInfo(projectName)
        if (info == null) {
            println("   Solr Core: NOT LOADED (run 'flow run $projectName' to create & ingest)")
        } else {
            println("   Solr Core:    ${info.name} (active dir: ${info.instanceDir.fileName})")
            println(String.format(Locale.US, "   Documents:    %,d (maxDoc: %,d, deleted: %,d)", info.numDocs, info.maxDoc, info.deletedDocs))
            println(String.format(Locale.US, "   Index Size:   %.1f MB (%.2f GB) across %d segment(s)", info.sizeInBytes / 1_048_576.0, info.sizeInBytes / 1_073_741_824.0, info.segmentCount))
        }
        val dashDir = projectDir.resolve("dashboards")
        if (Files.isDirectory(dashDir)) {
            val dashes = Files.list(dashDir).use { s ->
                s.filter { Files.isRegularFile(it) }.map { it.fileName.toString() }.sorted().toList()
            }
            println("   Dashboards:   ${if (dashes.isEmpty()) "(none)" else dashes.joinToString(", ")}")
        }
    }
}
