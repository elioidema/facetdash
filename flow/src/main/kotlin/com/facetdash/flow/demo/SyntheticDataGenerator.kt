package com.facetdash.flow.demo

import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale

enum class SyntheticIndustry(
    val cliName: String,
    val defaultCsvName: String,
    val generatesCsv: Boolean = true
) {
    RETAIL("retail", "sales.csv"),
    HELPDESK("helpdesk", "tickets.csv"),
    WEBSITE("website", "traffic.csv"),
    FINANCE("finance", "actuals.csv"),
    JDBC("jdbc", "", generatesCsv = false),
    WIKIMEDIA("wikimedia", "", generatesCsv = false);

    companion object {
        fun parse(raw: String): SyntheticIndustry =
            entries.firstOrNull { it.cliName.equals(raw.trim(), ignoreCase = true) }
                ?: throw IllegalArgumentException(
                    "Invalid --industry '$raw'. Supported values: ${entries.joinToString(", ") { it.cliName }}"
                )

        fun inferFromProjectName(projectName: String): SyntheticIndustry = when (projectName.trim().lowercase()) {
            "demo_helpdesk" -> HELPDESK
            "demo_website" -> WEBSITE
            "demo_finance" -> FINANCE
            "demo_jdbc_store" -> JDBC
            "demo_wikimedia_live" -> WIKIMEDIA
            else -> RETAIL
        }
    }
}

enum class SyntheticLanguage(val cliName: String) {
    EN("en"),
    NL("nl");

    companion object {
        fun parse(raw: String): SyntheticLanguage =
            entries.firstOrNull { it.cliName.equals(raw.trim(), ignoreCase = true) }
                ?: throw IllegalArgumentException(
                    "Invalid --language '$raw'. Supported values: ${entries.joinToString(", ") { it.cliName }}"
                )
    }
}

/**
 * Generates deterministic synthetic datasets and scaffolds ready-to-explore projects using
 * classpath YAML templates sourced directly from `sample-projects/` (single source of truth).
 */
object SyntheticDataGenerator {

    fun generate(
        outputCsv: Path,
        rows: Long,
        industry: SyntheticIndustry = SyntheticIndustry.RETAIL,
        language: SyntheticLanguage = SyntheticLanguage.EN,
        seed: Long = 42L
    ) {
        require(rows > 0) { "--rows must be a positive integer (got $rows)" }
        Files.createDirectories(outputCsv.parent)
        val startNs = System.nanoTime()
        println(
            String.format(
                Locale.US,
                "== Generating %,d synthetic %s rows (lang=%s) -> %s ==",
                rows, industry.cliName, language.cliName, outputCsv
            )
        )

        when (industry) {
            SyntheticIndustry.RETAIL -> RetailGenerator.generate(outputCsv, rows, language, seed, startNs)
            SyntheticIndustry.HELPDESK -> HelpdeskGenerator.generate(outputCsv, rows, language, seed, startNs)
            SyntheticIndustry.WEBSITE -> WebsiteGenerator.generate(outputCsv, rows, language, seed, startNs)
            SyntheticIndustry.FINANCE -> FinanceGenerator.generate(outputCsv, rows, language, seed, startNs)
            SyntheticIndustry.JDBC, SyntheticIndustry.WIKIMEDIA ->
                throw IllegalArgumentException("Industry '${industry.cliName}' scaffolds runnable source scripts instead of a static CSV.")
        }

        val elapsed = (System.nanoTime() - startNs) / 1_000_000_000.0
        val sizeMb = Files.size(outputCsv) / (1024.0 * 1024.0)
        println(String.format(Locale.US, "== Done: %,d rows (%.1f MB) in %.2fs ==", rows, sizeMb, elapsed))
    }

    /**
     * Scaffolds project folders, flow YAML config(s), and a ready-to-explore localized dashboard
     * if they do not already exist in [projectDir]. Existing user configs are preserved.
     */
    fun scaffoldProjectIfMissing(
        projectDir: Path,
        projectName: String,
        industry: SyntheticIndustry,
        language: SyntheticLanguage,
        csvFileName: String = industry.defaultCsvName
    ) {
        val slotADir = projectDir.resolve("data/slot_a")
        val flowDir = projectDir.resolve("flow")
        val dashDir = projectDir.resolve("dashboards")
        Files.createDirectories(slotADir)
        Files.createDirectories(flowDir.resolve("sources"))
        Files.createDirectories(dashDir)

        val coreProps = slotADir.resolve("core.properties")
        if (!Files.exists(coreProps)) {
            Files.writeString(coreProps, "name=$projectName\nconfigSet=facetdash_default\ndataDir=index\n", StandardCharsets.UTF_8)
        }

        val gitIgnore = projectDir.resolve(".gitignore")
        if (!Files.exists(gitIgnore)) {
            Files.writeString(
                gitIgnore,
                "# Keep dashboards/ and flow/ in Git; exclude transient locks, logs, and local binary indexes\n**/write.lock\n**/tlog/\ndata/\n",
                StandardCharsets.UTF_8
            )
        }

        if (industry == SyntheticIndustry.FINANCE) {
            val hierYaml = flowDir.resolve("hierarchies.yaml")
            if (!Files.exists(hierYaml)) {
                Files.writeString(hierYaml, buildFinanceHierarchiesYaml(), StandardCharsets.UTF_8)
                println("   Created hierarchies: $hierYaml")
            }
            val actualsYaml = flowDir.resolve("actuals.yaml")
            if (!Files.exists(actualsYaml)) {
                Files.writeString(actualsYaml, buildFinanceActualsFlowYaml(csvFileName), StandardCharsets.UTF_8)
                println("   Created flow config: $actualsYaml")
            }
            val budgetYaml = flowDir.resolve("budget.yaml")
            if (!Files.exists(budgetYaml)) {
                Files.writeString(budgetYaml, buildFinanceBudgetFlowYaml(), StandardCharsets.UTF_8)
                println("   Created flow config: $budgetYaml")
            }
        } else if (industry == SyntheticIndustry.JDBC) {
            val flowYaml = flowDir.resolve("flow.yaml")
            if (!Files.exists(flowYaml)) {
                Files.writeString(flowYaml, loadResource("templates/jdbc/flow/flow.yaml"), StandardCharsets.UTF_8)
                println("   Created flow config: $flowYaml")
            }
            val storeDb = flowDir.resolve("sources/StoreDb.java")
            if (!Files.exists(storeDb)) {
                Files.writeString(storeDb, loadResource("templates/jdbc/flow/sources/StoreDb.java"), StandardCharsets.UTF_8)
                println("   Created JDBC seeder: $storeDb")
            }
        } else if (industry == SyntheticIndustry.WIKIMEDIA) {
            val flowYaml = flowDir.resolve("flow.yaml")
            if (!Files.exists(flowYaml)) {
                Files.writeString(flowYaml, loadResource("templates/wikimedia/flow/flow.yaml"), StandardCharsets.UTF_8)
                println("   Created flow config: $flowYaml")
            }
            val streamJava = flowDir.resolve("sources/StreamWikimedia.java")
            if (!Files.exists(streamJava)) {
                Files.writeString(streamJava, loadResource("templates/wikimedia/flow/sources/StreamWikimedia.java"), StandardCharsets.UTF_8)
                println("   Created SSE streamer: $streamJava")
            }
            val fetchSh = flowDir.resolve("sources/fetch_stream.sh")
            if (!Files.exists(fetchSh)) {
                Files.writeString(fetchSh, loadResource("templates/wikimedia/flow/sources/fetch_stream.sh"), StandardCharsets.UTF_8)
                fetchSh.toFile().setExecutable(true)
                println("   Created stream script: $fetchSh")
            }
        } else {
            val flowYaml = flowDir.resolve("flow.yaml")
            if (!Files.exists(flowYaml)) {
                Files.writeString(flowYaml, loadFlowTemplate(industry, csvFileName), StandardCharsets.UTF_8)
                println("   Created flow config: $flowYaml")
            }
        }

        val existingDashboards = Files.list(dashDir).use { s ->
            s.anyMatch { Files.isRegularFile(it) && it.fileName.toString().matches(Regex(".*\\.(ya?ml|json)$", RegexOption.IGNORE_CASE)) }
        }
        if (!existingDashboards) {
            val dashFileName = dashboardFileName(industry)
            val dashFile = dashDir.resolve(dashFileName)
            Files.writeString(dashFile, loadDashboardTemplate(industry, language), StandardCharsets.UTF_8)
            println("   Created dashboard:   $dashFile")
        }
    }

    internal fun buildFinanceHierarchiesYaml(): String = loadResource("templates/finance/flow/hierarchies.yaml")

    internal fun buildFinanceActualsFlowYaml(csvFileName: String = "actuals.csv"): String =
        replaceCsvSource(loadResource("templates/finance/flow/actuals.yaml"), csvFileName)

    internal fun buildFinanceBudgetFlowYaml(): String = loadResource("templates/finance/flow/budget.yaml")

    private fun dashboardFileName(industry: SyntheticIndustry): String = when (industry) {
        SyntheticIndustry.RETAIL -> "sales_explorer.yaml"
        SyntheticIndustry.HELPDESK -> "helpdesk_explorer.yaml"
        SyntheticIndustry.WEBSITE -> "website_traffic.yaml"
        SyntheticIndustry.FINANCE -> "actuals_vs_budget.yaml"
        SyntheticIndustry.JDBC -> "music_store.yaml"
        SyntheticIndustry.WIKIMEDIA -> "live_edits.yaml"
    }

    private fun loadFlowTemplate(industry: SyntheticIndustry, csvFileName: String): String {
        val raw = loadResource("templates/${industry.cliName}/flow/flow.yaml")
        // Newly scaffolded projects use swap-ready data/slot_a layout
        val swapReady = raw.replace(Regex("^mode:\\s*replace\\b", RegexOption.MULTILINE), "mode: swap")
        return replaceCsvSource(swapReady, csvFileName)
    }

    private fun loadDashboardTemplate(industry: SyntheticIndustry, language: SyntheticLanguage): String {
        val effectiveLang = if (industry.generatesCsv) language.cliName else "en"
        return loadResource("templates/${industry.cliName}/dashboards/$effectiveLang/${dashboardFileName(industry)}")
    }

    private fun replaceCsvSource(yaml: String, csvFileName: String): String =
        yaml.replace(Regex("""(file:\s*["']?)sources/[^"'\r\n]+(["']?)"""), "$1sources/$csvFileName$2")

    private fun loadResource(resourcePath: String): String {
        val stream = SyntheticDataGenerator::class.java.classLoader.getResourceAsStream(resourcePath)
            ?: error("Missing classpath template resource: $resourcePath")
        return stream.use { it.readBytes().toString(StandardCharsets.UTF_8) }
    }

    internal fun appendCsv(sb: StringBuilder, value: String): StringBuilder {
        if (value.indexOf(',') >= 0 || value.indexOf('"') >= 0 || value.indexOf('\n') >= 0) {
            sb.append('"')
            for (ch in value) {
                if (ch == '"') sb.append("\"\"") else sb.append(ch)
            }
            sb.append('"')
        } else {
            sb.append(value)
        }
        return sb
    }

    internal fun logProgress(i: Long, startNs: Long) {
        if (i % 1_000_000L == 0L) {
            val elapsed = (System.nanoTime() - startNs) / 1_000_000_000.0
            println(String.format(Locale.US, "   Generated %,d rows (%.1fs)", i, elapsed))
        }
    }
}
