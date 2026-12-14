package com.facetdash.flow

import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import java.io.ByteArrayInputStream
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Paths
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Live Solr integration test verifying full-text search behavior against managed-schema.xml:
 *   - Matches across all txt_* fields (subject + description) and dim_* via _text_
 *   - Partial-word prefix queries (e.g. postgr -> PostgreSQL, tijdzone -> tijdzoneverschil) match & highlight
 *   - Numeric (num_*, int_*) and date (dt_*) fields are NOT indexed into _text_ and do not match text search
 */
class SearchBehaviorIntegrationTest {

    @Test
    fun `matches partial words across all text fields while excluding numbers and dates`() {
        val solrUrl = System.getenv("FACETDASH_SOLR_URL") ?: "http://localhost:8080/solr"
        val solr = SolrHttpClient(solrUrl)
        assumeTrue(solr.isAlive(), "Skipping live search behavior test: Solr not reachable")

        val projectsRoot = Paths.get("../build/dist/facetdash/projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(projectsRoot))

        val coreName = "_test_search_behavior"
        val projectDir = projectsRoot.resolve(coreName)

        try {
            if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true)
            if (Files.exists(projectDir)) projectDir.toFile().deleteRecursively()
            Files.createDirectories(projectDir.resolve("flow"))
            Files.createDirectories(projectDir.resolve("dashboards"))

            Files.writeString(
                projectDir.resolve("flow/flow.yaml"),
                """
                mode: swap
                jsonl:
                  file: "-"
                mapping:
                  id: "${'$'}{id}"
                  dim_brand: "${'$'}{brand}"
                  txt_subject: "${'$'}{subject}"
                  txt_description: "${'$'}{description}"
                  num_price: "double(price)"
                  int_qty: "long(qty)"
                  dt_created_date: "isoDate(created, 'yyyy-MM-dd')"
                """.trimIndent() + "\n"
            )

            val docs = """
                {"id":"1","brand":"Sennheiser","subject":"PostgreSQL watermark sync","description":"Missed rows due to tijdzoneverschil in batch job","price":98765.43,"qty":77441,"created":"2025-07-19"}
                {"id":"2","brand":"Bose","subject":"Invoice PDF encoding","description":"Accented characters in monthly export","price":12345.67,"qty":88552,"created":"2026-08-22"}
            """.trimIndent() + "\n"

            val res = FlowRunner(solr).run(
                coreName,
                projectDir,
                FlowRunner.RunOptions(
                    useStdin = true,
                    stdinStream = ByteArrayInputStream(docs.toByteArray(StandardCharsets.UTF_8))
                )
            )
            assertEquals(2L, res.totalRows)

            val qf = "txt_subject^3 txt_description _text_"

            // 1. Partial word "postgr" matches "PostgreSQL" in txt_subject with highlighting
            val (rPostgr, _) = solr.query(
                coreName,
                """
                {
                  "query": "(postgr^2 OR postgr*)",
                  "limit": 5,
                  "params": {
                    "defType": "edismax",
                    "qf": "$qf",
                    "hl": true,
                    "hl.fl": "txt_subject,txt_description",
                    "hl.simple.pre": "[[HL]]",
                    "hl.simple.post": "[[/HL]]",
                    "hl.fragsize": 0
                  }
                }
                """.trimIndent()
            )
            assertEquals(1L, rPostgr.path("response").path("numFound").asLong())
            val hlSubj = rPostgr.path("highlighting").path("1").path("txt_subject").first().asText()
            assertTrue(hlSubj.contains("[[HL]]PostgreSQL[[/HL]]"), "Expected highlighted PostgreSQL, got: $hlSubj")

            // 2. Partial word "tijdzone" matches "tijdzoneverschil" in txt_description
            val (rDesc, _) = solr.query(
                coreName,
                """{"query":"(tijdzone^2 OR tijdzone*)","limit":5,"params":{"defType":"edismax","qf":"$qf"}}"""
            )
            assertEquals(1L, rDesc.path("response").path("numFound").asLong())

            // 3. Partial word "sennheis" matches dim_brand via _text_
            val (rBrand, _) = solr.query(
                coreName,
                """{"query":"(sennheis^2 OR sennheis*)","limit":5,"params":{"defType":"edismax","qf":"$qf"}}"""
            )
            assertEquals(1L, rBrand.path("response").path("numFound").asLong())

            // 4. Numbers (num_price, int_qty) and dates (dt_created_date) MUST NOT match text search
            for (nonTextQuery in listOf("98765.43", "77441", "2025-07-19", "88552")) {
                val (rNum, _) = solr.query(
                    coreName,
                    """{"query":"$nonTextQuery","limit":5,"params":{"defType":"edismax","qf":"$qf"}}"""
                )
                assertEquals(
                    0L,
                    rNum.path("response").path("numFound").asLong(),
                    "Non-text query '$nonTextQuery' should not match num_*, int_*, or dt_* fields"
                )
            }
        } finally {
            runCatching { if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true) }
            runCatching { projectDir.toFile().deleteRecursively() }
        }
    }
}
