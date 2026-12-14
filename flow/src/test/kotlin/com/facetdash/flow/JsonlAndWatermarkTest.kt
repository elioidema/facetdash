package com.facetdash.flow

import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import java.nio.file.Files
import java.nio.file.Paths
import java.sql.DriverManager
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class JsonlAndWatermarkTest {

    @Test
    fun `streams nested JSONL files into live Solr core with exact analytics`() {
        val solrUrl = System.getenv("FACETDASH_SOLR_URL") ?: "http://localhost:8080/solr"
        val solr = SolrHttpClient(solrUrl)
        assumeTrue(solr.isAlive(), "Skipping live JSONL test: Solr not reachable")

        val projectsRoot = Paths.get("../build/dist/facetdash/projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(projectsRoot))

        val coreName = "_test_jsonl_stream"
        val projectDir = projectsRoot.resolve(coreName)

        try {
            if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true)
            if (Files.exists(projectDir)) projectDir.toFile().deleteRecursively()

            val sourcesDir = projectDir.resolve("flow/sources")
            Files.createDirectories(sourcesDir)
            Files.createDirectories(projectDir.resolve("dashboards"))

            Files.writeString(
                sourcesDir.resolve("events_01.jsonl"),
                """
                {"id":"E-1","item":{"brand":"Sony","cat":"Electronics","sub":"Audio","title":"Sony XM5"},"price":350.0,"qty":2,"date":"2026-05-01"}
                {"id":"E-2","item":{"brand":"Bose","cat":"Electronics","sub":"Audio","title":"Bose QC"},"price":300.0,"qty":1,"date":"2026-05-02"}
                NOT_VALID_JSON_LINE
                {"id":"E-3","item":{"brand":"Dyson","cat":"Home","sub":"Cleaning","title":"Dyson V15"},"price":700.0,"qty":0,"date":"2026-05-03"}
                """.trimIndent() + "\n"
            )

            Files.writeString(
                projectDir.resolve("flow/flow.yaml"),
                """
                mode: swap
                skip_bad_rows: true
                filter: "long(qty) > 0"
                jsonl:
                  file: "sources/*.jsonl"
                mapping:
                  id: "${'$'}{id}"
                  dim_brand: "${'$'}{item.brand}"
                  hier_category: "hierarchy(item.cat, item.sub)"
                  txt_title: "${'$'}{item.title}"
                  num_revenue: "double(price) * long(qty)"
                  dt_event_date: "isoDate(date, 'yyyy-MM-dd')"
                """.trimIndent() + "\n"
            )

            val res = FlowRunner(solr).run(coreName, projectDir)
            assertEquals(2L, res.totalRows)
            assertEquals(1L, res.filteredRows)
            assertEquals(1L, res.badRows)

            val (q, _) = solr.query(coreName, """{"query":"*:*","limit":0,"facet":{"rev":"sum(num_revenue)"}}""")
            assertEquals(2L, q.path("response").path("numFound").asLong())
            assertTrue(abs(1000.0 - q.path("facets").path("rev").asDouble()) < 0.001)
        } finally {
            runCatching { if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true) }
            runCatching { projectDir.toFile().deleteRecursively() }
        }
    }

    @Test
    fun `performs incremental JDBC watermark sync across two runs`() {
        val solrUrl = System.getenv("FACETDASH_SOLR_URL") ?: "http://localhost:8080/solr"
        val solr = SolrHttpClient(solrUrl)
        assumeTrue(solr.isAlive(), "Skipping live watermark test: Solr not reachable")

        val projectsRoot = Paths.get("../build/dist/facetdash/projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(projectsRoot))

        val coreName = "_test_jdbc_watermark"
        val projectDir = projectsRoot.resolve(coreName)
        val dbUrl = "jdbc:h2:mem:facetdash_wm_test;DB_CLOSE_DELAY=-1"

        try {
            DriverManager.getConnection(dbUrl, "sa", "").use { conn ->
                conn.createStatement().use { st ->
                    st.execute("DROP TABLE IF EXISTS txns")
                    st.execute("CREATE TABLE txns (seq_id BIGINT PRIMARY KEY, brand VARCHAR(50), amount DOUBLE)")
                    st.execute("INSERT INTO txns VALUES (10, 'Sony', 100.0)")
                    st.execute("INSERT INTO txns VALUES (20, 'Bose', 200.0)")
                }
            }

            if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true)
            if (Files.exists(projectDir)) projectDir.toFile().deleteRecursively()
            Files.createDirectories(projectDir.resolve("flow"))
            Files.createDirectories(projectDir.resolve("dashboards"))

            Files.writeString(
                projectDir.resolve("flow/flow.yaml"),
                """
                mode: upsert
                jdbc:
                  url: "$dbUrl"
                  user: "sa"
                  password: ""
                  watermark_column: "seq_id"
                  watermark_initial: "0"
                  query: "SELECT seq_id, brand, amount FROM txns WHERE seq_id > :watermark ORDER BY seq_id"
                mapping:
                  id: "${'$'}{seq_id}"
                  dim_brand: "${'$'}{brand}"
                  num_revenue: "double(amount)"
                """.trimIndent() + "\n"
            )

            // Run 1: loads seq_id 10 & 20 -> saves watermark = 20
            val run1 = FlowRunner(solr).run(coreName, projectDir)
            assertEquals(2L, run1.totalRows)
            assertEquals("20", run1.newWatermark)
            assertEquals("20", Files.readString(projectDir.resolve("data/.watermark")).trim())

            // Insert 2 new rows into SQL DB
            DriverManager.getConnection(dbUrl, "sa", "").use { conn ->
                conn.createStatement().use { st ->
                    st.execute("INSERT INTO txns VALUES (30, 'Dyson', 500.0)")
                    st.execute("INSERT INTO txns VALUES (40, 'Apple', 400.0)")
                }
            }

            // Run 2: incremental upsert MUST read ONLY the 2 new rows (seq_id > 20) and advance watermark to 40
            val run2 = FlowRunner(solr).run(coreName, projectDir)
            assertEquals(2L, run2.totalRows)
            assertEquals("40", run2.newWatermark)

            // Verify Solr holds all 4 rows with total revenue 100 + 200 + 500 + 400 = 1200
            val (q, _) = solr.query(coreName, """{"query":"*:*","limit":0,"facet":{"rev":"sum(num_revenue)"}}""")
            assertEquals(4L, q.path("response").path("numFound").asLong())
            assertTrue(abs(1200.0 - q.path("facets").path("rev").asDouble()) < 0.001)
        } finally {
            runCatching { if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true) }
            runCatching { projectDir.toFile().deleteRecursively() }
        }
    }
}
