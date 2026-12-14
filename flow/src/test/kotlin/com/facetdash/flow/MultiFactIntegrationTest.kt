package com.facetdash.flow

import com.facetdash.flow.demo.SyntheticDataGenerator
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Paths

class MultiFactIntegrationTest {

    @Test
    fun `ingests mixed-grain actuals and monthly budget with hierarchy rollups, scoped filters, countvals, and single-fact reload`() {
        val solrUrl = System.getenv("FACETDASH_SOLR_URL") ?: "http://localhost:8080/solr"
        val solr = SolrHttpClient(solrUrl)
        assumeTrue(solr.isAlive(), "Skipping live Solr integration test: Solr not running at $solrUrl")

        val projectsRoot = Paths.get("../build/dist/facetdash/projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(projectsRoot), "Skipping live Solr test: $projectsRoot does not exist")

        val coreName = "_test_multi_fact"
        val projDir = projectsRoot.resolve(coreName)
        if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true)
        if (Files.exists(projDir)) projDir.toFile().deleteRecursively()

        val flowDir = projDir.resolve("flow")
        val sourcesDir = flowDir.resolve("sources")
        Files.createDirectories(sourcesDir)
        Files.createDirectories(projDir.resolve("dashboards"))
        Files.createDirectories(projDir.resolve("data/slot_a"))

        // Lookup hierarchies
        Files.writeString(
            sourcesDir.resolve("org_hierarchy.csv"),
            """
            division,department,team
            Technology,Engineering,Platform
            Technology,Engineering,Frontend
            Commercial,Sales,Enterprise Sales
            """.trimIndent() + "\n",
            StandardCharsets.UTF_8
        )
        Files.writeString(
            sourcesDir.resolve("account_hierarchy.csv"),
            """
            account_group,account,gl_code
            Operating Expenses,Cloud & Infra,6100 AWS
            Operating Expenses,Software & SaaS,6200 GitHub
            """.trimIndent() + "\n",
            StandardCharsets.UTF_8
        )

        // Controlled actuals at DAY + TEAM + GL grain (note raw id "1" intentionally collides with budget id "1"!)
        Files.writeString(
            sourcesDir.resolve("actuals.csv"),
            """
            tx_id,posting_date,team,gl_code,entity,vendor,cost_type,description,amount
            1,2026-04-05,Platform,6100 AWS,EU BV,AWS,Invoice,AWS cluster compute,1000.00
            2,2026-04-18,Frontend,6200 GitHub,EU BV,GitHub,Invoice,GitHub Enterprise seats,400.00
            3,2026-04-22,Enterprise Sales,6200 GitHub,EU BV,HubSpot,Invoice,HubSpot CRM seats,600.00
            """.trimIndent() + "\n",
            StandardCharsets.UTF_8
        )
        // Controlled budget at MONTH + DEPARTMENT + ACCOUNT grain
        Files.writeString(
            sourcesDir.resolve("budget.csv"),
            """
            budget_id,month,department,account,entity,budget_version,owner,budget_amount
            1,2026-04,Engineering,Cloud & Infra,EU BV,FY26 Plan,VP Engineering,2000.00
            2,2026-04,Sales,Software & SaaS,EU BV,FY26 Plan,VP Sales,1000.00
            """.trimIndent() + "\n",
            StandardCharsets.UTF_8
        )

        Files.writeString(flowDir.resolve("hierarchies.yaml"), SyntheticDataGenerator.buildFinanceHierarchiesYaml(), StandardCharsets.UTF_8)
        Files.writeString(flowDir.resolve("actuals.yaml"), SyntheticDataGenerator.buildFinanceActualsFlowYaml(), StandardCharsets.UTF_8)
        Files.writeString(flowDir.resolve("budget.yaml"), SyntheticDataGenerator.buildFinanceBudgetFlowYaml(), StandardCharsets.UTF_8)

        try {
            // 1. Auto-discover & ingest BOTH fact YAML files (actuals.yaml + budget.yaml)
            val result = FlowRunner(solr).run(coreName, projDir)
            assertEquals(5L, result.totalRows)

            // 2. Unfiltered multi-fact facet by conformed `dim_department` + `dt_month` + `countvals`
            val (unfiltered, _) = solr.query(
                coreName,
                """
                {
                  "query": "*:*",
                  "limit": 0,
                  "facet": {
                    "actuals": "sum(num_actual)",
                    "budget": "sum(num_budget)",
                    "tx_cnt": "countvals(num_actual)",
                    "bud_cnt": "countvals(num_budget)",
                    "by_dept": {
                      "type": "terms",
                      "field": "dim_department",
                      "limit": 10,
                      "facet": {
                        "actuals": "sum(num_actual)",
                        "budget": "sum(num_budget)",
                        "tx_cnt": "countvals(num_actual)",
                        "bud_cnt": "countvals(num_budget)"
                      }
                    },
                    "by_month": {
                      "type": "terms",
                      "field": "dt_month",
                      "limit": 10,
                      "facet": {
                        "actuals": "sum(num_actual)",
                        "budget": "sum(num_budget)"
                      }
                    }
                  }
                }
                """.trimIndent()
            )
            assertEquals(5L, unfiltered.path("response").path("numFound").asLong())
            assertEquals(2000.0, unfiltered.path("facets").path("actuals").asDouble(), 0.01)
            assertEquals(3000.0, unfiltered.path("facets").path("budget").asDouble(), 0.01)
            assertEquals(3L, unfiltered.path("facets").path("tx_cnt").asLong())
            assertEquals(2L, unfiltered.path("facets").path("bud_cnt").asLong())

            // Both facts aligned on rolled-up dt_month = 2026-04-01T00:00:00Z!
            val monthBuckets = unfiltered.path("facets").path("by_month").path("buckets")
            assertEquals(1, monthBuckets.size())
            assertEquals(2000.0, monthBuckets[0].path("actuals").asDouble(), 0.01)
            assertEquals(3000.0, monthBuckets[0].path("budget").asDouble(), 0.01)

            // Engineering rolled up Platform (1000) + Frontend (400) = 1400 actuals vs 2000 budget!
            val engBucket = unfiltered.path("facets").path("by_dept").path("buckets")
                .first { it.path("val").asText() == "Engineering" }
            assertEquals(1400.0, engBucket.path("actuals").asDouble(), 0.01)
            assertEquals(2000.0, engBucket.path("budget").asDouble(), 0.01)
            assertEquals(2L, engBucket.path("tx_cnt").asLong())
            assertEquals(1L, engBucket.path("bud_cnt").asLong())

            // 3. Non-conformed filter: `dim_vendor:("AWS")` scoped to actuals -> narrows actuals to 1000, keeps budget at 3000!
            val (vendorScoped, _) = solr.query(
                coreName,
                """
                {
                  "query": "*:*",
                  "limit": 0,
                  "params": {
                    "fq": ["{!tag=dim_vendor}(dim_vendor:(\"AWS\") OR (*:* -dim_fact_type:(\"actuals\")))"]
                  },
                  "facet": {
                    "actuals": "sum(num_actual)",
                    "budget": "sum(num_budget)",
                    "tx_cnt": "countvals(num_actual)",
                    "bud_cnt": "countvals(num_budget)"
                  }
                }
                """.trimIndent()
            )
            assertEquals(1000.0, vendorScoped.path("facets").path("actuals").asDouble(), 0.01)
            assertEquals(3000.0, vendorScoped.path("facets").path("budget").asDouble(), 0.01)
            assertEquals(1L, vendorScoped.path("facets").path("tx_cnt").asLong())
            assertEquals(2L, vendorScoped.path("facets").path("bud_cnt").asLong())

            // 4. Deeper hierarchy drill-down (`2/Technology/Engineering/Platform`) pins budget to parent `1/Technology/Engineering` (2000, excluding Sales 1000!)
            val (hierPinned, _) = solr.query(
                coreName,
                """
                {
                  "query": "*:*",
                  "limit": 0,
                  "params": {
                    "fq": ["{!tag=hier_org}(hier_org:\"2/Technology/Engineering/Platform\" OR (dim_fact_type:(\"budget\") AND hier_org:\"1/Technology/Engineering\"))"]
                  },
                  "facet": {
                    "actuals": "sum(num_actual)",
                    "budget": "sum(num_budget)"
                  }
                }
                """.trimIndent()
            )
            assertEquals(1000.0, hierPinned.path("facets").path("actuals").asDouble(), 0.01)
            assertEquals(2000.0, hierPinned.path("facets").path("budget").asDouble(), 0.01)

            // 5. Independent single-fact reload (`--file actuals.yaml`) updates ONLY actuals while leaving budget untouched!
            Files.writeString(
                sourcesDir.resolve("actuals.csv"),
                """
                tx_id,posting_date,team,gl_code,entity,vendor,cost_type,description,amount
                1,2026-04-05,Platform,6100 AWS,EU BV,AWS,Invoice,AWS cluster compute updated,1500.00
                """.trimIndent() + "\n",
                StandardCharsets.UTF_8
            )
            val reloadRes = FlowRunner(solr).run(coreName, projDir, FlowRunner.RunOptions(configFile = "actuals.yaml"))
            assertEquals(1L, reloadRes.totalRows)

            val (afterReload, _) = solr.query(
                coreName,
                """
                {
                  "query": "*:*",
                  "limit": 0,
                  "facet": {
                    "actuals": "sum(num_actual)",
                    "budget": "sum(num_budget)",
                    "tx_cnt": "countvals(num_actual)",
                    "bud_cnt": "countvals(num_budget)"
                  }
                }
                """.trimIndent()
            )
            assertEquals(3L, afterReload.path("response").path("numFound").asLong())
            assertEquals(1500.0, afterReload.path("facets").path("actuals").asDouble(), 0.01)
            assertEquals(3000.0, afterReload.path("facets").path("budget").asDouble(), 0.01)
            assertEquals(1L, afterReload.path("facets").path("tx_cnt").asLong())
            assertEquals(2L, afterReload.path("facets").path("bud_cnt").asLong())
        } finally {
            runCatching { solr.unloadCore(coreName, deleteData = true) }
            runCatching { projDir.toFile().deleteRecursively() }
        }
    }
}
