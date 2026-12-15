package com.facetdash.flow

import com.facetdash.flow.demo.SyntheticDataGenerator
import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.ByteArrayInputStream
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Fast, fully offline unit tests (zero external Solr dependency) covering:
 *   - SyntheticDataGenerator determinism and CSV output structure
 *   - initProject scaffolding + .gitignore + validator cleanliness
 *   - ProjectValidator error/warning edge cases & shipped sample-projects/demo_retail validation
 *   - SolrHttpClient & FlowRunner & BenchmarkRunner against an embedded JDK HttpServer stub
 */
class FlowCoreUnitTest {

    @Test
    fun `SyntheticDataGenerator produces deterministic valid retail CSV`(@TempDir tmp: Path) {
        val out1 = tmp.resolve("sales1.csv")
        val out2 = tmp.resolve("sales2.csv")

        SyntheticDataGenerator.generate(out1, 50L)
        SyntheticDataGenerator.generate(out2, 50L)

        val lines1 = Files.readAllLines(out1, StandardCharsets.UTF_8)
        val lines2 = Files.readAllLines(out2, StandardCharsets.UTF_8)
        assertEquals(51, lines1.size) // 1 header + 50 data rows
        assertEquals(lines1, lines2, "Generator must be deterministic")
        assertTrue(lines1.first().startsWith("order_id,product_id,brand,category,subcategory,segment"))
        assertEquals(lines1.first().split(',').size, lines1[1].split(',').size)
    }

    @Test
    fun `initProject scaffolds valid swap-ready project with gitignore`(@TempDir tmp: Path) {
        val projDir = tmp.resolve("fresh_proj")
        initProject(projDir, "fresh_proj")

        assertTrue(Files.exists(projDir.resolve("data/slot_a/core.properties")))
        assertTrue(Files.exists(projDir.resolve(".gitignore")))
        assertTrue(Files.exists(projDir.resolve("flow/flow.yaml")))
        assertTrue(Files.exists(projDir.resolve("dashboards/overview.yaml")))

        val gitIgnore = Files.readString(projDir.resolve(".gitignore"))
        assertTrue(gitIgnore.contains("**/write.lock"))
        assertTrue(gitIgnore.contains("data/"))

        // Seed a minimal CSV matching the scaffolded flow.yaml and confirm validator passes cleanly
        Files.writeString(projDir.resolve("flow/sources/data.csv"), "id,title,category,value\n1,Alpha,CatA,42.5\n")
        val report = ProjectValidator.validate("fresh_proj", projDir)
        assertTrue(report.isValid, "Scaffolded project should validate cleanly, errors: ${report.errors}")
        assertEquals(1, report.dashboardsChecked)
    }

    @Test
    fun `all shipped sample projects validate cleanly`() {
        val sampleRoot = Paths.get("../sample-projects").toAbsolutePath().normalize()
        for (projName in listOf("demo_retail", "demo_helpdesk", "demo_website")) {
            val dir = sampleRoot.resolve(projName)
            assertTrue(Files.isDirectory(dir), "Expected sample-projects/$projName at $dir")
            val report = ProjectValidator.validate(projName, dir)
            assertTrue(report.isValid, "$projName failed validation: ${report.errors}")
            assertEquals(2, report.dashboardsChecked, "Expected 2 dashboards in $projName")
        }
    }

    @Test
    fun `ProjectValidator catches invalid modes, missing id, bad dashboard YAML, and missing dirs`(@TempDir tmp: Path) {
        val missing = ProjectValidator.validate("missing", tmp.resolve("nope"))
        assertFalse(missing.isValid)

        val proj = tmp.resolve("broken")
        Files.createDirectories(proj.resolve("flow"))
        Files.createDirectories(proj.resolve("dashboards"))
        // Intentionally omit data/ folder
        Files.writeString(
            proj.resolve("flow/flow.yaml"),
            """
            mode: invalid_mode
            jdbc:
              url: ""
              query: "   "
              driver_jar: "drivers/missing.jar"
            mapping:
              dim_only: "${'$'}{x}"
            """.trimIndent()
        )
        Files.writeString(proj.resolve("dashboards/bad.yaml"), "facets:\n  - { label: MissingField }\n")
        Files.writeString(proj.resolve("dashboards/corrupt.json"), "{not-valid-json")

        val report = ProjectValidator.validate("broken", proj)
        assertFalse(report.isValid)
        assertTrue(report.errors.any { it.contains("Missing required folder 'data/'") })
        assertTrue(report.errors.any { it.contains("$.mode") && it.contains("enumeration") })
        assertTrue(report.errors.any { it.contains("$.mapping") && it.contains("'id'") })
        assertTrue(report.errors.any { it.contains("jdbc.url is empty") })
        assertTrue(report.errors.any { it.contains("jdbc.query must not be blank") })
        assertTrue(report.errors.any { it.contains("driver_jar not found") })
        assertTrue(report.errors.any { it.contains("bad.yaml") && it.contains("required property 'id'") })
        assertTrue(report.errors.any { it.contains("$.facets[0]") && it.contains("required property 'field'") })
        assertTrue(report.errors.any { it.contains("corrupt.json") })
    }

    @Test
    fun `SolrHttpClient, FlowRunner offline paths, and BenchmarkRunner work against mock Solr server`(@TempDir tmp: Path) {
        val requests = CopyOnWriteArrayList<String>()
        val postedBodies = CopyOnWriteArrayList<String>()
        val coreLoaded = java.util.concurrent.atomic.AtomicBoolean(true)

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/solr/") { ex ->
            val pathAndQuery = ex.requestURI.rawPath + (ex.requestURI.rawQuery?.let { "?$it" } ?: "")
            requests.add("${ex.requestMethod} $pathAndQuery")
            val body = ex.requestBody.readAllBytes().toString(StandardCharsets.UTF_8)
            if (body.isNotEmpty() && pathAndQuery.contains("/update/json/docs")) {
                postedBodies.add(body)
            }

            val respJson = when {
                pathAndQuery.contains("action=STATUS") && pathAndQuery.contains("core=missing_core") ->
                    """{"status":{"missing_core":{}}}"""
                pathAndQuery.contains("action=STATUS") && pathAndQuery.contains("core=") -> {
                    if (coreLoaded.get()) {
                        val safeDir = tmp.resolve("data/slot_a").toAbsolutePath().toString().replace("\\", "\\\\")
                        """{"status":{"demo":{"name":"demo","instanceDir":"$safeDir","dataDir":"$safeDir\\\\index","index":{"numDocs":42,"maxDoc":42,"deletedDocs":0,"segmentCount":1,"sizeInBytes":1048576}}}}"""
                    } else {
                        """{"status":{"demo":{}}}"""
                    }
                }
                pathAndQuery.contains("/query") ->
                    """{"responseHeader":{"QTime":4},"response":{"numFound":42,"docs":[]},"facets":{"count":42}}"""
                else -> """{"responseHeader":{"status":0}}"""
            }
            val bytes = respJson.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()

        try {
            val solr = SolrHttpClient("http://127.0.0.1:${server.address.port}/solr")
            assertTrue(solr.isAlive())
            assertNull(solr.getCoreInfo("missing_core"))

            val info = solr.getCoreInfo("demo")
            assertNotNull(info)
            assertEquals(42L, info.numDocs)
            assertEquals(1, info.segmentCount)

            // Verify softCommit flag, optimize, deleteAll, swap, unload, and printStats
            solr.postJsonBatch("demo", """[{"id":"1"}]""".toByteArray(), softCommit = true)
            assertTrue(requests.any { it.contains("/demo/update/json/docs?softCommit=true") })
            solr.optimize("demo", 2)
            assertTrue(requests.any { it.contains("optimize=true&maxSegments=2") })
            solr.deleteAll("demo")
            solr.swapCores("demo", "demo__staging")
            solr.unloadCore("demo", deleteData = false)
            ProjectValidator.printStats("demo", tmp, solr)

            // Offline FlowRunner test: headerless semicolon CSV with skip_bad_rows (invalid date row skipped)
            val projDir = tmp.resolve("offline_csv")
            Files.createDirectories(projDir.resolve("flow/sources"))
            Files.createDirectories(projDir.resolve("data/slot_a"))
            Files.createDirectories(projDir.resolve("dashboards"))
            Files.writeString(
                projDir.resolve("flow/sources/raw.csv"),
                "1;Sony;2026-04-01\n2;Bose;not-a-date\n3;Dyson;2026-04-03\n"
            )
            Files.writeString(
                projDir.resolve("flow/flow.yaml"),
                """
                mode: replace
                skip_bad_rows: true
                csv:
                  file: "sources/raw.csv"
                  delimiter: ";"
                  has_header: false
                mapping:
                  id: "${'$'}{0}"
                  dim_brand: "${'$'}{1}"
                  dt_order: "isoDate(2, 'yyyy-MM-dd')"
                """.trimIndent() + "\n"
            )
            val csvRes = FlowRunner(solr).run("demo", projDir)
            assertEquals(2L, csvRes.totalRows)
            assertEquals(1L, csvRes.badRows)
            assertTrue(postedBodies.any { it.contains("\"Sony\"") && it.contains("\"Dyson\"") })

            // Offline streaming max_events stop + softCommit verification
            val streamInput = (1..5).joinToString("\n") { """{"id":"S-$it","brand":"B$it","price":$it}""" } + "\n"
            Files.writeString(
                projDir.resolve("flow/flow.yaml"),
                """
                mode: upsert
                jsonl:
                  file: "-"
                mapping:
                  id: "${'$'}{id}"
                  dim_brand: "${'$'}{brand}"
                  num_price: "double(price)"
                """.trimIndent() + "\n"
            )
            val streamRes = FlowRunner(solr).run(
                "demo",
                projDir,
                FlowRunner.RunOptions(
                    useStdin = true,
                    streamOverride = true,
                    flushIntervalMsOverride = 5000L,
                    flushBatchSizeOverride = 2,
                    maxEventsOverride = 3L,
                    stdinStream = ByteArrayInputStream(streamInput.toByteArray(StandardCharsets.UTF_8))
                )
            )
            assertEquals(3L, streamRes.totalRows)

            // Offline command plugin non-zero exit code fails cleanly
            val javaBin = Paths.get(System.getProperty("java.home"), "bin", "java").toString().replace("\\", "\\\\")
            Files.writeString(
                projDir.resolve("flow/sources/FailPlugin.java"),
                "public class FailPlugin { public static void main(String[] a) { System.err.println(\"boom\"); System.exit(2); } }\n"
            )
            Files.writeString(
                projDir.resolve("flow/flow.yaml"),
                """
                mode: upsert
                command:
                  exec: ["$javaBin", "sources/FailPlugin.java"]
                mapping:
                  id: "${'$'}{id}"
                """.trimIndent() + "\n"
            )
            assertFailsWith<IllegalStateException> {
                FlowRunner(solr).run("demo", projDir)
            }

            // Offline BenchmarkRunner executes all 5 analytics queries cleanly
            BenchmarkRunner(solr).run("demo", projDir, iterations = 2)
            assertTrue(requests.count { it.contains("/demo/query") } >= 10)
        } finally {
            server.stop(0)
        }
    }
}
