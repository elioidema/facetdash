package com.facetdash.flow

import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import java.nio.file.Files
import java.nio.file.Paths
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Live integration test verifying exact mathematical accuracy of Solr JSON Facet analytics
 * (multi-select OR excludeTags, hierarchy drill-down, sum/avg/min/max/ratios, rollup collapse)
 * AND zero-downtime atomic core SWAP (slot_a <-> slot_b) against a running local Solr server.
 *
 * Automatically skipped if local Solr is not running on http://localhost:8080/solr.
 */
class SolrAccuracyIntegrationTest {

    @Test
    fun `verifies exact faceted analytics ground truth and zero-downtime atomic SWAP`() {
        val solrUrl = System.getenv("FACETDASH_SOLR_URL") ?: "http://localhost:8080/solr"
        val solr = SolrHttpClient(solrUrl)
        assumeTrue(solr.isAlive(), "Skipping live Solr integration test: Solr not reachable at $solrUrl")

        // Create temporary project under the live engine's projects/ folder so security.policy grants access
        val projectsRoot = Paths.get("../build/dist/facetdash/projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(projectsRoot), "Skipping live test: dist projects folder not found at $projectsRoot")

        val coreName = "_test_accuracy_phase1"
        val projectDir = projectsRoot.resolve(coreName)

        try {
            // Clean any leftover state
            if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true)
            if (Files.exists(projectDir)) projectDir.toFile().deleteRecursively()

            val flowDir = projectDir.resolve("flow")
            val sourcesDir = flowDir.resolve("sources")
            Files.createDirectories(sourcesDir)
            Files.createDirectories(projectDir.resolve("dashboards"))

            // Multi-file CSV input (part1 + part2) including a cancelled row (qty=0) filtered out by flow.yaml
            Files.writeString(
                sourcesDir.resolve("part1.csv"),
                """
                order_id,product_id,brand,cat,subcat,seg,price,qty,profit,order_date
                1,SKU-A,Sony,Electronics,Audio,Headphones,200.0,2,120.0,2026-01-10
                2,SKU-A,Sony,Electronics,Audio,Headphones,200.0,1,60.0,2026-01-15
                3,SKU-B,Bose,Electronics,Audio,Speakers,300.0,1,90.0,2026-02-05
                4,SKU-C,Bose,Electronics,Audio,Headphones,100.0,0,0.0,2026-02-10
                """.trimIndent() + "\n"
            )
            Files.writeString(
                sourcesDir.resolve("part2.csv"),
                """
                order_id,product_id,brand,cat,subcat,seg,price,qty,profit,order_date
                5,SKU-D,Dyson,Home,Cleaning,Vacuums,500.0,2,350.0,2026-02-20
                """.trimIndent() + "\n"
            )

            // Compiled Java RowTransform adding dim_margin_band
            Files.writeString(
                flowDir.resolve("MarginTransform.java"),
                """
                import com.facetdash.flow.RowTransform;
                import java.util.Map;

                public class MarginTransform implements RowTransform {
                    @Override
                    public boolean transform(Map<String, Object> doc) {
                        double rev = ((Number) doc.get("num_revenue")).doubleValue();
                        double prof = ((Number) doc.get("num_profit")).doubleValue();
                        doc.put("dim_margin_band", (rev > 0 && (prof / rev) >= 0.32) ? "High" : "Normal");
                        return true;
                    }
                }
                """.trimIndent()
            )

            Files.writeString(
                flowDir.resolve("flow.yaml"),
                """
                mode: swap
                batch_size: 100
                threads: 2
                filter: "long(qty) > 0"
                csv:
                  file: "sources/*.csv"
                  transform_script: "MarginTransform.java"
                mapping:
                  id: "${'$'}{order_id}"
                  rollup_id: "${'$'}{product_id}"
                  dim_brand: "${'$'}{brand}"
                  hier_category: "hierarchy(cat, subcat, seg)"
                  num_price: "double(price)"
                  int_qty: "long(qty)"
                  num_revenue: "double(price) * long(qty)"
                  num_profit: "double(profit)"
                  dt_order_date: "isoDate(order_date, 'yyyy-MM-dd')"
                """.trimIndent() + "\n"
            )

            // 1. First load -> creates slot_a
            val res1 = FlowRunner(solr).run(coreName, projectDir)
            assertEquals(4L, res1.totalRows)
            assertEquals(1L, res1.filteredRows)
            assertEquals(2, res1.filesProcessed)
            assertFalse(res1.swapped)
            assertEquals("slot_a", solr.getCoreInfo(coreName)!!.instanceDir.fileName.toString())

            // Ground truth on the 4 valid rows:
            //   Row 1: Sony  | Audio/Headphones | price=200, rev=400, profit=120 (30% -> Normal)
            //   Row 2: Sony  | Audio/Headphones | price=200, rev=200, profit=60  (30% -> Normal)
            //   Row 3: Bose  | Audio/Speakers   | price=300, rev=300, profit=90  (30% -> Normal)
            //   Row 5: Dyson | Cleaning/Vacuums | price=500, rev=1000, profit=350 (35% -> High)
            // Total rev = 1900.0, avg price = (200+200+300+500)/4 = 300.0, total profit = 620.0
            val (q1, _) = solr.query(
                coreName,
                """
                {
                  "query": "*:*",
                  "limit": 0,
                  "params": { "fq": ["{!tag=dim_brand}dim_brand:(\"Sony\")"] },
                  "facet": {
                    "rev": "sum(num_revenue)",
                    "avgP": "avg(num_price)",
                    "minP": "min(num_price)",
                    "maxP": "max(num_price)",
                    "prof": "sum(num_profit)",
                    "brands_or": {
                      "type": "terms", "field": "dim_brand", "domain": { "excludeTags": "dim_brand" },
                      "sort": "r desc", "facet": { "r": "sum(num_revenue)" }
                    },
                    "margin_bands": {
                      "type": "terms", "field": "dim_margin_band", "domain": { "excludeTags": "dim_brand" }
                    }
                  }
                }
                """.trimIndent()
            )
            assertEquals(2L, q1.path("response").path("numFound").asLong())
            assertClose(600.0, q1.path("facets").path("rev").asDouble())
            assertClose(200.0, q1.path("facets").path("avgP").asDouble())
            assertClose(180.0, q1.path("facets").path("prof").asDouble())

            // Multi-select OR must still return all 3 brands with exact revenues: Dyson=1000, Sony=600, Bose=300
            val brandBuckets = q1.path("facets").path("brands_or").path("buckets")
            assertEquals(3, brandBuckets.size())
            assertEquals("Dyson", brandBuckets[0].path("val").asText())
            assertClose(1000.0, brandBuckets[0].path("r").asDouble())
            assertEquals("Sony", brandBuckets[1].path("val").asText())
            assertClose(600.0, brandBuckets[1].path("r").asDouble())
            assertEquals("Bose", brandBuckets[2].path("val").asText())
            assertClose(300.0, brandBuckets[2].path("r").asDouble())

            // Verify RowTransform computed dim_margin_band (3 Normal, 1 High)
            val marginBuckets = q1.path("facets").path("margin_bands").path("buckets")
            val marginMap = marginBuckets.associate { it.path("val").asText() to it.path("count").asLong() }
            assertEquals(mapOf("Normal" to 3L, "High" to 1L), marginMap)

            // Verify Product Rollup Collapse (4 rows across 3 distinct SKUs -> 3 rolled-up entities)
            val (qRollup, _) = solr.query(
                coreName,
                """{"query":"*:*","limit":0,"params":{"fq":["{!collapse field=rollup_id sort='num_revenue desc'}"]}}"""
            )
            assertEquals(3L, qRollup.path("response").path("numFound").asLong())

            // 2. Second load with updated CSV -> verifies zero-downtime atomic SWAP (slot_a -> slot_b)!
            Files.writeString(
                sourcesDir.resolve("part2.csv"),
                """
                order_id,product_id,brand,cat,subcat,seg,price,qty,profit,order_date
                5,SKU-D,Dyson,Home,Cleaning,Vacuums,600.0,2,400.0,2026-02-20
                """.trimIndent() + "\n"
            )
            val res2 = FlowRunner(solr).run(coreName, projectDir)
            assertTrue(res2.swapped, "Second run in mode: swap should perform atomic core SWAP")
            assertEquals("slot_b", solr.getCoreInfo(coreName)!!.instanceDir.fileName.toString())
            assertFalse(Files.exists(projectDir.resolve("data/slot_a")), "Old slot_a should be unloaded and deleted")

            val (qAfterSwap, _) = solr.query(
                coreName,
                """{"query":"*:*","limit":0,"facet":{"rev":"sum(num_revenue)"}}"""
            )
            // Updated total rev: 400 + 200 + 300 + 1200 = 2100.0
            assertClose(2100.0, qAfterSwap.path("facets").path("rev").asDouble())
        } finally {
            runCatching { if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true) }
            runCatching { if (solr.coreExists("${coreName}__staging")) solr.unloadCore("${coreName}__staging", deleteData = true) }
            runCatching { projectDir.toFile().deleteRecursively() }
        }
    }

    private fun assertClose(expected: Double, actual: Double, eps: Double = 0.001) {
        assertTrue(abs(expected - actual) <= eps, "Expected $expected (+/- $eps) but got $actual")
    }
}
