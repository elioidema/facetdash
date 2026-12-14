package com.facetdash.flow

import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.sql.DriverManager
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class JdbcIngestionTest {

    @Test
    fun `interpolates environment variables with defaults`() {
        assertEquals("fallback_user", EnvInterpolator.resolve("\${env:NONEXISTENT_FACETDASH_VAR:-fallback_user}"))
        assertEquals("jdbc:h2:mem:test", EnvInterpolator.resolve("jdbc:h2:mem:\${env:NONEXISTENT_DB:-test}"))
    }

    @Test
    fun `validates jdbc flow configuration and rejects dual sources`(@TempDir tmp: Path) {
        val proj = tmp.resolve("sql_proj")
        Files.createDirectories(proj.resolve("data/slot_a"))
        Files.createDirectories(proj.resolve("flow"))
        Files.createDirectories(proj.resolve("dashboards"))

        Files.writeString(
            proj.resolve("flow/flow.yaml"),
            """
            mode: swap
            jdbc:
              url: "jdbc:h2:mem:demo"
              user: "${'$'}{env:DB_USER:-sa}"
              query: "SELECT id, title, amount FROM orders"
              fetch_size: 1000
            mapping:
              id: "${'$'}{id}"
              txt_title: "${'$'}{title}"
              num_revenue: "double(amount)"
            """.trimIndent()
        )
        Files.writeString(proj.resolve("dashboards/main.yaml"), "id: main\ntitle: SQL Demo\n")

        val ok = ProjectValidator.validate("sql_proj", proj)
        assertTrue(ok.isValid, "Expected valid JDBC config, errors: ${ok.errors}")

        // Specifying both csv and jdbc must fail validation
        Files.writeString(
            proj.resolve("flow/flow.yaml"),
            """
            mode: swap
            csv:
              file: "sources/a.csv"
            jdbc:
              url: "jdbc:h2:mem:demo"
              query: "SELECT 1"
            mapping:
              id: "${'$'}{id}"
            """.trimIndent()
        )
        val bad = ProjectValidator.validate("sql_proj", proj)
        assertFalse(bad.isValid)
        assertTrue(bad.errors.any { it.contains("exactly one source block") })
    }

    @Test
    fun `ingests SQL JOIN query via JDBC into live Solr core with exact analytics`() {
        val solrUrl = System.getenv("FACETDASH_SOLR_URL") ?: "http://localhost:8080/solr"
        val solr = SolrHttpClient(solrUrl)
        assumeTrue(solr.isAlive(), "Skipping live JDBC->Solr test: Solr not reachable at $solrUrl")

        val projectsRoot = Paths.get("../build/dist/facetdash/projects").toAbsolutePath().normalize()
        assumeTrue(Files.isDirectory(projectsRoot), "Skipping live test: dist projects folder not found")

        val coreName = "_test_jdbc_sql"
        val projectDir = projectsRoot.resolve(coreName)
        val dbUrl = "jdbc:h2:mem:facetdash_jdbc_test;DB_CLOSE_DELAY=-1"

        try {
            // 1. Seed in-memory H2 SQL database with 2 normalized tables (products + orders)
            DriverManager.getConnection(dbUrl, "sa", "").use { conn ->
                conn.createStatement().use { st ->
                    st.execute("DROP TABLE IF EXISTS orders")
                    st.execute("DROP TABLE IF EXISTS products")
                    st.execute("CREATE TABLE products (sku VARCHAR(20) PRIMARY KEY, brand VARCHAR(50), cat VARCHAR(50), subcat VARCHAR(50), title VARCHAR(120))")
                    st.execute("CREATE TABLE orders (order_id VARCHAR(20) PRIMARY KEY, sku VARCHAR(20), region VARCHAR(50), unit_price DOUBLE, qty INT, order_date DATE)")

                    st.execute("INSERT INTO products VALUES ('SKU-1', 'Sony', 'Electronics', 'Audio', 'Sony Studio Headphones')")
                    st.execute("INSERT INTO products VALUES ('SKU-2', 'Dyson', 'Home', 'Cleaning', 'Dyson Cordless Vacuum')")

                    st.execute("INSERT INTO orders VALUES ('O-1', 'SKU-1', 'Europe', 250.0, 2, DATE '2026-03-01')")
                    st.execute("INSERT INTO orders VALUES ('O-2', 'SKU-1', 'North America', 250.0, 1, DATE '2026-03-05')")
                    st.execute("INSERT INTO orders VALUES ('O-3', 'SKU-2', 'Europe', 600.0, 2, DATE '2026-03-10')")
                    st.execute("INSERT INTO orders VALUES ('O-4', 'SKU-2', 'Europe', 600.0, 0, DATE '2026-03-12')") // filtered out (qty=0)
                }
            }

            if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true)
            if (Files.exists(projectDir)) projectDir.toFile().deleteRecursively()

            val flowDir = projectDir.resolve("flow")
            Files.createDirectories(flowDir)
            Files.createDirectories(projectDir.resolve("dashboards"))

            Files.writeString(
                flowDir.resolve("flow.yaml"),
                """
                mode: swap
                batch_size: 100
                threads: 2
                filter: "long(qty) > 0"
                jdbc:
                  url: "$dbUrl"
                  user: "${'$'}{env:TEST_DB_USER:-sa}"
                  password: ""
                  fetch_size: 50
                  query: |
                    SELECT o.order_id, o.sku, p.brand, p.cat, p.subcat, p.title,
                           o.region, o.unit_price, o.qty, o.order_date
                    FROM orders o
                    JOIN products p ON o.sku = p.sku
                mapping:
                  id: "${'$'}{order_id}"
                  rollup_id: "${'$'}{sku}"
                  dim_brand: "${'$'}{brand}"
                  dim_region: "${'$'}{region}"
                  hier_category: "hierarchy(cat, subcat)"
                  txt_title: "${'$'}{title}"
                  num_price: "double(unit_price)"
                  int_qty: "long(qty)"
                  num_revenue: "double(unit_price) * long(qty)"
                  dt_order_date: "isoDate(order_date, 'yyyy-MM-dd')"
                """.trimIndent() + "\n"
            )

            // 2. Run JDBC ingestion into Solr
            val result = FlowRunner(solr).run(coreName, projectDir)
            assertEquals(3L, result.totalRows)
            assertEquals(1L, result.filteredRows)

            // 3. Verify Solr JSON Facet analytics match SQL ground truth:
            //    Sony: 500 + 250 = 750; Dyson: 1200; Total = 1950
            val (q, _) = solr.query(
                coreName,
                """
                {
                  "query": "*:*",
                  "limit": 0,
                  "facet": {
                    "rev": "sum(num_revenue)",
                    "brands": {
                      "type": "terms", "field": "dim_brand", "sort": "r desc",
                      "facet": { "r": "sum(num_revenue)" }
                    },
                    "hier": {
                      "type": "terms", "field": "hier_category", "prefix": "1/",
                      "facet": { "r": "sum(num_revenue)" }
                    }
                  }
                }
                """.trimIndent()
            )
            assertEquals(3L, q.path("response").path("numFound").asLong())
            assertTrue(abs(1950.0 - q.path("facets").path("rev").asDouble()) < 0.001)

            val brands = q.path("facets").path("brands").path("buckets")
            assertEquals("Dyson", brands[0].path("val").asText())
            assertTrue(abs(1200.0 - brands[0].path("r").asDouble()) < 0.001)
            assertEquals("Sony", brands[1].path("val").asText())
            assertTrue(abs(750.0 - brands[1].path("r").asDouble()) < 0.001)
        } finally {
            runCatching { if (solr.coreExists(coreName)) solr.unloadCore(coreName, deleteData = true) }
            runCatching { projectDir.toFile().deleteRecursively() }
        }
    }
}
