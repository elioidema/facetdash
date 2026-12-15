package com.facetdash.flow

import com.facetdash.flow.demo.SyntheticDataGenerator
import com.facetdash.flow.demo.SyntheticIndustry
import com.facetdash.flow.demo.SyntheticLanguage
import de.siegmar.fastcsv.reader.CsvReader
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class SyntheticDataGeneratorTest {

    @Test
    fun `parses supported industries and languages and rejects unknown values`() {
        assertEquals(SyntheticIndustry.RETAIL, SyntheticIndustry.parse("retail"))
        assertEquals(SyntheticIndustry.HELPDESK, SyntheticIndustry.parse("HELPDESK"))
        assertEquals(SyntheticIndustry.WEBSITE, SyntheticIndustry.parse("Website"))
        assertEquals(SyntheticIndustry.JDBC, SyntheticIndustry.parse("jdbc"))
        assertEquals(SyntheticIndustry.WIKIMEDIA, SyntheticIndustry.parse("wikimedia"))
        assertEquals(SyntheticIndustry.JDBC, SyntheticIndustry.inferFromProjectName("demo_jdbc_store"))
        assertEquals(SyntheticIndustry.WIKIMEDIA, SyntheticIndustry.inferFromProjectName("demo_wikimedia_live"))
        assertEquals(SyntheticIndustry.FINANCE, SyntheticIndustry.inferFromProjectName("demo_finance"))
        assertEquals(SyntheticIndustry.RETAIL, SyntheticIndustry.inferFromProjectName("my_custom_shop"))
        assertEquals(SyntheticLanguage.EN, SyntheticLanguage.parse("en"))
        assertEquals(SyntheticLanguage.NL, SyntheticLanguage.parse("NL"))

        assertFailsWith<IllegalArgumentException> { SyntheticIndustry.parse("aviation") }
        assertFailsWith<IllegalArgumentException> { SyntheticLanguage.parse("de") }
    }

    @Test
    fun `generates valid, deterministic CSVs and self-validating projects for all industries and languages`(@TempDir tmp: Path) {
        for (industry in SyntheticIndustry.entries.filter { it.generatesCsv }) {
            for (lang in SyntheticLanguage.entries) {
                val name = "${industry.cliName}_${lang.cliName}"
                val projDir = tmp.resolve(name)
                val csvPath = projDir.resolve("flow/sources/${industry.defaultCsvName}")

                SyntheticDataGenerator.scaffoldProjectIfMissing(projDir, name, industry, lang)
                SyntheticDataGenerator.generate(csvPath, 40L, industry, lang)

                // 1. Validate project structure, flow.yaml mapping against CSV headers, and dashboard YAML
                val report = ProjectValidator.validate(name, projDir)
                assertTrue(report.isValid, "Generated project '$name' failed validation: ${report.errors}")
                assertEquals(1, report.dashboardsChecked)

                // 2. Verify FastCSV parses all 40 data rows cleanly with uniform column counts
                Files.newBufferedReader(csvPath, StandardCharsets.UTF_8).use { r ->
                    val recs = CsvReader.builder().ofCsvRecord(r).toList()
                    assertEquals(41, recs.size, "Expected header + 40 rows for $name")
                    val colCount = recs.first().fieldCount
                    assertTrue(recs.drop(1).all { it.fieldCount == colCount }, "Inconsistent column count in $name")
                }

                // 3. Verify determinism against a second generation with the same seed
                val csvCopy = tmp.resolve("${name}_copy.csv")
                SyntheticDataGenerator.generate(csvCopy, 40L, industry, lang)
                assertEquals(Files.readString(csvPath), Files.readString(csvCopy), "Output must be deterministic for $name")

                // 4. Verify localization and clean UTF-8 (no mojibake) in CSV & dashboard YAML
                val csvText = Files.readString(csvPath, StandardCharsets.UTF_8)
                assertTrue(!csvText.contains("Ãƒ") && !csvText.contains("Ã¢â‚¬") && !csvText.contains("\uFFFD"), "Mojibake detected in CSV for $name")

                val dashFiles = Files.list(projDir.resolve("dashboards")).use { it.toList() }
                val dashText = Files.readString(dashFiles.first(), StandardCharsets.UTF_8)
                assertTrue(!dashText.contains("Ãƒ") && !dashText.contains("Ã¢â‚¬") && !dashText.contains("\uFFFD"), "Mojibake detected in dashboard YAML for $name")
                assertTrue(dashText.contains("language: ${lang.cliName}"), "Dashboard should declare language: ${lang.cliName}")
                if (lang == SyntheticLanguage.NL) {
                    assertTrue(dashText.contains("currency: EUR"), "Dutch dashboard should default to currency: EUR")
                }
            }
        }
    }

    @Test
    fun `scaffoldProjectIfMissing preserves existing flow yaml and dashboards`(@TempDir tmp: Path) {
        val projDir = tmp.resolve("existing")
        Files.createDirectories(projDir.resolve("flow"))
        Files.createDirectories(projDir.resolve("dashboards"))
        val customFlow = "mode: upsert\ncsv:\n  file: \"sources/custom.csv\"\nmapping:\n  id: \"\${id}\"\n"
        val customDash = "id: custom\ntitle: My Custom Dashboard\n"
        Files.writeString(projDir.resolve("flow/flow.yaml"), customFlow)
        Files.writeString(projDir.resolve("dashboards/custom.yaml"), customDash)

        SyntheticDataGenerator.scaffoldProjectIfMissing(projDir, "existing", SyntheticIndustry.HELPDESK, SyntheticLanguage.NL)

        assertEquals(customFlow, Files.readString(projDir.resolve("flow/flow.yaml")))
        assertEquals(customDash, Files.readString(projDir.resolve("dashboards/custom.yaml")))
        assertEquals(1, Files.list(projDir.resolve("dashboards")).use { it.count() })
    }

    @Test
    fun `flow generate scaffolds runnable jdbc and wikimedia sample projects on demand`(@TempDir tmp: Path) {
        assertEquals(0, runCli(arrayOf("generate", "demo_jdbc_store", "--projects-dir", tmp.toString())))
        val jdbcDir = tmp.resolve("demo_jdbc_store")
        assertTrue(Files.isRegularFile(jdbcDir.resolve("flow/flow.yaml")))
        assertTrue(Files.isRegularFile(jdbcDir.resolve("flow/sources/StoreDb.java")))
        assertTrue(Files.isRegularFile(jdbcDir.resolve("dashboards/music_store.yaml")))
        val jdbcReport = ProjectValidator.validate("demo_jdbc_store", jdbcDir)
        assertTrue(jdbcReport.isValid, "Scaffolded jdbc project failed validation: ${jdbcReport.errors}")

        assertEquals(0, runCli(arrayOf("generate", "demo_wikimedia_live", "--projects-dir", tmp.toString())))
        val wikiDir = tmp.resolve("demo_wikimedia_live")
        assertTrue(Files.isRegularFile(wikiDir.resolve("flow/flow.yaml")))
        assertTrue(Files.isRegularFile(wikiDir.resolve("flow/sources/StreamWikimedia.java")))
        assertTrue(Files.isRegularFile(wikiDir.resolve("flow/sources/fetch_stream.sh")))
        assertTrue(Files.isRegularFile(wikiDir.resolve("dashboards/live_edits.yaml")))
        val wikiReport = ProjectValidator.validate("demo_wikimedia_live", wikiDir)
        assertTrue(wikiReport.isValid, "Scaffolded wikimedia project failed validation: ${wikiReport.errors}")
    }

    @Test
    fun `ingests generated Dutch helpdesk and English website datasets into live Solr with search and facets`() {
        val solrUrl = System.getenv("FACETDASH_SOLR_URL") ?: "http://localhost:8080/solr"
        val solr = SolrHttpClient(solrUrl)
        assumeTrue(solr.isAlive(), "Skipping live synthetic industry test: Solr not reachable")

        val projectsRoot = Paths.get("../build/dist/facetdash/projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(projectsRoot))

        val helpdeskCore = "_test_synth_helpdesk_nl"
        val websiteCore = "_test_synth_website_en"
        val helpdeskDir = projectsRoot.resolve(helpdeskCore)
        val websiteDir = projectsRoot.resolve(websiteCore)

        try {
            // 1. Dutch Helpdesk: searchable subjects/descriptions + resolution time analytics
            if (solr.coreExists(helpdeskCore)) solr.unloadCore(helpdeskCore, deleteData = true)
            if (Files.exists(helpdeskDir)) helpdeskDir.toFile().deleteRecursively()

            SyntheticDataGenerator.scaffoldProjectIfMissing(helpdeskDir, helpdeskCore, SyntheticIndustry.HELPDESK, SyntheticLanguage.NL)
            SyntheticDataGenerator.generate(helpdeskDir.resolve("flow/sources/tickets.csv"), 200L, SyntheticIndustry.HELPDESK, SyntheticLanguage.NL)
            val hdRes = FlowRunner(solr).run(helpdeskCore, helpdeskDir)
            assertEquals(200L, hdRes.totalRows)

            val (hdQuery, _) = solr.query(
                helpdeskCore,
                """
                {
                  "query": "SSO OR factuur OR VPN",
                  "limit": 5,
                  "params": { "defType": "edismax", "qf": "txt_subject^3 txt_description" },
                  "facet": {
                    "avg_res": "avg(num_resolution_hours)",
                    "p95_res": "percentile(num_resolution_hours, 95)",
                    "teams": { "type": "terms", "field": "dim_team" }
                  }
                }
                """.trimIndent()
            )
            assertTrue(hdQuery.path("response").path("numFound").asLong() > 0, "Expected full-text search hits on Dutch helpdesk tickets")
            assertTrue(hdQuery.path("facets").path("avg_res").asDouble() > 0.0)
            assertTrue(hdQuery.path("facets").path("teams").path("buckets").size() > 0)

            // 2. English Website Traffic: source hierarchy + pageviews + unique visitors
            if (solr.coreExists(websiteCore)) solr.unloadCore(websiteCore, deleteData = true)
            if (Files.exists(websiteDir)) websiteDir.toFile().deleteRecursively()

            SyntheticDataGenerator.scaffoldProjectIfMissing(websiteDir, websiteCore, SyntheticIndustry.WEBSITE, SyntheticLanguage.EN)
            SyntheticDataGenerator.generate(websiteDir.resolve("flow/sources/traffic.csv"), 200L, SyntheticIndustry.WEBSITE, SyntheticLanguage.EN)
            val webRes = FlowRunner(solr).run(websiteCore, websiteDir)
            assertEquals(200L, webRes.totalRows)

            val (webQuery, _) = solr.query(
                websiteCore,
                """
                {
                  "query": "*:*",
                  "limit": 0,
                  "facet": {
                    "pageviews": "sum(int_pageviews)",
                    "visitors": "hll(rollup_id)",
                    "source_groups": { "type": "terms", "field": "hier_source", "prefix": "0/" }
                  }
                }
                """.trimIndent()
            )
            assertEquals(200L, webQuery.path("response").path("numFound").asLong())
            assertTrue(webQuery.path("facets").path("pageviews").asLong() >= 200L)
            assertTrue(webQuery.path("facets").path("visitors").asLong() > 0L)
            assertTrue(webQuery.path("facets").path("source_groups").path("buckets").size() >= 4)
        } finally {
            runCatching { if (solr.coreExists(helpdeskCore)) solr.unloadCore(helpdeskCore, deleteData = true) }
            runCatching { if (solr.coreExists(websiteCore)) solr.unloadCore(websiteCore, deleteData = true) }
            runCatching { helpdeskDir.toFile().deleteRecursively() }
            runCatching { websiteDir.toFile().deleteRecursively() }
        }
    }
}
