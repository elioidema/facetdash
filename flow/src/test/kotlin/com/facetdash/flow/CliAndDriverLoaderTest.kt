package com.facetdash.flow

import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.io.ByteArrayInputStream
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.util.jar.JarEntry
import java.util.jar.JarOutputStream
import javax.tools.ToolProvider
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class CliAndDriverLoaderTest {

    @Test
    fun `runCli handles help, empty args, unknown command, init, validate, and generate options`(@TempDir tmp: Path) {
        val projectsDir = tmp.resolve("projects")
        Files.createDirectories(projectsDir)
        val pFlag = "--projects-dir=$projectsDir"

        // Help & error dispatch
        assertEquals(1, runCli(emptyArray()))
        assertEquals(0, runCli(arrayOf("--help")))
        assertEquals(0, runCli(arrayOf("help")))
        assertEquals(0, runCli(arrayOf("run", "-h")))
        assertEquals(1, runCli(arrayOf("nonexistent_cmd")))
        assertEquals(1, runCli(arrayOf("init")))
        assertEquals(1, runCli(arrayOf("validate")))
        assertEquals(1, runCli(arrayOf("generate")))

        // init + validate happy path
        assertEquals(0, runCli(arrayOf("init", "cli_demo", pFlag)))
        val projDir = projectsDir.resolve("cli_demo")
        assertTrue(Files.isRegularFile(projDir.resolve("flow/flow.yaml")))
        assertTrue(Files.isRegularFile(projDir.resolve("dashboards/overview.yaml")))
        assertEquals(0, runCli(arrayOf("validate", "cli_demo", "--projects-dir", projectsDir.toString())))

        // validate failure path (corrupt mode)
        Files.writeString(projDir.resolve("flow/flow.yaml"), "mode: bogus\nmapping: {}\n", StandardCharsets.UTF_8)
        assertEquals(1, runCli(arrayOf("validate", "cli_demo", pFlag)))

        // generate validation errors
        assertEquals(1, runCli(arrayOf("generate", "bad_ind", "--industry", "spaceship", pFlag)))
        assertEquals(1, runCli(arrayOf("generate", "bad_rows", "--rows", "0", pFlag)))
        assertEquals(1, runCli(arrayOf("generate", "bad_lang", "--language", "fr", pFlag)))

        // generate finance in Dutch + custom --output CSV
        assertEquals(
            0,
            runCli(arrayOf("generate", "fin_nl", "--industry", "finance", "--language", "nl", "--rows", "120", pFlag))
        )
        assertTrue(Files.isRegularFile(projectsDir.resolve("fin_nl/flow/actuals.yaml")))
        assertTrue(Files.isRegularFile(projectsDir.resolve("fin_nl/flow/budget.yaml")))
        assertEquals(0, runCli(arrayOf("validate", "fin_nl", "--file", "budget.yaml", pFlag)))

        val customCsv = tmp.resolve("custom_export.csv")
        assertEquals(
            0,
            runCli(arrayOf("generate", "ignored", "--industry", "website", "--rows", "15", "--output", customCsv.toString(), pFlag))
        )
        assertTrue(Files.isRegularFile(customCsv))
        assertTrue(Files.readAllLines(customCsv).size >= 16)
    }

    @Test
    fun `runCli executes stats, optimize, reload, bench, and run against mock Solr and handles offline Solr`(@TempDir tmp: Path) {
        val projectsDir = tmp.resolve("projects")
        Files.createDirectories(projectsDir)
        val pFlag = "--projects-dir=$projectsDir"

        // Unreachable Solr must exit cleanly with code 1 across all Solr-dependent commands
        val deadSolr = "http://127.0.0.1:1/solr"
        assertEquals(1, runCli(arrayOf("stats", "demo", pFlag, "--solr", deadSolr)))
        assertEquals(1, runCli(arrayOf("optimize", "demo", pFlag, "--solr", deadSolr)))
        assertEquals(1, runCli(arrayOf("run", "demo", pFlag, "--solr", deadSolr)))
        assertEquals(1, runCli(arrayOf("reload", "demo", pFlag, "--solr", deadSolr)))
        assertEquals(1, runCli(arrayOf("bench", "demo", pFlag, "--solr", deadSolr)))

        // Missing positional arg checks
        assertEquals(1, runCli(arrayOf("stats")))
        assertEquals(1, runCli(arrayOf("optimize")))
        assertEquals(1, runCli(arrayOf("run")))
        assertEquals(1, runCli(arrayOf("reload")))
        assertEquals(1, runCli(arrayOf("bench")))

        // Spin up lightweight mock Solr HTTP server
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val coreLoaded = java.util.concurrent.atomic.AtomicBoolean(true)
        server.createContext("/solr") { ex ->
            val path = ex.requestURI.path
            val query = ex.requestURI.query ?: ""
            ex.requestBody.readBytes() // drain request body
            val body = when {
                path.endsWith("/admin/cores") && query.contains("action=STATUS") -> {
                    if (coreLoaded.get()) {
                        """{"responseHeader":{"status":0},"status":{"mock_proj":{"name":"mock_proj","index":{"numDocs":42,"sizeInBytes":2097152,"segmentCount":3}}}}"""
                    } else {
                        """{"responseHeader":{"status":0},"status":{}}"""
                    }
                }
                path.endsWith("/admin/cores") && query.contains("action=UNLOAD") -> {
                    coreLoaded.set(false)
                    """{"responseHeader":{"status":0}}"""
                }
                path.endsWith("/admin/cores") && query.contains("action=CREATE") -> {
                    coreLoaded.set(true)
                    """{"responseHeader":{"status":0}}"""
                }
                path.endsWith("/query") -> {
                    """{"responseHeader":{"status":0,"QTime":2},"response":{"numFound":42,"docs":[]},"facets":{"count":42}}"""
                }
                else -> """{"responseHeader":{"status":0}}"""
            }
            val bytes = body.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        val mockSolrUrl = "http://127.0.0.1:${server.address.port}/solr"

        try {
            assertEquals(0, runCli(arrayOf("init", "mock_proj", pFlag)))
            val projDir = projectsDir.resolve("mock_proj")
            Files.writeString(
                projDir.resolve("flow/flow.yaml"),
                """
                mode: upsert
                jsonl:
                  file: "-"
                mapping:
                  id: "${'$'}{id}"
                  txt_title: "${'$'}{title}"
                """.trimIndent() + "\n",
                StandardCharsets.UTF_8
            )

            // stats, optimize, reload, bench
            assertEquals(0, runCli(arrayOf("stats", "mock_proj", pFlag, "--solr", mockSolrUrl)))
            assertEquals(0, runCli(arrayOf("optimize", "mock_proj", "--segments", "2", pFlag, "--solr", mockSolrUrl)))
            assertEquals(0, runCli(arrayOf("reload", "mock_proj", pFlag, "--solr", mockSolrUrl)))
            assertEquals(0, runCli(arrayOf("bench", "mock_proj", "--iterations", "2", pFlag, "--solr", mockSolrUrl)))

            // optimize on missing core -> exit 1
            assertEquals(1, runCli(arrayOf("optimize", "missing_core", pFlag, "--solr", mockSolrUrl)))

            // run with --stdin --stream --flush-ms --flush-batch --max-events
            val prevIn = System.`in`
            try {
                System.setIn(
                    ByteArrayInputStream(
                        "{\"id\":\"1\",\"title\":\"Alpha\"}\n{\"id\":\"2\",\"title\":\"Beta\"}\n".toByteArray(StandardCharsets.UTF_8)
                    )
                )
                assertEquals(
                    0,
                    runCli(
                        arrayOf(
                            "run", "mock_proj",
                            "--stdin", "--stream",
                            "--flush-ms", "200",
                            "--flush-batch", "10",
                            "--max-events", "2",
                            pFlag, "--solr", mockSolrUrl
                        )
                    )
                )
            } finally {
                System.setIn(prevIn)
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `JdbcDriverLoader dynamically loads external driver JARs via ServiceLoader and explicit driver class`(@TempDir tmp: Path) {
        val flowDir = tmp.resolve("jdbc_proj/flow")
        val driversDir = flowDir.resolve("drivers")
        Files.createDirectories(driversDir)

        val driverJar = buildFakeJdbcDriverJar(driversDir.resolve("fake-driver.jar"), tmp.resolve("javac_work"))

        // 1. collectDriverJars discovers drivers/*.jar and explicit driver_jar, and rejects missing driver_jar
        val collected = JdbcDriverLoader.collectDriverJars(flowDir, "drivers/fake-driver.jar")
        assertTrue(collected.contains(driverJar.toAbsolutePath().normalize()))
        assertFailsWith<IllegalArgumentException> {
            JdbcDriverLoader.collectDriverJars(flowDir, "drivers/does-not-exist.jar")
        }

        // 2. External JAR loaded via ServiceLoader (no explicit driver class)
        JdbcDriverLoader.openConnection(
            flowDir,
            JdbcConfig(url = "jdbc:fake:\${flow_dir}/db", query = "SELECT 1", user = "demo", password = "secret")
        ).use { opened ->
            assertNotNull(opened.classLoader, "Expected URLClassLoader for external driver JAR")
            assertNotNull(opened.connection)
        }

        // 3. External JAR loaded via explicit driver class name
        JdbcDriverLoader.openConnection(
            flowDir,
            JdbcConfig(
                url = "jdbc:fake:explicit",
                query = "SELECT 1",
                driver = "com.facetdash.test.FakeJdbcDriver",
                driverJar = "drivers/fake-driver.jar"
            )
        ).use { opened ->
            assertNotNull(opened.classLoader)
            assertNotNull(opened.connection)
        }

        // 4. External JAR explicit driver rejects unknown URL -> clear error & cleans up classloader
        assertFailsWith<RuntimeException> {
            JdbcDriverLoader.openConnection(
                flowDir,
                JdbcConfig(url = "jdbc:other:nope", query = "SELECT 1", driver = "com.facetdash.test.FakeJdbcDriver")
            )
        }

        // 5. Fallback to standard JVM classpath with explicit driver class (org.h2.Driver)
        val emptyFlowDir = tmp.resolve("empty_jdbc/flow")
        Files.createDirectories(emptyFlowDir)
        JdbcDriverLoader.openConnection(
            emptyFlowDir,
            JdbcConfig(url = "jdbc:h2:mem:driver_loader_test", query = "SELECT 1", user = "sa", password = "", driver = "org.h2.Driver")
        ).use { opened ->
            assertEquals(null, opened.classLoader)
            assertTrue(!opened.connection.isClosed)
        }

        // 6. Empty URL fails cleanly
        assertFailsWith<IllegalArgumentException> {
            JdbcDriverLoader.openConnection(emptyFlowDir, JdbcConfig(url = "   ", query = "SELECT 1"))
        }

        // 7. JDBC URL credential redaction masks embedded passwords, tokens, and userinfo credentials
        assertEquals(
            "jdbc:postgresql://alice:***@db.internal:5432/sales?sslmode=require&password=***&token=***",
            JdbcDriverLoader.redactJdbcUrl(
                "jdbc:postgresql://alice:s3cr3t@db.internal:5432/sales?sslmode=require&password=topsecret&token=abc123"
            )
        )
        assertEquals(
            "jdbc:sqlserver://host:1433;databaseName=bi;pwd=***;encrypt=true",
            JdbcDriverLoader.redactJdbcUrl(
                "jdbc:sqlserver://host:1433;databaseName=bi;pwd=myPass!;encrypt=true"
            )
        )
        assertEquals(
            "jdbc:h2:file:/tmp/music_store;MODE=PostgreSQL",
            JdbcDriverLoader.redactJdbcUrl("jdbc:h2:file:/tmp/music_store;MODE=PostgreSQL")
        )
    }

    @Test
    fun `SolrHttpClient sends BasicAuth headers when configured and security_json_example binds core-status to null collection`(@TempDir tmp: Path) {
        val seenAuthHeaders = java.util.concurrent.CopyOnWriteArrayList<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/solr") { ex ->
            val auth = ex.requestHeaders.getFirst("Authorization") ?: ""
            seenAuthHeaders.add(auth)
            ex.requestBody.readBytes()
            val expected = "Basic " + java.util.Base64.getEncoder().encodeToString("admin:s3cr3t".toByteArray(StandardCharsets.UTF_8))
            if (auth != expected) {
                ex.sendResponseHeaders(401, -1)
                ex.close()
                return@createContext
            }
            val body = """{"responseHeader":{"status":0},"status":{"auth_core":{"name":"auth_core","index":{"numDocs":1,"sizeInBytes":512,"segmentCount":1}}},"response":{"numFound":1,"docs":[]}}"""
            val bytes = body.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json; charset=UTF-8")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()

        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}/solr"
            // Without credentials -> 401 -> isAlive() is false
            assertEquals(false, SolrHttpClient(baseUrl).isAlive())

            // With BasicAuth credentials -> all GET and POST endpoints succeed
            val authed = SolrHttpClient(baseUrl, "admin", "s3cr3t")
            assertTrue(authed.isAlive())
            assertNotNull(authed.getCoreInfo("auth_core"))
            authed.postJsonBatch("auth_core", "[{\"id\":\"1\"}]".toByteArray(StandardCharsets.UTF_8))
            authed.commit("auth_core")
            authed.query("auth_core", "{\"query\":\"*:*\"}")

            // CLI --solr-user / --solr-pass wiring
            val projectsDir = tmp.resolve("projects")
            Files.createDirectories(projectsDir)
            assertEquals(0, runCli(arrayOf("init", "auth_core", "--projects-dir=$projectsDir")))
            assertEquals(
                0,
                runCli(arrayOf("stats", "auth_core", "--projects-dir=$projectsDir", "--solr", baseUrl, "--solr-user", "admin", "--solr-pass", "s3cr3t"))
            )
            assertTrue(seenAuthHeaders.any { it.startsWith("Basic ") })
        } finally {
            server.stop(0)
        }

        // Verify shipped security.json.example sets "collection": null on core-status for Solr 9.11
        val secFile = java.nio.file.Paths.get("../solr-config/runtime/security.json.example").toAbsolutePath().normalize()
        if (Files.isRegularFile(secFile)) {
            val tree = com.fasterxml.jackson.databind.ObjectMapper().readTree(Files.readString(secFile, StandardCharsets.UTF_8))
            val perms = tree.path("authorization").path("permissions")
            val coreStatus = perms.firstOrNull { it.path("name").asText() == "core-status" }
            assertNotNull(coreStatus, "security.json.example should define core-status permission")
            assertTrue(coreStatus.has("collection") && coreStatus.get("collection").isNull, "core-status must explicitly set \"collection\": null for Solr 9.11")
        }
    }

    private fun buildFakeJdbcDriverJar(jarPath: Path, workDir: Path): Path {
        val srcDir = workDir.resolve("src/com/facetdash/test")
        val classesDir = workDir.resolve("classes")
        Files.createDirectories(srcDir)
        Files.createDirectories(classesDir)

        val javaSrc = srcDir.resolve("FakeJdbcDriver.java")
        Files.writeString(
            javaSrc,
            """
            package com.facetdash.test;

            import java.lang.reflect.Proxy;
            import java.sql.*;
            import java.util.Properties;
            import java.util.logging.Logger;

            public class FakeJdbcDriver implements Driver {
                @Override
                public Connection connect(String url, Properties info) {
                    if (!acceptsURL(url)) return null;
                    return (Connection) Proxy.newProxyInstance(
                        Connection.class.getClassLoader(),
                        new Class<?>[]{Connection.class},
                        (proxy, method, args) -> {
                            if ("close".equals(method.getName())) return null;
                            if ("isClosed".equals(method.getName())) return false;
                            return null;
                        }
                    );
                }
                @Override public boolean acceptsURL(String url) { return url != null && url.startsWith("jdbc:fake:"); }
                @Override public DriverPropertyInfo[] getPropertyInfo(String url, Properties info) { return new DriverPropertyInfo[0]; }
                @Override public int getMajorVersion() { return 1; }
                @Override public int getMinorVersion() { return 0; }
                @Override public boolean jdbcCompliant() { return false; }
                @Override public Logger getParentLogger() { return Logger.getGlobal(); }
            }
            """.trimIndent(),
            StandardCharsets.UTF_8
        )

        val compiler = ToolProvider.getSystemJavaCompiler()
            ?: error("JDK javac not available")
        val rc = compiler.run(null, null, null, "-d", classesDir.toString(), javaSrc.toString())
        assertEquals(0, rc, "FakeJdbcDriver.java should compile cleanly")

        JarOutputStream(Files.newOutputStream(jarPath)).use { jos ->
            val classBytes = Files.readAllBytes(classesDir.resolve("com/facetdash/test/FakeJdbcDriver.class"))
            jos.putNextEntry(JarEntry("com/facetdash/test/FakeJdbcDriver.class"))
            jos.write(classBytes)
            jos.closeEntry()

            jos.putNextEntry(JarEntry("META-INF/services/java.sql.Driver"))
            jos.write("com.facetdash.test.FakeJdbcDriver\n".toByteArray(StandardCharsets.UTF_8))
            jos.closeEntry()
        }
        return jarPath
    }
}
