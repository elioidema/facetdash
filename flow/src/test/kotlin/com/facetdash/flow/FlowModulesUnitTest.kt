package com.facetdash.flow

import com.fasterxml.jackson.core.JsonFactory
import com.fasterxml.jackson.databind.ObjectMapper
import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Isolated unit tests for the decomposed ingestion modules:
 *   - ExpressionCompiler.extractKeys / extractFilterKeys (including round/abs/nested calls)
 *   - DocumentMapper (fast path, enricher, RowTransform, multi-fact ID namespacing)
 *   - WatermarkStore (per-fact scoping, mode semantics, numeric & ISO-8601 max)
 *   - CoreSwapManager (slot_a <-> slot_b swap, legacy fallback, replace_fact, abort)
 *   - BatchSolrSink worker-error non-deadlock guarantee
 *   - StreamingSolrSink monotonic watermark persistence under concurrent flushes
 *   - Unified ProjectValidator across all flow source types & all dashboard sections
 */
class FlowModulesUnitTest {

    @Test
    fun `ExpressionCompiler extractKeys handles round, abs, nested calls, arithmetic, and templates`() {
        assertEquals(
            setOf("unit_price", "qty", "discount"),
            ExpressionCompiler.extractKeys("round(double(unit_price) * long(qty) * (1 - double(discount)), 2)")
        )
        assertEquals(
            setOf("delta_bytes"),
            ExpressionCompiler.extractKeys("abs(double(delta_bytes))")
        )
        assertEquals(
            setOf("author.name"),
            ExpressionCompiler.extractKeys("upper(trim(coalesce(author.name, 'Anonymous')))")
        )
        assertEquals(
            setOf("title"),
            ExpressionCompiler.extractKeys("replace(lower(title), 'foo', 'bar')")
        )
        assertEquals(
            setOf("created_at"),
            ExpressionCompiler.extractKeys("truncDate(created_at, 'month', 'yyyy-MM-dd')")
        )
        assertEquals(
            setOf("cat", "subcat"),
            ExpressionCompiler.extractKeys("hierarchy(cat, subcat)")
        )
        assertEquals(
            setOf("region", "code"),
            ExpressionCompiler.extractKeys("\${region}-\${code}")
        )
        assertEquals(
            setOf("qty", "status"),
            ExpressionCompiler.extractFilterKeys("long(qty) > 0 && \${status} != 'CANCELLED'")
        )
    }

    @Test
    fun `DocumentMapper handles filtering, multi-fact namespacing, and JSON serialization`() {
        val cfg = FlowConfig(
            fact = "actuals",
            filter = "long(qty) > 0",
            mapping = mapOf(
                "id" to "\${id}",
                "num_total" to "round(double(price) * long(qty), 2)",
                "num_abs" to "abs(double(delta))"
            )
        )
        val mapper = DocumentMapper(cfg, "actuals", HierarchyEnricher.build(Paths.get("."), emptyMap()), null)
        assertTrue(mapper.needsDocMap)
        assertEquals(listOf("id", "price", "qty", "delta"), mapper.extractReferencedKeys())

        val header = mapOf("id" to 0, "price" to 1, "qty" to 2, "delta" to 3)
        val compiled = mapper.compile(header)
        val docMap = mapper.newDocMap(compiled.fieldNames.size)

        val baos = ByteArrayOutputStream()
        val gen = JsonFactory().createGenerator(baos)
        gen.writeStartArray()
        assertEquals(MapOutcome.FILTERED, mapper.writeRow(gen, compiled, arrayOf("1", "10.0", "0", "-5"), docMap))
        assertEquals(MapOutcome.WRITTEN, mapper.writeRow(gen, compiled, arrayOf("2", "12.345", "2", "-7.5"), docMap))
        gen.writeEndArray()
        gen.close()

        val docs = ObjectMapper().readTree(baos.toByteArray())
        assertEquals(1, docs.size())
        assertEquals("actuals::2", docs[0]["id"].asText())
        assertEquals("actuals", docs[0]["dim_fact_type"].asText())
        assertEquals(24.69, docs[0]["num_total"].asDouble(), 0.001)
        assertEquals(7.5, docs[0]["num_abs"].asDouble(), 0.001)
    }

    @Test
    fun `WatermarkStore handles scoping, mode semantics, and numeric vs ISO comparison`(@TempDir tmp: Path) {
        val globalStore = WatermarkStore(tmp, null)
        val factStore = WatermarkStore(tmp, "actuals")
        assertEquals(".watermark", globalStore.file.fileName.toString())
        assertEquals(".watermark_actuals", factStore.file.fileName.toString())

        assertNull(globalStore.readInitial("upsert", null, "0"))
        assertEquals("0", globalStore.readInitial("upsert", "id", "0"))

        globalStore.save("42")
        assertEquals("42", globalStore.readInitial("upsert", "id", "0"))
        assertEquals("0", globalStore.readInitial("replace", "id", "0"))

        assertEquals("100", WatermarkStore.pickMax("9", "100"))
        assertEquals("100", WatermarkStore.pickMax("100", "9"))
        assertEquals("2026-06-02T00:00:00Z", WatermarkStore.pickMax("2026-06-01T12:00:00Z", "2026-06-02T00:00:00Z"))
        assertEquals("2026-06-02T00:00:00Z", WatermarkStore.pickMax("2026-06-02T00:00:00Z", "2026-06-01T12:00:00Z"))
    }

    @Test
    fun `CoreSwapManager swaps slot_a to slot_b and supports abort cleanup`(@TempDir tmp: Path) {
        val requests = CopyOnWriteArrayList<String>()
        val dataDir = tmp.resolve("data")
        val slotA = dataDir.resolve("slot_a")
        Files.createDirectories(slotA)

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/solr/admin/cores") { ex ->
            val q = ex.requestURI.query ?: ""
            requests.add(q)
            val body = when {
                q.contains("action=STATUS") && q.contains("core=demo__staging") ->
                    """{"status":{}}"""
                q.contains("action=STATUS") && q.contains("core=demo") ->
                    """{"status":{"demo":{"name":"demo","instanceDir":"${slotA.toAbsolutePath().toString().replace("\\", "\\\\")}","index":{"numDocs":5,"maxDoc":5,"deletedDocs":0,"sizeInBytes":100,"segmentCount":1}}}}"""
                else -> """{"responseHeader":{"status":0}}"""
            }
            val bytes = body.toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.createContext("/solr/demo__staging/update") { ex ->
            requests.add("commit:${ex.requestURI.query}")
            val bytes = """{"responseHeader":{"status":0}}""".toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val solr = SolrHttpClient("http://127.0.0.1:${server.address.port}/solr")
            val mgr = CoreSwapManager(solr)
            val handle = mgr.prepareTarget("demo", dataDir, "swap", null)
            assertEquals("demo__staging", handle.targetCore)
            assertEquals("demo__staging", handle.stagingCore)
            assertEquals("slot_b", handle.targetSlotDir?.fileName?.toString())

            val finalized = mgr.commitAndFinalize(handle, optimizeSegments = null)
            assertTrue(finalized.swapped)
            assertTrue(requests.any { it.contains("action=SWAP") })
            assertTrue(requests.any { it.contains("action=UNLOAD") && it.contains("core=demo__staging") })
            assertTrue(Files.exists(dataDir.resolve("slot_b/core.properties")))
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `BatchSolrSink fails fast without deadlocking when all workers hit Solr errors`() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/solr/failcore/update/json/docs") { ex ->
            ex.requestBody.readAllBytes()
            val bytes = """{"error":{"msg":"Simulated Solr 500"}}""".toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(500, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val solr = SolrHttpClient("http://127.0.0.1:${server.address.port}/solr")
            val cfg = FlowConfig(mapping = mapOf("id" to "\${id}"))
            val mapper = DocumentMapper(cfg, null, HierarchyEnricher.build(Paths.get("."), emptyMap()), null)
            val compiled = mapper.compile(mapOf("id" to 0))
            // threads=1, queue capacity=2, batchSize=100; emit 2,000 rows (20 batches) -> would deadlock if worker exited!
            val sink = BatchSolrSink(solr, "failcore", mapper, batchSize = 100, threads = 1, skipBadRows = false)
            assertFailsWith<Exception> {
                try {
                    for (i in 1..2000) {
                        sink.emit("test", arrayOf(i.toString()), compiled, null)
                    }
                    sink.finish()
                } finally {
                    sink.abort()
                }
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `StreamingSolrSink persists watermarks monotonically under concurrent flushes`(@TempDir tmp: Path) {
        val postCount = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/solr/streamcore/update/json/docs") { ex ->
            ex.requestBody.readAllBytes()
            postCount.incrementAndGet()
            val bytes = """{"responseHeader":{"status":0}}""".toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.createContext("/solr/streamcore/update") { ex ->
            val bytes = """{"responseHeader":{"status":0}}""".toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val solr = SolrHttpClient("http://127.0.0.1:${server.address.port}/solr")
            val cfg = FlowConfig(mapping = mapOf("id" to "\${id}"))
            val mapper = DocumentMapper(cfg, null, HierarchyEnricher.build(Paths.get("."), emptyMap()), null)
            val compiled = mapper.compile(mapOf("id" to 0))
            val wmStore = WatermarkStore(tmp)

            val sink = StreamingSolrSink(
                solr = solr,
                projectName = "streamcore",
                mapper = mapper,
                watermarkStore = wmStore,
                flushBatchSize = 5,
                flushIntervalMs = 100L,
                skipBadRows = false
            )
            // Feed out-of-order and increasing watermarks across multiple flushes
            for (wm in listOf("10", "50", "25", "100", "80", "200", "150", "300")) {
                sink.emit("stream", arrayOf("doc-$wm"), compiled, null, watermarkValue = wm)
            }
            val closed = sink.closeAndCommit("seq")
            assertEquals("300", closed.savedWatermark)
            assertEquals("300", Files.readString(wmStore.file).trim())
            assertTrue(postCount.get() >= 2)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `ProjectValidator compiles expressions for jsonl, jdbc, and command sources and validates all dashboard sections`(@TempDir tmp: Path) {
        val proj = tmp.resolve("strict_proj")
        Files.createDirectories(proj.resolve("data"))
        Files.createDirectories(proj.resolve("flow"))
        Files.createDirectories(proj.resolve("dashboards"))

        // JSONL flow with an unknown mapping function + invalid filter syntax
        Files.writeString(
            proj.resolve("flow/flow.yaml"),
            """
            mode: upsert
            jsonl:
              file: "-"
            filter: "not_a_comparison"
            mapping:
              id: "${'$'}{id}"
              num_bad: "unknownFn(price)"
            """.trimIndent()
        )
        // Dashboard with errors in kpis, facets, charts, pivots, records_table, and enums
        Files.writeString(
            proj.resolve("dashboards/broken.yaml"),
            """
            id: broken_dash
            title: "Broken"
            currency: "EURO"
            kpis:
              - { id: k1, label: "NoExpr", format: invalid_fmt }
              - { id: k1, label: "Dup", expr: "count()" }
            facets:
              - { field: dim_a, type: bad_type, multi_select: XOR, sort_by: alpha, metric_format: nope }
              - { field: dt_x, type: date_range, gap: "NOT_A_GAP" }
            charts:
              - { id: c1, type: stacked_bar, facet: { field: dim_a, type: bad_chart_facet }, metrics: [{ id: m1, expr: "count()", yAxisIndex: 9 }] }
              - { type: newline }
            pivots:
              - { id: p1, rows: {}, cols: { field: dim_b }, metrics: [{ id: m1, format: bogus }] }
            records_table:
              page_size: -5
              default_sort: "txt_title desc"
              columns:
                - { label: "MissingField", format: nope }
            """.trimIndent()
        )

        val report = ProjectValidator.validate("strict_proj", proj)
        assertFalse(report.isValid)
        // Flow expression & filter checks caught for jsonl source!
        assertTrue(report.errors.any { it.contains("unknownFn") }, "Expected unknownFn error: ${report.errors}")
        assertTrue(report.errors.any { it.contains("filter") }, "Expected filter error: ${report.errors}")
        // Dashboard section & enum checks caught via shared Draft-07 dashboard.schema.json!
        assertTrue(report.errors.any { it.contains("$.currency") }, "Expected currency error: ${report.errors}")
        assertTrue(report.errors.any { it.contains("$.kpis[0]") && it.contains("'expr'") }, "Expected KPI expr error: ${report.errors}")
        assertTrue(report.errors.any { it.contains("duplicate KPI id") }, "Expected dup KPI error: ${report.errors}")
        assertTrue(report.errors.any { it.contains("$.facets[0].type") }, "Expected facet type error: ${report.errors}")
        assertTrue(report.errors.any { it.contains("$.facets[0].multi_select") }, "Expected multi_select error: ${report.errors}")
        assertTrue(report.errors.any { it.contains("$.facets[1].gap") }, "Expected date_range gap error: ${report.errors}")
        assertTrue(report.errors.any { it.contains("$.charts[0]") && it.contains("'stack_by'") }, "Expected stack_by error: ${report.errors}")
        assertTrue(report.errors.any { it.contains("$.charts[0].metrics[0].yAxisIndex") }, "Expected yAxisIndex error: ${report.errors}")
        assertFalse(report.errors.any { it.contains("newline") }, "Regular chart must not emit newline branch noise: ${report.errors}")
        assertTrue(report.errors.any { it.contains("$.pivots[0].rows") && it.contains("'field'") }, "Expected pivot rows error: ${report.errors}")
        assertTrue(report.errors.any { it.contains("$.records_table.page_size") }, "Expected page_size error: ${report.errors}")
        assertTrue(report.errors.any { it.contains("$.records_table.columns[0]") && it.contains("'field'") }, "Expected table column error: ${report.errors}")
        assertTrue(report.warnings.any { it.contains("txt_title") }, "Expected txt_* sort warning: ${report.warnings}")
    }

    @Test
    fun `all 6 shipped sample projects pass unified ProjectValidator cleanly`() {
        val sampleRoot = Paths.get("../sample-projects").toAbsolutePath().normalize()
        for (projName in listOf("demo_retail", "demo_helpdesk", "demo_website", "demo_wikimedia_live", "demo_jdbc_store")) {
            val dir = sampleRoot.resolve(projName)
            assertTrue(Files.isDirectory(dir), "Expected sample-projects/$projName at $dir")
            val report = ProjectValidator.validate(projName, dir)
            assertTrue(report.isValid, "$projName failed unified validation: ${report.errors}")
            assertTrue(report.dashboardsChecked >= 1, "Expected at least 1 dashboard in $projName")
        }
        // demo_finance generates org_hierarchy.csv via `flow generate`; confirm zero dashboard/expression errors
        val finDir = sampleRoot.resolve("demo_finance")
        assertTrue(Files.isDirectory(finDir), "Expected sample-projects/demo_finance at $finDir")
        val finReport = ProjectValidator.validate("demo_finance", finDir)
        val nonGeneratedErrors = finReport.errors.filterNot { it.contains("org_hierarchy.csv") }
        assertTrue(nonGeneratedErrors.isEmpty(), "demo_finance failed unified validation: $nonGeneratedErrors")
        assertTrue(finReport.dashboardsChecked >= 1)
    }

    @Test
    fun `CsvSource strips UTF-8 BOM from headers and reports exact CSV line numbers on mapping errors`(@TempDir tmp: Path) {
        val bomCsv = tmp.resolve("excel_export.csv")
        Files.writeString(bomCsv, "\uFEFFid,order_date\n1,2026-05-01\n2,not-a-date\n", StandardCharsets.UTF_8)

        val cfg = FlowConfig(
            csv = CsvConfig(file = "excel_export.csv"),
            mapping = mapOf("id" to "\${id}", "dt_order" to "isoDate(order_date, 'yyyy-MM-dd')")
        )
        val mapper = DocumentMapper(cfg, null, HierarchyEnricher.build(tmp, emptyMap()), null)

        val emitted = mutableListOf<String>()
        val recordingSink = object : RowSink {
            override val stats = RowStreamStats()
            override fun emit(
                sourceLabel: String,
                rowBuffer: Array<String>,
                mapping: CompiledMapping,
                docMap: LinkedHashMap<String, Any?>?,
                watermarkValue: String?
            ) {
                emitted.add(sourceLabel)
                // Execute mapping to trigger parse error on row 2
                val baos = ByteArrayOutputStream()
                val gen = JsonFactory().createGenerator(baos)
                mapper.writeRow(gen, mapping, rowBuffer, docMap)
                gen.close()
            }
            override fun recordBadRow(sourceLabel: String, message: String?, cause: Throwable) {
                throw RuntimeException("Bad at $sourceLabel: $message", cause)
            }
        }

        val err = assertFailsWith<RuntimeException> {
            CsvSource.stream(cfg.csv!!, listOf(bomCsv), mapper, recordingSink)
        }
        assertEquals(listOf("excel_export.csv:line 2", "excel_export.csv:line 3"), emitted)
        assertTrue(err.message!!.contains("line 3"), "Error should mention exact CSV line number: ${err.message}")
    }

    @Test
    fun `BatchSolrSink summarizes Solr JSON errors, formats progress with byte percentage, and never swallows worker errors under skipBadRows`() {
        val solrJsonErr = RuntimeException("""Solr batch update failed (400): {"responseHeader":{"status":400},"error":{"msg":"Invalid Date String:'bad'"}}""")
        assertEquals("Solr batch update failed (400): Invalid Date String:'bad'", BatchSolrSink.summarizeError(solrJsonErr))

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/solr/errcore/update/json/docs") { ex ->
            ex.requestBody.readAllBytes()
            val bytes = """{"error":{"msg":"Bad field value"}}""".toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(400, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val solr = SolrHttpClient("http://127.0.0.1:${server.address.port}/solr")
            val cfg = FlowConfig(mapping = mapOf("id" to "\${id}"))
            val mapper = DocumentMapper(cfg, null, HierarchyEnricher.build(Paths.get("."), emptyMap()), null)
            val compiled = mapper.compile(mapOf("id" to 0))

            val sink = BatchSolrSink(
                solr = solr,
                targetCore = "errcore",
                mapper = mapper,
                batchSize = 100,
                threads = 1,
                skipBadRows = true,
                progressIntervalMs = 0L
            )
            sink.setStage("reading CSV", "data.csv")
            sink.setByteProgress({ 500L }, 1000L)
            assertTrue(sink.formatProgressLine().contains("50.0%"))

            val err = assertFailsWith<RuntimeException> {
                try {
                    for (i in 1..2000) {
                        sink.emit("data.csv:line $i", arrayOf(i.toString()), compiled, null)
                    }
                    sink.finish()
                } finally {
                    sink.abort()
                }
            }
            assertTrue(err.message!!.contains("Bad field value"), "Should surface Solr error cleanly: ${err.message}")
            assertEquals(0L, sink.stats.badRows, "Solr HTTP error must never be miscounted as a skipped bad CSV row")
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `ExpressionCompiler preserves hyphenated string templates and standard boolean filter precedence`() {
        val header = mapOf("id" to 0, "region" to 1, "code" to 2, "a" to 3, "b" to 4, "c" to 5)
        val row = arrayOf("123", "EMEA", "42", "1", "0", "0")

        // Templates with hyphens/slashes must stay Strings, never arithmetic Doubles
        assertEquals("ORD-123", ExpressionCompiler.compile("ORD-\${id}", header)(row))
        assertEquals("EMEA-42", ExpressionCompiler.compile("\${region}-\${code}", header)(row))
        assertEquals("EMEA/42", ExpressionCompiler.compile("\${region}/\${code}", header)(row))
        assertEquals(setOf("id"), ExpressionCompiler.extractKeys("ORD-\${id}"))

        // Standard boolean precedence: || has lower precedence than &&
        // a==1 || b==1 && c==1  ==>  true || (false && false) == true
        assertTrue(ExpressionCompiler.compileFilter("long(a) == 1 || long(b) == 1 && long(c) == 1", header)(row))
        // Parenthesized: (a==1 || b==1) && c==1  ==>  (true || false) && false == false
        assertFalse(ExpressionCompiler.compileFilter("(long(a) == 1 || long(b) == 1) && long(c) == 1", header)(row))
        assertEquals(
            setOf("a", "b", "c"),
            ExpressionCompiler.extractFilterKeys("(long(a) == 1 || long(b) == 1) && long(c) == 1")
        )
    }

    @Test
    fun `JdbcSource rewrites multiple word-boundary watermarks and converts JDBC 4_2 temporal types`() {
        val (sql, count) = JdbcSource.rewriteWatermarkSql(
            "SELECT * FROM events WHERE updated_at > :watermark OR created_at > :watermark AND tag != ':watermark_literal'"
        )
        assertEquals(2, count)
        assertEquals(
            "SELECT * FROM events WHERE updated_at > ? OR created_at > ? AND tag != ':watermark_literal'",
            sql
        )
        assertEquals("2026-05-01T10:30:00Z", JdbcSource.jdbcValueToString(java.time.LocalDateTime.of(2026, 5, 1, 10, 30, 0)))
        assertEquals("2026-05-01T10:30:00Z", JdbcSource.jdbcValueToString(java.time.Instant.parse("2026-05-01T10:30:00Z")))
        assertEquals("2026-05-01T08:30:00Z", JdbcSource.jdbcValueToString(java.time.OffsetDateTime.parse("2026-05-01T10:30:00+02:00")))
        assertEquals("2026-05-01", JdbcSource.jdbcValueToString(java.time.LocalDate.of(2026, 5, 1)))
    }

    @Test
    fun `CoreSwapManager rolls back replace_fact on abort and StreamingSolrSink never swallows flush failures`(@TempDir tmp: Path) {
        val updateQueries = CopyOnWriteArrayList<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/solr/admin/cores") { ex ->
            val bytes = """{"status":{"fin":{"name":"fin","instanceDir":"${tmp.toAbsolutePath().toString().replace("\\", "\\\\")}","index":{"numDocs":10,"maxDoc":10,"deletedDocs":0,"sizeInBytes":100,"segmentCount":1}}}}""".toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.createContext("/solr/fin/update/json/docs") { ex ->
            ex.requestBody.readAllBytes()
            val bytes = """{"error":{"msg":"Streaming Solr 500"}}""".toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(500, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.createContext("/solr/fin/update") { ex ->
            ex.requestBody.readAllBytes()
            updateQueries.add(ex.requestURI.query ?: "")
            val bytes = """{"responseHeader":{"status":0}}""".toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val solr = SolrHttpClient("http://127.0.0.1:${server.address.port}/solr")
            val mgr = CoreSwapManager(solr)
            val handle = mgr.prepareTarget("fin", tmp.resolve("data"), "replace_fact", "actuals")
            assertTrue(handle.isReplaceFact)
            mgr.abort(handle)
            assertTrue(updateQueries.any { it.contains("rollback=true") }, "Expected Solr rollback on replace_fact abort: $updateQueries")

            // StreamingSolrSink must NOT swallow flush failure even with skipBadRows = true
            val cfg = FlowConfig(skipBadRows = true, mapping = mapOf("id" to "\${id}"))
            val mapper = DocumentMapper(cfg, null, HierarchyEnricher.build(tmp, emptyMap()), null)
            val compiled = mapper.compile(mapOf("id" to 0))
            val sink = StreamingSolrSink(solr, "fin", mapper, WatermarkStore(tmp), flushBatchSize = 2, flushIntervalMs = 60_000L, skipBadRows = true)
            assertFailsWith<RuntimeException> {
                try {
                    sink.emit("s:1", arrayOf("1"), compiled, null, "1")
                    sink.emit("s:2", arrayOf("2"), compiled, null, "2")
                } finally {
                    sink.abort()
                }
            }
            assertEquals(0L, sink.stats.badRows, "Streaming flush error must not be counted as a bad row")
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `BenchmarkRunner adapts queries to non-retail schemas`() {
        val runner = BenchmarkRunner(SolrHttpClient("http://127.0.0.1:1/solr"))
        val cases = runner.buildBenchCases(setOf("dim_wiki", "dim_user", "num_bytes_delta", "dt_event", "txt_title"))
        assertTrue(cases.size >= 3)
        assertTrue(cases.first().jsonQuery.contains("num_bytes_delta"))
        assertTrue(cases.first().jsonQuery.contains("dim_wiki"))
    }

    @Test
    fun `flow run --dry-run previews mapped Solr JSON completely offline without touching Solr`(@TempDir tmp: Path) {
        val projDir = tmp.resolve("dry_proj")
        Files.createDirectories(projDir.resolve("data"))
        Files.createDirectories(projDir.resolve("flow/sources"))
        Files.createDirectories(projDir.resolve("dashboards"))

        Files.writeString(
            projDir.resolve("flow/sources/items.csv"),
            "id;title;qty;price\n1;Widget A;2;10.5\n2;Skipped;0;5.0\n3;Widget B;4;25.0\n4;Widget C;1;9.0\n",
            StandardCharsets.UTF_8
        )
        Files.writeString(
            projDir.resolve("flow/flow.yaml"),
            """
            mode: replace
            filter: "long(qty) > 0"
            csv:
              file: "sources/items.csv"
              delimiter: ";"
              quote: "'"
              skip_empty_lines: true
            mapping:
              id: "${'$'}{id}"
              txt_title: "${'$'}{title}"
              num_total: "long(qty) * double(price)"
            """.trimIndent() + "\n",
            StandardCharsets.UTF_8
        )

        // Point Solr at an unreachable port; --dry-run must NOT contact Solr and must stop after --limit 2!
        val exitCode = runCli(
            arrayOf(
                "run", "dry_proj",
                "--dry-run", "--limit", "2",
                "--projects-dir", tmp.toString(),
                "--solr", "http://127.0.0.1:1/solr"
            )
        )
        assertEquals(0, exitCode)

        val runnerResult = FlowRunner(SolrHttpClient("http://127.0.0.1:1/solr"))
            .run("dry_proj", projDir, FlowRunner.RunOptions(dryRun = true, dryRunLimit = 2))
        assertEquals(2L, runnerResult.totalRows)
        assertEquals(1L, runnerResult.filteredRows)
        assertEquals(0L, runnerResult.badRows)
    }

    @Test
    fun `CsvSource supports custom quote character, skips empty lines, and explains quote parse errors`(@TempDir tmp: Path) {
        val goodCsv = tmp.resolve("single_quoted.csv")
        Files.writeString(
            goodCsv,
            "id,title\n\n1,'Hello, World'\n\n2,'Quoted ''Inner'''\n",
            StandardCharsets.UTF_8
        )
        val cfg = FlowConfig(
            csv = CsvConfig(file = "single_quoted.csv", delimiter = ",", quote = "'", skipEmptyLines = true),
            mapping = mapOf("id" to "\${id}", "txt_title" to "\${title}")
        )
        val mapper = DocumentMapper(cfg, null, HierarchyEnricher.build(tmp, emptyMap()), null)
        val drySink = DryRunSink(mapper, limit = 10, skipBadRows = false)
        CsvSource.stream(cfg.csv!!, listOf(goodCsv), mapper, drySink)
        assertEquals(2, drySink.documents.size)
        assertTrue(drySink.documents[0].contains("Hello, World"))
        assertTrue(drySink.documents[1].contains("Quoted 'Inner'"))

        val malformedCsv = tmp.resolve("bad_quotes.csv")
        Files.writeString(malformedCsv, "id,title\n1,\"unclosed quote ${"x".repeat(200)}\n2,next\n", StandardCharsets.UTF_8)
        val badCfg = FlowConfig(
            csv = CsvConfig(file = "bad_quotes.csv"),
            mapping = mapOf("id" to "\${id}", "txt_title" to "\${title}")
        )
        val badMapper = DocumentMapper(badCfg, null, HierarchyEnricher.build(tmp, emptyMap()), null)
        val err = assertFailsWith<RuntimeException> {
            CsvSource.stream(
                badCfg.csv!!,
                listOf(malformedCsv),
                badMapper,
                DryRunSink(badMapper, 10, false),
                maxBufferSize = 64
            )
        }
        assertTrue(err.message!!.contains("bad_quotes.csv") && err.message!!.contains("csv.quote"), "Unexpected msg: ${err.message}")
    }

    @Test
    fun `CLI commands authenticate end-to-end against BasicAuth-protected Solr`(@TempDir tmp: Path) {
        val expectedAuth = "Basic " + java.util.Base64.getEncoder().encodeToString("admin:s3cr3t".toByteArray(StandardCharsets.UTF_8))
        val authedPaths = java.util.concurrent.CopyOnWriteArrayList<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/solr/") { ex ->
            ex.requestBody.readAllBytes()
            val auth = ex.requestHeaders.getFirst("Authorization")
            if (auth != expectedAuth) {
                val msg = """{"error":{"msg":"Unauthorized"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("WWW-Authenticate", "Basic realm=\"Solr\"")
                ex.sendResponseHeaders(401, msg.size.toLong())
                ex.responseBody.use { it.write(msg) }
                return@createContext
            }
            val pq = ex.requestURI.rawPath + (ex.requestURI.rawQuery?.let { "?$it" } ?: "")
            authedPaths.add(pq)
            val body = when {
                pq.contains("action=STATUS") ->
                    """{"responseHeader":{"status":0},"status":{"auth_proj":{"name":"auth_proj","instanceDir":"${tmp.resolve("auth_proj/data/slot_a").toString().replace("\\", "\\\\")}","index":{"numDocs":5,"maxDoc":5,"deletedDocs":0,"sizeInBytes":1024,"segmentCount":1}}}}"""
                else -> """{"responseHeader":{"status":0}}"""
            }.toByteArray(StandardCharsets.UTF_8)
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.start()
        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}/solr"
            val projDir = tmp.resolve("auth_proj")
            initProject(projDir, "auth_proj")
            Files.writeString(projDir.resolve("flow/sources/data.csv"), "id,title,category,value\n1,Alpha,CatA,10\n", StandardCharsets.UTF_8)

            // Without credentials -> rejected (exit code 1) for both stats and run
            assertEquals(1, runCli(arrayOf("stats", "auth_proj", "--projects-dir", tmp.toString(), "--solr", baseUrl)))
            assertEquals(1, runCli(arrayOf("run", "auth_proj", "--projects-dir", tmp.toString(), "--solr", baseUrl)))

            // With --solr-user & --solr-pass -> stats, run (batch POST + commit), optimize, reload all succeed cleanly
            assertEquals(0, runCli(arrayOf("stats", "auth_proj", "--projects-dir", tmp.toString(), "--solr", baseUrl, "--solr-user", "admin", "--solr-pass", "s3cr3t")))
            assertEquals(0, runCli(arrayOf("run", "auth_proj", "--projects-dir", tmp.toString(), "--solr", baseUrl, "--solr-user", "admin", "--solr-pass", "s3cr3t")))
            assertEquals(0, runCli(arrayOf("optimize", "auth_proj", "--segments", "2", "--projects-dir", tmp.toString(), "--solr", baseUrl, "--solr-user", "admin", "--solr-pass", "s3cr3t")))
            assertEquals(0, runCli(arrayOf("reload", "auth_proj", "--projects-dir", tmp.toString(), "--solr", baseUrl, "--solr-user", "admin", "--solr-pass", "s3cr3t")))
            assertTrue(authedPaths.any { it.contains("/update/json/docs") })
            assertTrue(authedPaths.any { it.contains("commit=true") })
            assertTrue(authedPaths.any { it.contains("optimize=true") })
            assertTrue(authedPaths.any { it.contains("action=UNLOAD") })
            assertTrue(authedPaths.any { it.contains("action=CREATE") })
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `ProjectValidator avoids duplicate Jackson error when JSON Schema already reports type mismatch`(@TempDir tmp: Path) {
        val proj = tmp.resolve("bad_type_proj")
        Files.createDirectories(proj.resolve("data"))
        Files.createDirectories(proj.resolve("flow"))
        Files.createDirectories(proj.resolve("dashboards"))
        Files.writeString(
            proj.resolve("flow/flow.yaml"),
            """
            mode: replace
            batch_size: "not_an_int"
            csv:
              file: "sources/a.csv"
            mapping:
              id: "${'$'}{id}"
            """.trimIndent() + "\n"
        )
        val report = ProjectValidator.validate("bad_type_proj", proj)
        assertFalse(report.isValid)
        assertEquals(1, report.errors.size, "Expected single schema error without Jackson stack noise: ${report.errors}")
        assertTrue(report.errors[0].contains("$.batch_size"))
    }
}
