package com.facetdash.flow

import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.net.HttpURLConnection
import java.net.ServerSocket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Live Apache Solr 9.11 integration test that boots an isolated Solr process on an ephemeral port
 * using the exact shipped `solr-config/runtime/security.json.example` template verbatim.
 *
 * Verifies the full read-only browser + authenticated CLI contract:
 *   1. Anonymous GET  /solr/admin/cores?action=STATUS&wt=json -> HTTP 200 (listProjects on startup)
 *   2. Anonymous POST /solr/<core>/query                      -> HTTP 200 (read-only Explorer UI)
 *   3. Anonymous GET  /solr/<core>/admin/luke?wt=json         -> HTTP 200 (schema field discovery)
 *   4. Anonymous POST /solr/<core>/update/json/docs           -> HTTP 401 (writes blocked)
 *   5. Anonymous GET  /solr/admin/cores?action=UNLOAD         -> HTTP 401 (admin mutations blocked)
 *   6. `flow run` without BasicAuth credentials               -> fails (exit code 1)
 *   7. `flow run`, `flow stats`, `flow optimize`, `flow reload` with `--solr-user` / `--solr-pass`
 *      -> all succeed (exit code 0) and anonymous `/query` sees the ingested documents.
 */
class SecurityBasicAuthIntegrationTest {

    @Test
    fun `live Solr with security_json_example allows anonymous read and requires BasicAuth for flow writes`(@TempDir tmp: Path) {
        val envSolrUrl = System.getenv("FACETDASH_SOLR_URL")
        val forceRun = System.getenv("FACETDASH_RUN_SECURITY_TEST")?.equals("true", ignoreCase = true) == true
        assumeTrue(
            forceRun || envSolrUrl == null || !envSolrUrl.contains("127.0.0.1:1"),
            "Skipping live Solr security.json test in offline unit mode"
        )

        val engineDir = Paths.get("../build/dist/facetdash/engine").toAbsolutePath().normalize()
        val solrBinDir = engineDir.resolve("solr/bin")
        val isWindows = System.getProperty("os.name").lowercase().contains("win")
        val solrBin = solrBinDir.resolve(if (isWindows) "solr.cmd" else "solr")
        assumeTrue(
            Files.isRegularFile(solrBin),
            "Skipping live Solr security.json test: distBundle not built at $engineDir"
        )

        val securityTemplate = Paths.get("../solr-config/runtime/security.json.example").toAbsolutePath().normalize()
        assertTrue(Files.isRegularFile(securityTemplate), "Missing $securityTemplate")

        // Stage isolated SOLR_HOME copying engine/runtime + security.json.example -> security.json
        val runtimeDir = tmp.resolve("runtime")
        val projectsDir = tmp.resolve("projects")
        Files.createDirectories(runtimeDir.resolve("pids"))
        Files.createDirectories(projectsDir)
        copyDir(engineDir.resolve("runtime"), runtimeDir)
        Files.copy(securityTemplate, runtimeDir.resolve("security.json"))

        // Prepare a swap-ready project with 3 CSV rows
        val coreName = "sec_demo"
        val projDir = projectsDir.resolve(coreName)
        initProject(projDir, coreName)
        Files.writeString(
            projDir.resolve("flow/sources/data.csv"),
            "id,title,category,value\n1,Widget Alpha,Hardware,100.5\n2,Widget Beta,Software,250.0\n3,Widget Gamma,Hardware,75.25\n",
            StandardCharsets.UTF_8
        )

        val port = ServerSocket(0).use { it.localPort }
        val baseUrl = "http://127.0.0.1:$port/solr"
        val uiDir = engineDir.resolve("ui")

        try {
            startIsolatedSolr(solrBin, port, runtimeDir, engineDir, projectsDir, uiDir, isWindows)
            val anonClient = SolrHttpClient(baseUrl)
            assertTrue(waitUntilReady(baseUrl, timeoutSec = 45), "Isolated secured Solr failed to start on port $port")

            // 1. Anonymous core status listing MUST return HTTP 200 (verifies "collection": null in security.json.example)
            val statusResp = rawRequest("GET", "$baseUrl/admin/cores?action=STATUS&wt=json")
            assertEquals(200, statusResp.first, "Anonymous /admin/cores?action=STATUS must return 200, body: ${statusResp.second}")
            assertTrue(anonClient.isAlive(), "Anonymous SolrHttpClient.isAlive() must succeed")

            // 1b. Anonymous /admin/info/system MUST stay locked behind role: admin (HTTP 401)
            val sysResp = rawRequest("GET", "$baseUrl/admin/info/system?wt=json")
            assertEquals(401, sysResp.first, "Anonymous /admin/info/system must return 401, got: $sysResp")

            // 2. Anonymous admin mutation MUST be rejected with HTTP 401
            val unloadResp = rawRequest("GET", "$baseUrl/admin/cores?action=UNLOAD&core=$coreName&wt=json")
            assertEquals(401, unloadResp.first, "Anonymous /admin/cores?action=UNLOAD must return 401, got: $unloadResp")

            // 3. `flow run` WITHOUT credentials MUST fail (exit code 1)
            val unauthRun = runCli(
                arrayOf("run", coreName, "--projects-dir", projectsDir.toString(), "--solr", baseUrl)
            )
            assertEquals(1, unauthRun, "Unauthenticated flow run must fail against secured Solr")

            // 4. `flow run` WITH BasicAuth credentials (admin / SolrRocks from security.json.example) MUST succeed
            val authRun = runCli(
                arrayOf(
                    "run", coreName,
                    "--projects-dir", projectsDir.toString(),
                    "--solr", baseUrl,
                    "--solr-user", "admin",
                    "--solr-pass", "SolrRocks"
                )
            )
            assertEquals(0, authRun, "Authenticated flow run must succeed against secured Solr")

            // 5. Anonymous read-only Explorer UI endpoints (/query & /admin/luke) MUST return HTTP 200 and see all 3 docs
            val queryResp = rawRequest("POST", "$baseUrl/$coreName/query", """{"query":"*:*","limit":5}""")
            assertEquals(200, queryResp.first, "Anonymous POST /$coreName/query must return 200, body: ${queryResp.second}")
            assertTrue(queryResp.second.contains("\"numFound\":3"), "Expected 3 indexed docs, got: ${queryResp.second}")

            val lukeResp = rawRequest("GET", "$baseUrl/$coreName/admin/luke?numTerms=0&wt=json")
            assertEquals(200, lukeResp.first, "Anonymous GET /$coreName/admin/luke must return 200, body: ${lukeResp.second}")

            // 6. Anonymous document write POST MUST be rejected with HTTP 401
            val writeResp = rawRequest("POST", "$baseUrl/$coreName/update/json/docs", """[{"id":"hack","txt_title":"no"}]""")
            assertEquals(401, writeResp.first, "Anonymous POST /$coreName/update/json/docs must return 401, got: $writeResp")

            // 7. Authenticated `flow stats`, `flow optimize`, and `flow reload` MUST succeed
            assertEquals(
                0,
                runCli(arrayOf("stats", coreName, "--projects-dir", projectsDir.toString(), "--solr", baseUrl, "--solr-user", "admin", "--solr-pass", "SolrRocks"))
            )
            assertEquals(
                0,
                runCli(arrayOf("optimize", coreName, "--segments", "1", "--projects-dir", projectsDir.toString(), "--solr", baseUrl, "--solr-user", "admin", "--solr-pass", "SolrRocks"))
            )
            assertEquals(
                0,
                runCli(arrayOf("reload", coreName, "--projects-dir", projectsDir.toString(), "--solr", baseUrl, "--solr-user", "admin", "--solr-pass", "SolrRocks"))
            )
        } finally {
            stopIsolatedSolr(solrBin, port, isWindows)
        }
    }

    private fun startIsolatedSolr(
        solrBin: Path,
        port: Int,
        runtimeDir: Path,
        engineDir: Path,
        projectsDir: Path,
        uiDir: Path,
        isWindows: Boolean
    ) {
        val cmd = if (isWindows) {
            val eng = engineDir.toString().replace('\\', '/')
            val proj = projectsDir.toString().replace('\\', '/')
            val ui = uiDir.toString().replace('\\', '/')
            val javaOpts = "-Dfacetdash.engine.dir=$eng -Dfacetdash.projects.dir=$proj -Dfacetdash.ui.dir=$ui"
            listOf("cmd.exe", "/c", solrBin.toString(), "start", "-p", port.toString(), "-m", "512m", "-s", runtimeDir.toString(), "-a", javaOpts)
        } else {
            listOf(
                solrBin.toString(), "start",
                "-p", port.toString(),
                "-m", "512m",
                "-s", runtimeDir.toString(),
                "-Dfacetdash.engine.dir=$engineDir",
                "-Dfacetdash.projects.dir=$projectsDir",
                "-Dfacetdash.ui.dir=$uiDir"
            )
        }
        val logFile = runtimeDir.resolve("solr-start.log").toFile()
        val pb = ProcessBuilder(cmd)
        pb.environment()["SOLR_PID_DIR"] = runtimeDir.resolve("pids").toString()
        pb.environment()["SOLR_LOGS_DIR"] = runtimeDir.resolve("pids").toString()
        pb.environment()["SOLR_SECURITY_MANAGER_ENABLED"] = "false"
        pb.environment()["SOLR_AUTH_TYPE"] = "basic"
        pb.environment()["SOLR_AUTHENTICATION_OPTS"] = "-Dbasicauth=admin:SolrRocks"
        pb.redirectErrorStream(true)
        pb.redirectOutput(logFile)
        val proc = pb.start()
        val finished = proc.waitFor(120, TimeUnit.SECONDS)
        val out = if (logFile.exists()) logFile.readText() else ""
        if (!finished || proc.exitValue() != 0) {
            error("Failed to start isolated Solr on port $port (exit=${if (finished) proc.exitValue() else "timeout"}):\n$out")
        }
    }

    private fun stopIsolatedSolr(solrBin: Path, port: Int, isWindows: Boolean) {
        runCatching {
            val cmd = if (isWindows) {
                listOf("cmd.exe", "/c", solrBin.toString(), "stop", "-p", port.toString())
            } else {
                listOf(solrBin.toString(), "stop", "-p", port.toString())
            }
            val proc = ProcessBuilder(cmd)
                .redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.DISCARD)
                .start()
            proc.waitFor(60, TimeUnit.SECONDS)
        }
    }

    private fun waitUntilReady(baseUrl: String, timeoutSec: Int): Boolean {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(timeoutSec.toLong())
        while (System.nanoTime() < deadline) {
            val code = runCatching { rawRequest("GET", "$baseUrl/admin/cores?action=STATUS&wt=json").first }.getOrDefault(0)
            if (code == 200) return true
            Thread.sleep(500)
        }
        return false
    }

    private fun rawRequest(method: String, url: String, jsonBody: String? = null): Pair<Int, String> {
        val conn = URI(url).toURL().openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 5000
        conn.readTimeout = 10000
        if (jsonBody != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(jsonBody.toByteArray(StandardCharsets.UTF_8)) }
        }
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val body = stream?.bufferedReader(StandardCharsets.UTF_8)?.readText().orEmpty()
        conn.disconnect()
        return code to body
    }

    private fun copyDir(src: Path, dst: Path) {
        Files.walk(src).use { stream ->
            stream.forEach { p ->
                val rel = src.relativize(p)
                val target = dst.resolve(rel)
                if (Files.isDirectory(p)) {
                    Files.createDirectories(target)
                } else {
                    Files.createDirectories(target.parent)
                    Files.copy(p, target)
                }
            }
        }
    }
}
