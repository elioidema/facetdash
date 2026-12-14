package com.facetdash.flow

import com.fasterxml.jackson.databind.ObjectMapper
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.sql.DriverManager
import java.sql.Timestamp
import java.time.LocalDateTime
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class StreamingAndJdbcSamplesTest {

    @Test
    fun `resolves portable flow_dir placeholder in JDBC URLs`(@TempDir tmp: Path) {
        val flowDir = tmp.resolve("demo_jdbc_store/flow")
        Files.createDirectories(flowDir)
        val resolved = JdbcDriverLoader.resolveJdbcUrl(
            flowDir,
            "jdbc:h2:file:\${flow_dir}/sources/music_store;MODE=PostgreSQL"
        )
        val expectedDir = flowDir.toAbsolutePath().normalize().toString().replace('\\', '/')
        assertEquals("jdbc:h2:file:$expectedDir/sources/music_store;MODE=PostgreSQL", resolved)

        val untouched = JdbcDriverLoader.resolveJdbcUrl(flowDir, "jdbc:postgresql://localhost:5432/store")
        assertEquals("jdbc:postgresql://localhost:5432/store", untouched)
    }

    @Test
    fun `validates demo_wikimedia_live and demo_jdbc_store sample projects`() {
        val sampleRoot = Paths.get("../sample-projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(sampleRoot), "sample-projects folder not found at $sampleRoot")

        for (proj in listOf("demo_wikimedia_live", "demo_jdbc_store")) {
            val report = ProjectValidator.validate(proj, sampleRoot.resolve(proj))
            assertTrue(report.isValid, "Expected $proj to validate cleanly, errors: ${report.errors}")
            assertTrue(report.dashboardsChecked >= 1, "Expected at least 1 dashboard in $proj")
        }
    }

    @Test
    fun `maps nested Wikimedia EventStreams JSONL payloads using demo_wikimedia_live flow config`() {
        val flowYaml = Paths.get("../sample-projects/demo_wikimedia_live/flow/flow.yaml").toAbsolutePath().normalize()
        assumeTrue(Files.isRegularFile(flowYaml), "Missing $flowYaml")

        val cfg = FlowConfigLoader.load(flowYaml)
        assertTrue(cfg.stream?.enabled == true)
        assertEquals("upsert", cfg.mode)

        val mapper = ObjectMapper()
        val sampleJson = """
            {
              "meta": { "id": "evt-001", "dt": "2026-06-15T14:22:10Z", "domain": "en.wikipedia.org" },
              "server_name": "en.wikipedia.org",
              "wiki": "enwiki",
              "type": "edit",
              "user": "JaneDoe",
              "bot": false,
              "minor": true,
              "title": "Apache Solr",
              "comment": "Updated JSON Facet examples",
              "length": { "old": 12000, "new": 12450 }
            }
        """.trimIndent()

        val node = mapper.readTree(sampleJson)
        val flattened = linkedMapOf<String, String>()
        fun flatten(prefix: String, cur: com.fasterxml.jackson.databind.JsonNode) {
            when {
                cur.isObject -> cur.fields().forEach { (k, v) ->
                    flatten(if (prefix.isEmpty()) k else "$prefix.$k", v)
                }
                cur.isNull -> Unit
                else -> flattened[prefix] = cur.asText()
            }
        }
        flatten("", node)

        val keys = flattened.keys.toList()
        val headerIndex = keys.withIndex().associate { (idx, k) -> k to idx }
        val row = keys.map { flattened[it] ?: "" }.toTypedArray()

        val compiled = cfg.mapping.mapValues { (_, expr) -> ExpressionCompiler.compile(expr, headerIndex) }
        val doc = compiled.mapValues { (_, fn) -> fn(row) }

        assertEquals("evt-001", doc["id"])
        assertEquals("enwiki", doc["dim_wiki"])
        assertEquals("en.wikipedia.org", doc["dim_server"])
        assertEquals("edit", doc["dim_event_type"])
        assertEquals("JaneDoe", doc["dim_user"])
        assertEquals(false, doc["bool_bot"])
        assertEquals(true, doc["bool_minor"])
        assertEquals(450.0, (doc["num_bytes_delta"] as Number).toDouble())
        assertEquals(12450L, (doc["int_new_length"] as Number).toLong())
        assertEquals("2026-06-15T14:22:10Z", doc["dt_event_time"])
        assertEquals(listOf("0/en.wikipedia.org", "1/en.wikipedia.org/edit"), doc["hier_wiki"])
    }

    @Test
    fun `command plugin preserves UTF-8 Unicode characters (Arabic, French, German, CJK) on stdout`(@TempDir tmp: Path) {
        val postedBodies = java.util.concurrent.CopyOnWriteArrayList<String>()
        val server = com.sun.net.httpserver.HttpServer.create(java.net.InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/solr") { ex ->
            val path = ex.requestURI.path
            val bodyBytes = ex.requestBody.readBytes()
            if (path.contains("/update/json/docs")) {
                postedBodies.add(String(bodyBytes, StandardCharsets.UTF_8))
            }
            val resp = if (path.endsWith("/admin/cores")) {
                """{"responseHeader":{"status":0},"status":{"utf8_proj":{"name":"utf8_proj","index":{"numDocs":1,"sizeInBytes":1024,"segmentCount":1}}}}"""
            } else {
                """{"responseHeader":{"status":0}}"""
            }
            val out = resp.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json; charset=UTF-8")
            ex.sendResponseHeaders(200, out.size.toLong())
            ex.responseBody.use { it.write(out) }
        }
        server.start()

        try {
            val projDir = tmp.resolve("utf8_proj")
            val sourcesDir = projDir.resolve("flow/sources")
            Files.createDirectories(sourcesDir)
            Files.createDirectories(projDir.resolve("data/slot_a"))
            Files.createDirectories(projDir.resolve("dashboards"))

            // Plain Java script calling System.out.println without manual PrintStream wrapping â€”
            // verifies FlowRunner injects -Dstdout.encoding=UTF-8 automatically on Windows!
            Files.writeString(
                sourcesDir.resolve("EmitUnicode.java"),
                """
                public class EmitUnicode {
                    public static void main(String[] args) {
                        System.out.println("{\"id\":\"u1\",\"title\":\"CatÃ©gorie:Page corrigÃ©e â€” Å’uvres\",\"comment\":\"Artikel ergÃ¤nzt Â· Ø§Ù„Ø¹Ø±Ø¨ÙŠØ© Â· æ—¥æœ¬èªž\"}");
                    }
                }
                """.trimIndent() + "\n",
                StandardCharsets.UTF_8
            )
            Files.writeString(
                projDir.resolve("flow/flow.yaml"),
                """
                mode: upsert
                command:
                  exec: ["java", "sources/EmitUnicode.java"]
                stream:
                  enabled: true
                  flush_interval_ms: 500
                  flush_batch_size: 10
                mapping:
                  id: "${'$'}{id}"
                  txt_title: "${'$'}{title}"
                  txt_comment: "${'$'}{comment}"
                """.trimIndent() + "\n",
                StandardCharsets.UTF_8
            )

            val solr = SolrHttpClient("http://127.0.0.1:${server.address.port}/solr")
            val result = FlowRunner(solr).run("utf8_proj", projDir)
            assertEquals(1L, result.totalRows)
            assertTrue(postedBodies.isNotEmpty(), "Expected JSON batch posted to Solr")

            val docs = ObjectMapper().readTree(postedBodies.first())
            val first = docs[0]
            assertEquals("CatÃ©gorie:Page corrigÃ©e â€” Å’uvres", first.path("txt_title").asText())
            assertEquals("Artikel ergÃ¤nzt Â· Ø§Ù„Ø¹Ø±Ø¨ÙŠØ© Â· æ—¥æœ¬èªž", first.path("txt_comment").asText())
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `ingests demo_jdbc_store SQL JOIN incrementally with ISO timestamp high-watermark`() {
        val solrUrl = System.getenv("FACETDASH_SOLR_URL") ?: "http://localhost:8080/solr"
        val solr = SolrHttpClient(solrUrl)
        assumeTrue(solr.isAlive(), "Skipping live H2 incremental JDBC test: Solr not running at $solrUrl")

        val projectsRoot = Paths.get("../build/dist/facetdash/projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(projectsRoot), "Skipping live test: $projectsRoot does not exist")

        val sampleFlowYaml = Paths.get("../sample-projects/demo_jdbc_store/flow/flow.yaml").toAbsolutePath().normalize()
        assumeTrue(Files.isRegularFile(sampleFlowYaml), "Missing $sampleFlowYaml")

        val coreName = "_test_jdbc_watermark"
        val projDir = projectsRoot.resolve(coreName)
        if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true)
        if (Files.exists(projDir)) projDir.toFile().deleteRecursively()

        val flowDir = projDir.resolve("flow")
        val sourcesDir = flowDir.resolve("sources")
        Files.createDirectories(sourcesDir)
        Files.createDirectories(projDir.resolve("dashboards"))
        Files.createDirectories(projDir.resolve("data/slot_a"))
        Files.copy(sampleFlowYaml, flowDir.resolve("flow.yaml"))

        val dbBase = sourcesDir.resolve("music_store").toAbsolutePath().normalize().toString().replace('\\', '/')
        val writeUrl = "jdbc:h2:file:$dbBase;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE"

        try {
            // 1. Seed minimal 7-table schema with 3 initial invoice lines
            DriverManager.getConnection(writeUrl, "sa", "").use { conn ->
                conn.createStatement().use { st ->
                    st.execute("CREATE TABLE genres (genre_id INT PRIMARY KEY, name VARCHAR(80))")
                    st.execute("CREATE TABLE artists (artist_id INT PRIMARY KEY, name VARCHAR(120), genre_id INT)")
                    st.execute("CREATE TABLE albums (album_id INT PRIMARY KEY, title VARCHAR(160), artist_id INT)")
                    st.execute("CREATE TABLE tracks (track_id INT PRIMARY KEY, name VARCHAR(160), album_id INT, media_type VARCHAR(40), unit_price DECIMAL(10,2))")
                    st.execute("CREATE TABLE customers (customer_id INT PRIMARY KEY, full_name VARCHAR(120), country VARCHAR(60), city VARCHAR(80))")
                    st.execute("CREATE TABLE invoices (invoice_id INT PRIMARY KEY, customer_id INT, invoice_date DATE, updated_at TIMESTAMP)")
                    st.execute("CREATE TABLE invoice_lines (line_id INT PRIMARY KEY, invoice_id INT, track_id INT, unit_price DECIMAL(10,2), quantity INT)")

                    st.execute("INSERT INTO genres VALUES (1, 'Rock'), (2, 'Jazz')")
                    st.execute("INSERT INTO artists VALUES (1, 'Radiohead', 1), (2, 'Miles Davis', 2)")
                    st.execute("INSERT INTO albums VALUES (1, 'OK Computer', 1), (2, 'Kind of Blue', 2)")
                    st.execute("INSERT INTO tracks VALUES (1, 'Paranoid Android', 1, 'Lossless FLAC', 1.99), (2, 'So What', 2, 'Vinyl Edition', 2.49)")
                    st.execute("INSERT INTO customers VALUES (1, 'Ada Lovelace', 'Netherlands', 'Amsterdam')")
                    st.execute("INSERT INTO invoices VALUES (101, 1, DATE '2026-05-01', TIMESTAMP '2026-05-01 10:00:00')")
                    st.execute("INSERT INTO invoices VALUES (102, 1, DATE '2026-05-02', TIMESTAMP '2026-05-02 12:30:00')")
                    st.execute("INSERT INTO invoice_lines VALUES (1, 101, 1, 1.99, 1), (2, 101, 2, 2.49, 2), (3, 102, 1, 1.99, 1)")
                }
            }

            // 2. Initial run: ingests 3 rows and writes data/.watermark
            val run1 = FlowRunner(solr).run(coreName, projDir)
            assertEquals(3L, run1.totalRows)
            val wmFile = projDir.resolve("data/.watermark")
            assertTrue(Files.isRegularFile(wmFile), "Expected data/.watermark to be created")
            val wm1 = Files.readString(wmFile, StandardCharsets.UTF_8).trim()
            assertTrue(wm1.contains("T") && wm1.endsWith("Z"), "Expected ISO UTC watermark, got: $wm1")

            // 3. Re-run with no new rows: must ingest strictly 0 rows (proves ISO timestamp binding!)
            val run2 = FlowRunner(solr).run(coreName, projDir)
            assertEquals(0L, run2.totalRows)

            // 4. Append 2 newer invoice lines with updated_at > watermark
            DriverManager.getConnection(writeUrl, "sa", "").use { conn ->
                conn.prepareStatement("INSERT INTO invoices VALUES (?, ?, ?, ?)").use { ps ->
                    val ts = Timestamp.valueOf(LocalDateTime.of(2026, 5, 3, 15, 45, 0))
                    ps.setInt(1, 103)
                    ps.setInt(2, 1)
                    ps.setDate(3, java.sql.Date.valueOf("2026-05-03"))
                    ps.setTimestamp(4, ts)
                    ps.executeUpdate()
                }
                conn.createStatement().use { st ->
                    st.execute("INSERT INTO invoice_lines VALUES (4, 103, 1, 1.99, 2), (5, 103, 2, 2.49, 1)")
                }
            }

            // 5. Incremental run: must ingest strictly 2 delta rows and advance watermark
            val run3 = FlowRunner(solr).run(coreName, projDir)
            assertEquals(2L, run3.totalRows)
            val wm3 = Files.readString(wmFile, StandardCharsets.UTF_8).trim()
            assertNotEquals(wm1, wm3, "Expected watermark to advance after incremental sync")

            // 6. Verify total docs in Solr == 5
            val (resp, _) = solr.query(coreName, """{"query":"*:*","limit":0}""")
            val numFound = resp.path("response").path("numFound").asLong()
            assertEquals(5L, numFound)
        } finally {
            runCatching { if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true) }
            runCatching { projDir.toFile().deleteRecursively() }
        }
    }
}
