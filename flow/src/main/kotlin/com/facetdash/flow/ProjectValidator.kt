package com.facetdash.flow

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.dataformat.yaml.YAMLFactory
import com.networknt.schema.JsonSchema
import com.networknt.schema.JsonSchemaFactory
import com.networknt.schema.SpecVersion
import com.networknt.schema.ValidationMessage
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
    private val schemaFactory = JsonSchemaFactory.getInstance(SpecVersion.VersionFlag.V7)

    private val dashboardSchema: JsonSchema by lazy { loadSchema("/schemas/dashboard.schema.json") }
    private val flowSchema: JsonSchema by lazy { loadSchema("/schemas/flow.schema.json") }

    private val VALID_LANGUAGES = setOf("en", "nl")

    private fun loadSchema(resourcePath: String): JsonSchema {
        val stream = ProjectValidator::class.java.getResourceAsStream(resourcePath)
            ?: error("Missing bundled JSON schema resource: $resourcePath")
        return stream.use { schemaFactory.getSchema(it) }
    }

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
            val rawNode = yamlMapper.readTree(flowYaml.toFile())
            if (rawNode == null || !rawNode.isObject) {
                errors.add("$fileLabel: flow root must be a YAML object.")
                return 0
            }

            // 1. Structural validation via shared Draft-07 flow.schema.json
            val sourceKeysPresent = listOf("csv", "jsonl", "jdbc", "command").count { rawNode.hasNonNull(it) }
            if (sourceKeysPresent != 1) {
                errors.add("$fileLabel: must specify exactly one source block: 'csv:', 'jsonl:', 'jdbc:', or 'command:'.")
            }
            val schemaMessages = filterSchemaMessages(flowSchema.validate(rawNode), suppressRootOneOf = sourceKeysPresent != 1)
            for (msg in schemaMessages) {
                errors.add("$fileLabel: ${formatSchemaMessage(msg)}")
            }

            // 2. Semantic validation (requires typed FlowConfig + project filesystem context)
            // If Jackson binding fails because of a type mismatch already reported by JSON Schema, skip duplicate raw stack noise.
            val cfg = try {
                FlowConfigLoader.load(flowYaml)
            } catch (e: Exception) {
                if (schemaMessages.isEmpty() && sourceKeysPresent == 1) {
                    errors.add("Failed to parse flow/$fileLabel: ${e.message}")
                }
                return 0
            }
            val factName = FlowConfigLoader.effectiveFactName(flowYaml, cfg)
            if (cfg.mode.equals("replace_fact", ignoreCase = true) && factName == null) {
                errors.add("$fileLabel: 'mode: replace_fact' requires 'fact: <name>' (or a named fact file).")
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
                    val quote = csvCfg.quote.firstOrNull() ?: '"'
                    Files.newBufferedReader(firstCsv, Charset.forName(csvCfg.charset)).use { r ->
                        val it = CsvReader.builder()
                            .fieldSeparator(delim)
                            .quoteCharacter(quote)
                            .skipEmptyLines(csvCfg.skipEmptyLines)
                            .ofCsvRecord(r)
                            .iterator()
                        if (!it.hasNext()) {
                            errors.add("$fileLabel: CSV file is empty: $firstCsv")
                        } else {
                            val headerRec = it.next()
                            val headerIdx = HashMap<String, Int>()
                            for (i in 0 until headerRec.fieldCount) {
                                val raw = headerRec.getField(i)
                                val cleaned = if (i == 0 && raw.startsWith("\uFEFF")) raw.substring(1) else raw
                                val key = if (csvCfg.hasHeader) cleaned.trim() else i.toString()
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

            // Validate JDBC source semantic requirements (env interpolation & driver_jar path)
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

            // 1. Structural validation via shared Draft-07 dashboard.schema.json
            val schemaMessages = dashboardSchema.validate(node)
            for (msg in filterSchemaMessages(schemaMessages, suppressRootOneOf = false)) {
                errors.add("$label: ${formatSchemaMessage(msg)}")
            }

            // 2. Semantic checks that JSON Schema cannot express
            if (node.hasNonNull("language")) {
                val lang = node.path("language").asText().trim().lowercase()
                if (lang.isNotEmpty() && lang !in VALID_LANGUAGES) {
                    warnings.add("$label: language '$lang' is not in built-in UI locales ($VALID_LANGUAGES); UI will fall back to English.")
                }
            }

            checkDuplicateIds(label, node.path("kpis"), "KPI", errors)
            checkDuplicateIds(label, node.path("charts"), "chart", errors, skipType = "newline")
            checkDuplicateIds(label, node.path("pivots"), "pivot", errors)

            val rt = node.path("records_table")
            if (rt.isObject && rt.hasNonNull("default_sort")) {
                val sortField = rt.path("default_sort").asText("").trim().split(Regex("\\s+")).firstOrNull().orEmpty()
                if (sortField == "_text_" || sortField.startsWith("txt_")) {
                    warnings.add("$label: records_table.default_sort references tokenized text field '$sortField', which Solr cannot sort on.")
                }
            }
        } catch (e: Exception) {
            errors.add("$label: invalid syntax — ${e.message}")
        }
    }

    private fun checkDuplicateIds(
        label: String,
        arr: JsonNode,
        kind: String,
        errors: MutableList<String>,
        skipType: String? = null
    ) {
        if (!arr.isArray) return
        val seen = HashSet<String>()
        for (item in arr) {
            if (skipType != null && item.path("type").asText("") == skipType) continue
            val id = item.path("id").asText("").trim()
            if (id.isNotEmpty() && !seen.add(id)) {
                errors.add("$label: duplicate $kind id '$id'.")
            }
        }
    }

    private fun filterSchemaMessages(
        messages: Set<ValidationMessage>,
        suppressRootOneOf: Boolean
    ): List<ValidationMessage> {
        return messages
            .filterNot { m ->
                suppressRootOneOf && (m.instanceLocation.toString() == "$" && m.type == "oneOf")
            }
            .sortedWith(compareBy({ it.instanceLocation.toString() }, { it.message }))
    }

    private fun formatSchemaMessage(msg: ValidationMessage): String = msg.message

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
