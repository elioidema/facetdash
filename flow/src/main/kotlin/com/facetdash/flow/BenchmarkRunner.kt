package com.facetdash.flow

import java.nio.file.Files
import java.nio.file.Path
import java.time.Year
import java.util.Locale
import kotlin.math.ceil

class BenchmarkRunner(private val solr: SolrHttpClient) {

    data class BenchCase(val name: String, val jsonQuery: String)

    fun run(projectName: String, projectDir: Path, iterations: Int = 25) {
        println("== Running Faceted Analytics Benchmark on '$projectName' ($iterations warm iterations/query) ==")

        val coreInfo = runCatching { solr.getCoreInfo(projectName) }.getOrNull()
        val activeDir = detectActiveCoreDir(projectDir.resolve("data"))
        val indexDir = activeDir?.resolve("index")
        val diskBytes: Long? = when {
            indexDir != null && Files.isDirectory(indexDir) -> Files.walk(indexDir).use { s ->
                s.filter { Files.isRegularFile(it) }.mapToLong { Files.size(it) }.sum()
            }
            coreInfo != null && coreInfo.sizeInBytes > 0 -> coreInfo.sizeInBytes
            else -> null
        }
        if (diskBytes != null) {
            val dirLabel = activeDir?.let { projectDir.relativize(it.resolve("index")).toString().replace('\\', '/') } ?: "Solr"
            println(String.format(Locale.US, "   Index size on disk (%s): %.1f MB (%.2f GB)", dirLabel, diskBytes / 1_048_576.0, diskBytes / 1_073_741_824.0))
        }

        val indexedFields = solr.listIndexedFields(projectName)
        val cases = buildBenchCases(indexedFields)

        println()
        println(String.format(Locale.US, "%-75s | %8s | %8s | %8s | %8s | %10s", "Query", "Cold ms", "p50 ms", "p95 ms", "QTime50", "Hits"))
        println("-".repeat(132))

        for (c in cases) {
            val (coldNode, coldMs) = solr.query(projectName, c.jsonQuery)
            val hits = coldNode.path("response").path("numFound").asLong()
            val times = DoubleArray(iterations)
            val qTimes = LongArray(iterations)
            for (i in 0 until iterations) {
                val (node, ms) = solr.query(projectName, c.jsonQuery)
                times[i] = ms
                qTimes[i] = node.path("responseHeader").path("QTime").asLong()
            }
            times.sort()
            qTimes.sort()
            val p50 = percentile(times, 50.0)
            val p95 = percentile(times, 95.0)
            val q50 = qTimes[qTimes.size / 2]
            println(String.format(Locale.US, "%-75s | %8.1f | %8.1f | %8.1f | %6dms | %,10d", c.name, coldMs, p50, p95, q50, hits))
        }
        println()
    }

    internal fun buildBenchCases(indexedFields: Set<String>): List<BenchCase> {
        val isRetailSchema = indexedFields.isEmpty() ||
            (setOf("num_revenue", "num_price", "dim_brand", "hier_category").all { it in indexedFields })
        if (isRetailSchema) {
            return buildRetailCases()
        }

        val dims = indexedFields.filter { it.startsWith("dim_") }.sorted()
        val nums = indexedFields.filter { it.startsWith("num_") || it.startsWith("int_") }.sorted()
        val dates = indexedFields.filter { it.startsWith("dt_") }.sorted()
        val hiers = indexedFields.filter { it.startsWith("hier_") }.sorted()
        val txts = indexedFields.filter { it.startsWith("txt_") }.sorted()
        val hasRollup = "rollup_id" in indexedFields

        val primaryNum = nums.firstOrNull()
        val primaryDim = dims.firstOrNull()
        val secondaryDim = dims.getOrNull(1)
        val primaryHier = hiers.firstOrNull()
        val primaryDate = dates.firstOrNull()
        val qf = (txts.take(3).map { "$it^2" } + "_text_").joinToString(" ")
        val year = Year.now().value

        val q1Facets = mutableListOf<String>()
        if (primaryNum != null) {
            q1Facets.add(""""total_metric": "sum($primaryNum)"""")
            q1Facets.add(""""avg_metric": "avg($primaryNum)"""")
        }
        if (primaryDim != null) {
            q1Facets.add(""""unique_primary": "hll($primaryDim)"""")
            val sub = if (primaryNum != null) """, "sort": "m desc", "facet": { "m": "sum($primaryNum)" }""" else ""
            q1Facets.add(""""$primaryDim": { "type": "terms", "field": "$primaryDim", "limit": 15, "mincount": 1$sub }""")
        }
        if (secondaryDim != null) {
            q1Facets.add(""""$secondaryDim": { "type": "terms", "field": "$secondaryDim", "limit": 10, "mincount": 1 }""")
        }
        if (primaryHier != null) {
            q1Facets.add(""""$primaryHier": { "type": "terms", "field": "$primaryHier", "prefix": "0/", "limit": 20, "mincount": 1 }""")
        }

        val cases = mutableListOf(
            BenchCase(
                "Q1: Global KPIs + Top Facets on full dataset",
                """{"query":"*:*","limit":25,"facet":{${q1Facets.joinToString(",")}}}"""
            )
        )

        if (primaryDate != null) {
            val sub = if (primaryNum != null) """, "facet": { "m": "sum($primaryNum)" }""" else ""
            cases.add(
                BenchCase(
                    "Q2: Date Histogram (+1MONTH) on $primaryDate",
                    """{"query":"*:*","limit":25,"facet":{"hist":{"type":"range","field":"$primaryDate","start":"${year - 2}-01-01T00:00:00Z","end":"${year + 1}-01-01T00:00:00Z","gap":"+1MONTH","mincount":1$sub}}}"""
                )
            )
        }

        cases.add(
            BenchCase(
                "Q3: Full-text edismax search across indexed text fields",
                """{"query":"a*","params":{"defType":"edismax","qf":"$qf"},"limit":25,"facet":{${q1Facets.take(3).joinToString(",")}}}"""
            )
        )

        if (hasRollup && primaryNum != null) {
            cases.add(
                BenchCase(
                    "Q4: Heavy (P95 Percentile + Rollup Collapse + Facets)",
                    """{"query":"*:*","params":{"fq":["{!collapse field=rollup_id sort='$primaryNum desc'}"]},"limit":25,"facet":{"p95":"percentile($primaryNum, 95)"${if (primaryDim != null) ""","$primaryDim":{"type":"terms","field":"$primaryDim","limit":15,"mincount":1}""" else ""}}}"""
                )
            )
        }
        return cases
    }

    private fun buildRetailCases(): List<BenchCase> {
        val year = Year.now().value
        return listOf(
            BenchCase(
                "Q1: Global KPIs + 5 Facets (sum/avg/hll) on full dataset",
                """
                {
                  "query": "*:*",
                  "limit": 25,
                  "facet": {
                    "total_revenue": "sum(num_revenue)",
                    "avg_price": "avg(num_price)",
                    "total_profit": "sum(num_profit)",
                    "unique_buyers": "hll(dim_customer_id)",
                    "hier_category": {
                      "type": "terms", "field": "hier_category", "prefix": "0/", "limit": 20, "mincount": 1,
                      "sort": "rev desc",
                      "facet": { "rev": "sum(num_revenue)", "avgP": "avg(num_price)" }
                    },
                    "dim_brand": {
                      "type": "terms", "field": "dim_brand", "limit": 15, "mincount": 1,
                      "sort": "rev desc",
                      "facet": { "rev": "sum(num_revenue)", "avgP": "avg(num_price)" }
                    },
                    "dim_region": {
                      "type": "terms", "field": "dim_region", "limit": 10, "mincount": 1,
                      "sort": "rev desc",
                      "facet": { "rev": "sum(num_revenue)" }
                    },
                    "dim_channel": {
                      "type": "terms", "field": "dim_channel", "limit": 10, "mincount": 1,
                      "facet": { "rev": "sum(num_revenue)" }
                    },
                    "price_band": {
                      "type": "range", "field": "num_price", "start": 0, "end": 2500, "gap": 500,
                      "facet": { "rev": "sum(num_revenue)" }
                    }
                  }
                }
                """.trimIndent()
            ),
            BenchCase(
                "Q2: Full-text ('noise cancelling') + Multi-Select OR (excludeTags) + Metric-Sorted Facets",
                """
                {
                  "query": "noise cancelling",
                  "params": {
                    "defType": "edismax",
                    "qf": "txt_title^3 _text_",
                    "fq": [
                      "{!tag=dim_brand}dim_brand:(\"Sony\" OR \"Bose\")",
                      "{!tag=dim_region}dim_region:(\"North America\" OR \"Western Europe\")"
                    ]
                  },
                  "limit": 25,
                  "facet": {
                    "total_revenue": "sum(num_revenue)",
                    "avg_price": "avg(num_price)",
                    "unique_buyers": "hll(dim_customer_id)",
                    "dim_brand": {
                      "type": "terms", "field": "dim_brand", "limit": 15, "mincount": 1,
                      "domain": { "excludeTags": "dim_brand" },
                      "sort": "rev desc",
                      "facet": { "rev": "sum(num_revenue)" }
                    },
                    "dim_region": {
                      "type": "terms", "field": "dim_region", "limit": 10, "mincount": 1,
                      "domain": { "excludeTags": "dim_region" },
                      "sort": "rev desc",
                      "facet": { "rev": "sum(num_revenue)" }
                    },
                    "hier_category": {
                      "type": "terms", "field": "hier_category", "prefix": "0/", "limit": 20, "mincount": 1,
                      "facet": { "rev": "sum(num_revenue)" }
                    }
                  }
                }
                """.trimIndent()
            ),
            BenchCase(
                "Q3: Hierarchy Drill (1/Electronics/Audio) + Date Histogram (+1MONTH) + Facets",
                """
                {
                  "query": "*:*",
                  "params": {
                    "fq": [
                      "{!tag=hier_category}hier_category:\"1/Electronics/Audio\"",
                      "{!tag=num_price}num_price:[100 TO 800]"
                    ]
                  },
                  "limit": 25,
                  "facet": {
                    "total_revenue": "sum(num_revenue)",
                    "avg_price": "avg(num_price)",
                    "hier_category": {
                      "type": "terms", "field": "hier_category", "prefix": "2/Electronics/Audio/", "limit": 20, "mincount": 1,
                      "facet": { "rev": "sum(num_revenue)" }
                    },
                    "monthly_rev": {
                      "type": "range", "field": "dt_order_date",
                      "start": "${year - 2}-01-01T00:00:00Z", "end": "${year + 1}-01-01T00:00:00Z", "gap": "+1MONTH",
                      "facet": { "rev": "sum(num_revenue)", "avgP": "avg(num_price)" }
                    },
                    "dim_brand": {
                      "type": "terms", "field": "dim_brand", "limit": 15, "mincount": 1,
                      "sort": "rev desc",
                      "facet": { "rev": "sum(num_revenue)" }
                    }
                  }
                }
                """.trimIndent()
            ),
            BenchCase(
                "Q4: Heavy (Search + P95 Percentile + Product Rollup Collapse + Facets)",
                """
                {
                  "query": "wireless",
                  "params": {
                    "defType": "edismax",
                    "qf": "txt_title^3 _text_",
                    "fq": [
                      "{!collapse field=rollup_id sort='num_revenue desc'}"
                    ]
                  },
                  "limit": 25,
                  "facet": {
                    "total_revenue": "sum(num_revenue)",
                    "p95_price": "percentile(num_price, 95)",
                    "unique_buyers": "hll(dim_customer_id)",
                    "dim_brand": {
                      "type": "terms", "field": "dim_brand", "limit": 15, "mincount": 1,
                      "sort": "rev desc",
                      "facet": { "rev": "sum(num_revenue)" }
                    }
                  }
                }
                """.trimIndent()
            )
        )
    }

    private fun percentile(sorted: DoubleArray, p: Double): Double {
        if (sorted.isEmpty()) return 0.0
        val idx = (ceil(p / 100.0 * sorted.size).toInt() - 1).coerceIn(0, sorted.lastIndex)
        return sorted[idx]
    }
}
