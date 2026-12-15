import java.net.URI
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

plugins {
    kotlin("jvm") version "2.1.20" apply false
    id("com.gradleup.shadow") version "8.3.6" apply false
}

val solrVersion = "9.11.0"
val solrArchiveName = "solr-$solrVersion-slim.tgz"
val solrArchiveSha512 =
    "a8b51207c898a2c59fbcde70ad5ba5cf48582d4c7bf44a0e3dbfc4cbfe70483a29b9246b1842ad0253484f663e27eef11757abd6f8fd264517bd7cbed70b3621"
val solrDownloadUrls = listOf(
    "https://dlcdn.apache.org/solr/solr/$solrVersion/$solrArchiveName",
    "https://archive.apache.org/dist/solr/solr/$solrVersion/$solrArchiveName"
)
val cacheDir = layout.projectDirectory.dir(".cache")
val solrArchiveFile = cacheDir.file(solrArchiveName)
val distRoot = layout.buildDirectory.dir("dist/facetdash")

fun sha512Hex(file: java.io.File): String {
    val md = MessageDigest.getInstance("SHA-512")
    file.inputStream().use { input ->
        val buf = ByteArray(65536)
        while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            md.update(buf, 0, n)
        }
    }
    return md.digest().joinToString("") { "%02x".format(it) }
}

val resolvedVersion = providers.gradleProperty("releaseVersion").orNull
    ?.trim()?.removePrefix("v")?.takeIf { it.isNotEmpty() }
    ?: System.getenv("GITHUB_REF_NAME")?.takeIf { it.startsWith("v") }?.removePrefix("v")?.trim()?.takeIf { it.isNotEmpty() }
    ?: "0.1.0-beta.2"

allprojects {
    group = "com.facetdash"
    version = resolvedVersion

    repositories {
        mavenCentral()
    }
}

val downloadSolr by tasks.registering {
    group = "distribution"
    description = "Downloads and SHA-512 verifies Apache Solr $solrVersion slim into .cache/ if not already present."
    outputs.file(solrArchiveFile)
    doLast {
        val target = solrArchiveFile.asFile
        if (target.exists()) {
            val actual = sha512Hex(target)
            if (actual.equals(solrArchiveSha512, ignoreCase = true)) {
                return@doLast
            }
            logger.warn("Cached ${target.name} failed SHA-512 check (got $actual); re-downloading.")
            target.delete()
        }
        target.parentFile.mkdirs()
        val tempFile = target.parentFile.resolve("${target.name}.part")
        var lastError: Throwable? = null
        for (url in solrDownloadUrls) {
            try {
                logger.lifecycle("Downloading $url -> ${target.absolutePath}")
                URI(url).toURL().openStream().use { input ->
                    Files.copy(input, tempFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
                }
                val actual = sha512Hex(tempFile)
                if (!actual.equals(solrArchiveSha512, ignoreCase = true)) {
                    tempFile.delete()
                    error("SHA-512 mismatch for $url: expected $solrArchiveSha512, got $actual")
                }
                Files.move(tempFile.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
                return@doLast
            } catch (t: Throwable) {
                tempFile.delete()
                lastError = t
                logger.warn("Download attempt failed for $url: ${t.message}")
            }
        }
        throw GradleException("Failed to download and verify $solrArchiveName from all mirrors", lastError)
    }
}

val distBundle by tasks.registering {
    group = "distribution"
    description = "Assembles the portable facetdash/{engine,projects} bundle."
    dependsOn(downloadSolr, ":flow:shadowJar")

    inputs.dir(layout.projectDirectory.dir("ui"))
    inputs.dir(layout.projectDirectory.dir("solr-config"))
    inputs.dir(layout.projectDirectory.dir("sample-projects"))
    inputs.file(layout.projectDirectory.file("LICENSE"))
    inputs.file(layout.projectDirectory.file("NOTICE"))
    outputs.dir(distRoot)

    doLast {
        val suiteDir = distRoot.get().asFile
        val engineDir = suiteDir.resolve("engine")
        val solrDestDir = engineDir.resolve("solr")
        val projectsDir = suiteDir.resolve("projects")

        engineDir.mkdirs()
        projectsDir.mkdirs()

        // 1. Extract Solr slim only if not already unpacked in dist/engine/solr
        if (!solrDestDir.resolve("server/start.jar").exists()) {
            logger.lifecycle("Extracting $solrArchiveName -> ${solrDestDir.absolutePath}")
            val tmpExtract = layout.buildDirectory.dir("tmp/solr-extract").get().asFile
            tmpExtract.deleteRecursively()
            tmpExtract.mkdirs()
            copy {
                from(tarTree(resources.gzip(solrArchiveFile.asFile)))
                into(tmpExtract)
            }
            val extractedRoot = tmpExtract.listFiles()?.firstOrNull { it.isDirectory }
                ?: error("Unexpected Solr archive structure in $solrArchiveFile")
            solrDestDir.deleteRecursively()
            copy {
                from(extractedRoot)
                into(solrDestDir)
            }
        }

        // 2. Copy Jetty context XMLs into engine/solr/server/contexts/
        copy {
            from(layout.projectDirectory.dir("solr-config/contexts"))
            into(solrDestDir.resolve("server/contexts"))
        }

        // 2b. Patch Solr's jetty.xml to disable root (/) -> /solr/ redirect so our SPA serves at /
        val jettyXml = solrDestDir.resolve("server/etc/jetty.xml")
        if (jettyXml.exists()) {
            val content = jettyXml.readText()
            val redirectBlock = Regex(
                """<!--\s*redirect root to solr\s*-->\s*<Call name="addRule">.*?</Call>""",
                setOf(RegexOption.DOT_MATCHES_ALL)
            )
            if (redirectBlock.containsMatchIn(content)) {
                jettyXml.writeText(
                    redirectBlock.replace(content, "<!-- Root / redirect disabled so FacetDash SPA serves at / -->")
                )
            }
        }

        // 2c. Grant least-privilege FilePermissions in Solr's security.policy for ui/ and projects/
        val secPolicy = solrDestDir.resolve("server/etc/security.policy")
        if (secPolicy.exists()) {
            val policyText = secPolicy.readText()
            if (!policyText.contains("facetdash.ui.dir")) {
                secPolicy.appendText(
                    """

                    // FacetDash portable directories
                    grant {
                      permission java.io.FilePermission "${'$'}{facetdash.ui.dir}", "read,readlink";
                      permission java.io.FilePermission "${'$'}{facetdash.ui.dir}${'$'}{/}-", "read,readlink";
                      permission java.io.FilePermission "${'$'}{facetdash.projects.dir}", "read,write,delete,readlink";
                      permission java.io.FilePermission "${'$'}{facetdash.projects.dir}${'$'}{/}-", "read,write,delete,readlink";
                      permission java.io.FilePermission "${'$'}{facetdash.engine.dir}", "read,readlink";
                      permission java.io.FilePermission "${'$'}{facetdash.engine.dir}${'$'}{/}-", "read,readlink";
                    };
                    """.trimIndent() + "\n"
                )
            }
        }

        // 3. Copy runtime (solr.xml, configsets/facetdash_default) & bin scripts & config.yaml
        copy {
            from(layout.projectDirectory.dir("solr-config/runtime"))
            into(engineDir.resolve("runtime"))
        }
        engineDir.resolve("runtime/pids").mkdirs()

        copy {
            from(layout.projectDirectory.dir("solr-config/bin"))
            into(engineDir.resolve("bin"))
        }
        // Mark .sh scripts executable
        engineDir.resolve("bin").listFiles { f -> f.extension == "sh" }?.forEach { it.setExecutable(true) }

        copy {
            from(layout.projectDirectory.file("solr-config/config.yaml"))
            into(engineDir)
        }

        // 4. Copy facetdash-flow.jar & create shared JDBC drivers/ folder
        val flowJar = project(":flow").layout.buildDirectory.file("libs/facetdash-flow.jar").get().asFile
        copy {
            from(flowJar)
            into(engineDir.resolve("app"))
        }
        val driversDir = engineDir.resolve("app/drivers")
        driversDir.mkdirs()
        val driversReadme = driversDir.resolve("README.txt")
        if (!driversReadme.exists()) {
            driversReadme.writeText(
                "Drop any vendor JDBC driver JARs here (e.g., postgresql, mysql, mssql, ojdbc, sqlite, duckdb).\n" +
                "All JARs in engine/app/drivers/ and projects/<name>/flow/drivers/ are loaded automatically by flow.\n"
            )
        }

        // 5. Copy zero-build ESM UI (excluding dev test suite)
        val uiDest = engineDir.resolve("ui")
        uiDest.deleteRecursively()
        copy {
            from(layout.projectDirectory.dir("ui")) {
                exclude("test/**")
            }
            into(uiDest)
        }

        // 6. Seed sample projects (preserving any existing ingested/swapped slot inside dist!)
        val demoSrc = layout.projectDirectory.dir("sample-projects").asFile
        demoSrc.listFiles { f -> f.isDirectory }?.forEach { proj ->
            val targetProj = projectsDir.resolve(proj.name)
            val dataDir = targetProj.resolve("data")
            val hasOtherActiveSlot = dataDir.resolve("slot_b/core.properties").exists() ||
                dataDir.resolve("core.properties").exists()
            copy {
                from(proj) {
                    if (hasOtherActiveSlot) {
                        exclude("data/slot_a/core.properties")
                    }
                }
                into(targetProj)
            }
            dataDir.mkdirs()
            targetProj.resolve("flow").mkdirs()
            targetProj.resolve("dashboards").mkdirs()
        }

        // 7. Include LICENSE and NOTICE at bundle root
        copy {
            from(layout.projectDirectory.file("LICENSE"), layout.projectDirectory.file("NOTICE"))
            into(suiteDir)
        }

        logger.lifecycle("Portable bundle ready at: ${suiteDir.absolutePath}")
    }
}

val distZip by tasks.registering(Zip::class) {
    group = "distribution"
    description = "Packages the portable facetdash/ folder into a zip archive."
    dependsOn(distBundle)
    archiveBaseName.set("facetdash")
    archiveVersion.set(project.version.toString())
    destinationDirectory.set(layout.buildDirectory.dir("distributions"))
    into("facetdash") {
        // Package engine/ + LICENSE + NOTICE from distRoot, excluding mutable projects/ & runtime logs
        from(distRoot) {
            exclude("engine/runtime/pids/**")
            exclude("engine/solr/server/logs/**")
            exclude("projects/**")
        }
        // Always package pristine sample-projects/ (never mutated test/swap slots like slot_b/core.properties)
        from(layout.projectDirectory.dir("sample-projects")) {
            into("projects")
            exclude("*/data/index/**")
            exclude("*/data/slot_*/index/**")
            exclude("*/data/slot_b/**")
            exclude("*/data/.watermark*")
            exclude("*/flow/sources/*.csv")
            exclude("*/flow/sources/*.db")
            exclude("*/flow/sources/*.mv.db")
            exclude("*/flow/sources/*.trace.db")
            exclude("*/flow/drivers/*.jar")
        }
    }
}
