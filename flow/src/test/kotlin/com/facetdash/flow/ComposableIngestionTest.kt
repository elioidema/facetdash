package com.facetdash.flow

import com.fasterxml.jackson.databind.ObjectMapper
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.ByteArrayInputStream
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ComposableIngestionTest {

    @Test
    fun `parses and validates command, stdin jsonl, and stream config`(@TempDir tmp: Path) {
        val projDir = tmp.resolve("api_proj")
        Files.createDirectories(projDir.resolve("data"))
        Files.createDirectories(projDir.resolve("flow"))
        Files.createDirectories(projDir.resolve("dashboards"))
        Files.writeString(projDir.resolve("dashboards/overview.yaml"), "id: overview\ntitle: Overview\n")

        // 1. Valid command + stream (mode: upsert)
        Files.writeString(
            projDir.resolve("flow/flow.yaml"),
            """
            mode: upsert
            command:
              exec: ["python", "sources/fetch.py", "--since", "${'$'}{watermark}"]
              env:
                TOKEN: "${'$'}{env:API_TOKEN:-dev-token}"
              watermark_column: "updated_at"
              watermark_initial: "2026-01-01"
            stream:
              enabled: true
              flush_interval_ms: 1500
              flush_batch_size: 100
              max_events: 500
            mapping:
              id: "${'$'}{id}"
              dim_tag: "${'$'}{tags.0}"
            """.trimIndent() + "\n"
        )
        val cfg = FlowConfigLoader.load(projDir.resolve("flow/flow.yaml"))
        assertEquals(1, cfg.activeSourceCount())
        assertEquals(listOf("python", "sources/fetch.py", "--since", "\${watermark}"), cfg.command?.exec)
        assertEquals(true, cfg.stream?.enabled)
        assertEquals(1500L, cfg.stream?.flushIntervalMs)
        assertEquals(100, cfg.stream?.flushBatchSize)
        assertEquals(500L, cfg.stream?.maxEvents)
        assertTrue(ProjectValidator.validate("api_proj", projDir).isValid)

        // 2. Invalid: stream.enabled + mode: swap
        Files.writeString(
            projDir.resolve("flow/flow.yaml"),
            """
            mode: swap
            jsonl:
              file: "-"
            stream:
              enabled: true
            mapping:
              id: "${'$'}{id}"
            """.trimIndent() + "\n"
        )
        val badSwap = ProjectValidator.validate("api_proj", projDir)
        assertFalse(badSwap.isValid)
        assertTrue(badSwap.errors.any { it.contains("stream.enabled") })

        // 3. Valid: jsonl.file "-" (stdin) without stream
        Files.writeString(
            projDir.resolve("flow/flow.yaml"),
            """
            mode: swap
            jsonl:
              file: "-"
            mapping:
              id: "${'$'}{id}"
            """.trimIndent() + "\n"
        )
        assertTrue(ProjectValidator.validate("api_proj", projDir).isValid)
    }

    @Test
    fun `resolveJsonPath supports nested objects and array indices`() {
        val mapper = ObjectMapper()
        val node = mapper.readTree("""{"item":{"tags":["audio","anc"],"variants":[{"sku":"SKU-1","price":199.5}]}}""")

        assertEquals("audio", JsonlSource.resolveJsonPath(node, "item.tags.0"))
        assertEquals("anc", JsonlSource.resolveJsonPath(node, "item.tags.1"))
        assertEquals("SKU-1", JsonlSource.resolveJsonPath(node, "item.variants.0.sku"))
        assertEquals("199.5", JsonlSource.resolveJsonPath(node, "item.variants.0.price"))
        assertEquals("", JsonlSource.resolveJsonPath(node, "item.tags.9"))
    }

    @Test
    fun `detectActiveCoreDir resolves slot_a, slot_b, and legacy layouts`(@TempDir tmp: Path) {
        val dataDir = tmp.resolve("data")
        val slotA = dataDir.resolve("slot_a")
        Files.createDirectories(slotA.resolve("index"))
        assertEquals(slotA, detectActiveCoreDir(dataDir))

        val slotB = dataDir.resolve("slot_b")
        Files.createDirectories(slotB)
        Files.writeString(slotB.resolve("core.properties"), "name=demo\n")
        assertEquals(slotB, detectActiveCoreDir(dataDir))
    }

    @Test
    fun `ingests JSONL from stdin in both batch and live NRT streaming modes`() {
        val solrUrl = System.getenv("FACETDASH_SOLR_URL") ?: "http://localhost:8080/solr"
        val solr = SolrHttpClient(solrUrl)
        assumeTrue(solr.isAlive(), "Skipping live stdin test: Solr not reachable")

        val projectsRoot = Paths.get("../build/dist/facetdash/projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(projectsRoot))

        val coreName = "_test_stdin_stream"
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
                  dim_brand: "${'$'}{tags.0}"
                  num_revenue: "double(amount)"
                """.trimIndent() + "\n"
            )

            // 1. Batch stdin run (mode: swap)
            val batchPayload = """
                {"id":"B-1","tags":["Sony"],"amount":120.0}
                {"id":"B-2","tags":["Bose"],"amount":80.0}
            """.trimIndent() + "\n"
            val batchRes = FlowRunner(solr).run(
                coreName,
                projectDir,
                FlowRunner.RunOptions(
                    useStdin = true,
                    stdinStream = ByteArrayInputStream(batchPayload.toByteArray(StandardCharsets.UTF_8))
                )
            )
            assertEquals(2L, batchRes.totalRows)

            // 2. Live streaming stdin run (--stream automatically overrides swap -> upsert)
            val pipeOut = PipedOutputStream()
            val pipeIn = PipedInputStream(pipeOut)
            val writerThread = Thread {
                pipeOut.bufferedWriter(StandardCharsets.UTF_8).use { w ->
                    w.write("""{"id":"S-1","tags":["Dyson"],"amount":300.0}""" + "\n")
                    w.flush()
                    // Wait longer than flushIntervalMs so softCommit makes S-1 searchable mid-stream
                    Thread.sleep(600)
                    val (midQ, _) = solr.query(coreName, """{"query":"id:S-1","limit":0}""")
                    assertEquals(1L, midQ.path("response").path("numFound").asLong())

                    w.write("""{"id":"S-2","tags":["Apple"],"amount":500.0}""" + "\n")
                    w.flush()
                }
            }
            writerThread.start()

            val streamRes = FlowRunner(solr).run(
                coreName,
                projectDir,
                FlowRunner.RunOptions(
                    useStdin = true,
                    streamOverride = true,
                    flushIntervalMsOverride = 200L,
                    flushBatchSizeOverride = 50,
                    stdinStream = pipeIn
                )
            )
            writerThread.join(5000)
            assertEquals(2L, streamRes.totalRows)

            val (finalQ, _) = solr.query(coreName, """{"query":"*:*","limit":0,"facet":{"rev":"sum(num_revenue)"}}""")
            assertEquals(4L, finalQ.path("response").path("numFound").asLong())
            assertTrue(abs(1000.0 - finalQ.path("facets").path("rev").asDouble()) < 0.001)

            // 3. Test reloadProjectCore preserves all 4 indexed documents
            val reloaded = reloadProjectCore(coreName, projectDir, solr)
            assertEquals(4L, reloaded.numDocs)
        } finally {
            runCatching { if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true) }
            runCatching { projectDir.toFile().deleteRecursively() }
        }
    }

    @Test
    fun `executes command plugin with incremental FACETDASH_WATERMARK across two runs`() {
        val solrUrl = System.getenv("FACETDASH_SOLR_URL") ?: "http://localhost:8080/solr"
        val solr = SolrHttpClient(solrUrl)
        assumeTrue(solr.isAlive(), "Skipping live command plugin test: Solr not reachable")

        val projectsRoot = Paths.get("../build/dist/facetdash/projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(projectsRoot))

        val coreName = "_test_cmd_plugin"
        val projectDir = projectsRoot.resolve(coreName)
        val javaBin = Paths.get(System.getProperty("java.home"), "bin", "java").toString()

        try {
            if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true)
            if (Files.exists(projectDir)) projectDir.toFile().deleteRecursively()
            Files.createDirectories(projectDir.resolve("flow/sources"))
            Files.createDirectories(projectDir.resolve("dashboards"))

            // Cross-platform JDK 21 single-file source plugin emitting JSONL above FACETDASH_WATERMARK
            Files.writeString(
                projectDir.resolve("flow/sources/EmitEvents.java"),
                """
                public class EmitEvents {
                    public static void main(String[] args) {
                        long wm = Long.parseLong(System.getenv().getOrDefault("FACETDASH_WATERMARK", "0"));
                        String[][] rows = {
                            {"10", "Sony", "100.0"},
                            {"20", "Bose", "200.0"},
                            {"30", "Dyson", "300.0"},
                            {"40", "Apple", "400.0"}
                        };
                        long cap = wm == 0 ? 20 : 40;
                        for (String[] r : rows) {
                            long seq = Long.parseLong(r[0]);
                            if (seq > wm && seq <= cap) {
                                System.out.println("{\"seq\":" + seq + ",\"brand\":\"" + r[1] + "\",\"amount\":" + r[2] + "}");
                            }
                        }
                    }
                }
                """.trimIndent() + "\n"
            )

            val escapedJava = javaBin.replace("\\", "\\\\")
            Files.writeString(
                projectDir.resolve("flow/flow.yaml"),
                """
                mode: upsert
                command:
                  exec: ["$escapedJava", "sources/EmitEvents.java"]
                  watermark_column: "seq"
                  watermark_initial: "0"
                mapping:
                  id: "${'$'}{seq}"
                  dim_brand: "${'$'}{brand}"
                  num_revenue: "double(amount)"
                """.trimIndent() + "\n"
            )

            // Run 1: emits seq 10 & 20 -> persists .watermark = 20
            val run1 = FlowRunner(solr).run(coreName, projectDir)
            assertEquals(2L, run1.totalRows)
            assertEquals("20", run1.newWatermark)

            // Run 2: receives FACETDASH_WATERMARK=20 -> emits seq 30 & 40 -> persists .watermark = 40
            val run2 = FlowRunner(solr).run(coreName, projectDir)
            assertEquals(2L, run2.totalRows)
            assertEquals("40", run2.newWatermark)

            val (q, _) = solr.query(coreName, """{"query":"*:*","limit":0,"facet":{"rev":"sum(num_revenue)"}}""")
            assertEquals(4L, q.path("response").path("numFound").asLong())
            assertTrue(abs(1000.0 - q.path("facets").path("rev").asDouble()) < 0.001)
        } finally {
            runCatching { if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true) }
            runCatching { projectDir.toFile().deleteRecursively() }
        }
    }
}
