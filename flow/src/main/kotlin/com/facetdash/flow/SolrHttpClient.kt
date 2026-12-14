package com.facetdash.flow

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.time.Duration
import java.util.Base64

data class CoreInfo(
    val name: String,
    val instanceDir: Path,
    val dataDir: String,
    val numDocs: Long,
    val maxDoc: Long,
    val deletedDocs: Long,
    val segmentCount: Int,
    val sizeInBytes: Long
)

class SolrHttpClient(
    baseUrl: String,
    basicAuthUser: String? = null,
    basicAuthPassword: String? = null
) {
    private val solrUrl = baseUrl.trimEnd('/')
    private val mapper = ObjectMapper()
    private val authHeader: String? = basicAuthUser?.takeIf { it.isNotBlank() }?.let { user ->
        val raw = "$user:${basicAuthPassword.orEmpty()}"
        "Basic " + Base64.getEncoder().encodeToString(raw.toByteArray(StandardCharsets.UTF_8))
    }
    private val client: HttpClient = HttpClient.newBuilder()
        .version(HttpClient.Version.HTTP_1_1)
        .connectTimeout(Duration.ofSeconds(10))
        .build()

    private fun HttpRequest.Builder.withAuth(): HttpRequest.Builder = apply {
        if (authHeader != null) header("Authorization", authHeader)
    }

    fun isAlive(): Boolean {
        return try {
            val req = HttpRequest.newBuilder()
                .uri(URI.create("$solrUrl/admin/cores?action=STATUS&wt=json"))
                .withAuth()
                .timeout(Duration.ofSeconds(5))
                .GET()
                .build()
            val resp = client.send(req, HttpResponse.BodyHandlers.discarding())
            resp.statusCode() == 200
        } catch (_: Exception) {
            false
        }
    }

    fun getCoreInfo(coreName: String): CoreInfo? {
        val resp = sendGet("$solrUrl/admin/cores?action=STATUS&core=${encode(coreName)}&wt=json")
        if (resp.statusCode() != 200) error("Solr STATUS failed (${resp.statusCode()}): ${resp.body()}")
        val coreNode = mapper.readTree(resp.body()).path("status").path(coreName)
        if (!coreNode.isObject || !coreNode.has("name")) return null
        val index = coreNode.path("index")
        return CoreInfo(
            name = coreNode.path("name").asText(),
            instanceDir = Paths.get(coreNode.path("instanceDir").asText()).normalize(),
            dataDir = coreNode.path("dataDir").asText(),
            numDocs = index.path("numDocs").asLong(0),
            maxDoc = index.path("maxDoc").asLong(0),
            deletedDocs = index.path("deletedDocs").asLong(0),
            segmentCount = index.path("segmentCount").asInt(0),
            sizeInBytes = index.path("sizeInBytes").asLong(0)
        )
    }

    fun coreExists(coreName: String): Boolean = getCoreInfo(coreName) != null

    fun ensureCore(coreName: String, coreInstanceDir: Path, configSet: String = "facetdash_default") {
        if (coreExists(coreName)) return
        createCore(coreName, coreInstanceDir, configSet)
    }

    fun createCore(coreName: String, coreInstanceDir: Path, configSet: String = "facetdash_default") {
        Files.createDirectories(coreInstanceDir)
        val propsFile = coreInstanceDir.resolve("core.properties")
        // Solr CREATE fails if core.properties already exists; remove first and rewrite clean relative properties after
        Files.deleteIfExists(propsFile)

        val instanceDir = encode(coreInstanceDir.toAbsolutePath().normalize().toString())
        val createUrl = "$solrUrl/admin/cores?action=CREATE&name=${encode(coreName)}&instanceDir=$instanceDir&configSet=${encode(configSet)}&dataDir=index&wt=json"
        val resp = sendGet(createUrl)
        if (resp.statusCode() != 200) error("Failed to create Solr core '$coreName': ${resp.body()}")

        writeRelativeCoreProperties(coreInstanceDir, coreName, configSet)
    }

    /**
     * Registers an existing on-disk Solr core directory (preserving its existing index/ folder)
     * with the running Solr server and writes clean relative core.properties.
     */
    fun loadExistingCore(coreName: String, coreInstanceDir: Path, configSet: String = "facetdash_default") {
        require(Files.isDirectory(coreInstanceDir)) { "Core directory does not exist: $coreInstanceDir" }
        createCore(coreName, coreInstanceDir, configSet)
    }

    fun swapCores(liveCore: String, stagingCore: String) {
        val url = "$solrUrl/admin/cores?action=SWAP&core=${encode(liveCore)}&other=${encode(stagingCore)}&wt=json"
        val resp = sendGet(url)
        if (resp.statusCode() != 200) error("Failed to SWAP cores '$liveCore' <-> '$stagingCore': ${resp.body()}")
    }

    fun unloadCore(coreName: String, deleteData: Boolean = true) {
        val flags = if (deleteData) "&deleteIndex=true&deleteDataDir=true&deleteInstanceDir=true" else ""
        val url = "$solrUrl/admin/cores?action=UNLOAD&core=${encode(coreName)}$flags&wt=json"
        val resp = sendGet(url)
        if (resp.statusCode() != 200) error("Failed to UNLOAD core '$coreName': ${resp.body()}")
    }

    fun writeRelativeCoreProperties(coreInstanceDir: Path, coreName: String, configSet: String = "facetdash_default") {
        val propsFile = coreInstanceDir.resolve("core.properties")
        Files.writeString(
            propsFile,
            "name=$coreName\nconfigSet=$configSet\ndataDir=index\n",
            StandardCharsets.UTF_8
        )
    }

    fun deleteAll(coreName: String) {
        deleteByQuery(coreName, "*:*", commit = true)
    }

    fun deleteByQuery(coreName: String, query: String, commit: Boolean = false) {
        val body = mapper.writeValueAsBytes(mapOf("delete" to mapOf("query" to query)))
        val qs = if (commit) "?commit=true" else "?commit=false"
        val req = HttpRequest.newBuilder()
            .uri(URI.create("$solrUrl/${encode(coreName)}/update$qs"))
            .withAuth()
            .header("Content-Type", "application/json; charset=UTF-8")
            .timeout(Duration.ofMinutes(2))
            .POST(HttpRequest.BodyPublishers.ofByteArray(body))
            .build()
        val resp = client.send(req, HttpResponse.BodyHandlers.ofString())
        if (resp.statusCode() != 200) {
            error("Solr deleteByQuery($query) failed (${resp.statusCode()}): ${resp.body()}")
        }
    }

    fun postJsonBatch(coreName: String, jsonPayload: ByteArray, softCommit: Boolean = false) {
        val qs = if (softCommit) "?softCommit=true" else ""
        val req = HttpRequest.newBuilder()
            .uri(URI.create("$solrUrl/${encode(coreName)}/update/json/docs$qs"))
            .withAuth()
            .header("Content-Type", "application/json; charset=UTF-8")
            .timeout(Duration.ofMinutes(5))
            .POST(HttpRequest.BodyPublishers.ofByteArray(jsonPayload))
            .build()
        val resp = client.send(req, HttpResponse.BodyHandlers.ofString())
        if (resp.statusCode() != 200) {
            error("Solr batch update failed (${resp.statusCode()}): ${resp.body()}")
        }
    }

    fun commit(coreName: String) {
        val req = HttpRequest.newBuilder()
            .uri(URI.create("$solrUrl/${encode(coreName)}/update?commit=true&waitSearcher=true&wt=json"))
            .withAuth()
            .header("Content-Type", "application/json; charset=UTF-8")
            .timeout(Duration.ofMinutes(5))
            .POST(HttpRequest.BodyPublishers.ofString("{}"))
            .build()
        val resp = client.send(req, HttpResponse.BodyHandlers.ofString())
        if (resp.statusCode() != 200) {
            error("Solr commit failed (${resp.statusCode()}): ${resp.body()}")
        }
    }

    fun rollback(coreName: String) {
        val req = HttpRequest.newBuilder()
            .uri(URI.create("$solrUrl/${encode(coreName)}/update?rollback=true&wt=json"))
            .withAuth()
            .header("Content-Type", "application/json; charset=UTF-8")
            .timeout(Duration.ofMinutes(2))
            .POST(HttpRequest.BodyPublishers.ofString("{}"))
            .build()
        val resp = client.send(req, HttpResponse.BodyHandlers.ofString())
        if (resp.statusCode() != 200) {
            error("Solr rollback failed (${resp.statusCode()}): ${resp.body()}")
        }
    }

    fun optimize(coreName: String, maxSegments: Int) {
        val req = HttpRequest.newBuilder()
            .uri(URI.create("$solrUrl/${encode(coreName)}/update?optimize=true&maxSegments=$maxSegments&waitSearcher=true&wt=json"))
            .withAuth()
            .header("Content-Type", "application/json; charset=UTF-8")
            .timeout(Duration.ofMinutes(15))
            .POST(HttpRequest.BodyPublishers.ofString("{}"))
            .build()
        val resp = client.send(req, HttpResponse.BodyHandlers.ofString())
        if (resp.statusCode() != 200) {
            error("Solr optimize failed (${resp.statusCode()}): ${resp.body()}")
        }
    }

    fun query(coreName: String, jsonQuery: String): Pair<JsonNode, Double> {
        val startNs = System.nanoTime()
        val req = HttpRequest.newBuilder()
            .uri(URI.create("$solrUrl/${encode(coreName)}/query"))
            .withAuth()
            .header("Content-Type", "application/json; charset=UTF-8")
            .timeout(Duration.ofMinutes(2))
            .POST(HttpRequest.BodyPublishers.ofString(jsonQuery))
            .build()
        val resp = client.send(req, HttpResponse.BodyHandlers.ofString())
        val elapsedMs = (System.nanoTime() - startNs) / 1_000_000.0
        if (resp.statusCode() != 200) {
            error("Solr query failed (${resp.statusCode()}): ${resp.body()}")
        }
        return mapper.readTree(resp.body()) to elapsedMs
    }

    fun listIndexedFields(coreName: String): Set<String> {
        return runCatching {
            val resp = sendGet("$solrUrl/${encode(coreName)}/admin/luke?numTerms=0&wt=json")
            if (resp.statusCode() != 200) return emptySet()
            val fieldsNode = mapper.readTree(resp.body()).path("fields")
            if (!fieldsNode.isObject) return emptySet()
            val out = LinkedHashSet<String>()
            fieldsNode.fieldNames().forEachRemaining { out.add(it) }
            out
        }.getOrDefault(emptySet())
    }

    private fun sendGet(url: String): HttpResponse<String> {
        val req = HttpRequest.newBuilder()
            .uri(URI.create(url))
            .withAuth()
            .timeout(Duration.ofSeconds(60))
            .GET()
            .build()
        return client.send(req, HttpResponse.BodyHandlers.ofString())
    }

    private fun encode(v: String): String = URLEncoder.encode(v, StandardCharsets.UTF_8)
}
