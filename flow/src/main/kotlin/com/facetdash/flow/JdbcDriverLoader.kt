package com.facetdash.flow

import java.net.URL
import java.net.URLClassLoader
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.sql.Connection
import java.sql.Driver
import java.sql.DriverManager
import java.util.Properties
import java.util.ServiceLoader

/**
 * Portable JDBC driver loader.
 * Automatically discovers vendor JDBC JARs dropped into:
 *   1. jdbc.driver_jar (explicit path relative to project's flow/ folder)
 *   2. <project>/flow/drivers/ (project-scoped drivers)
 *   3. <engine>/app/drivers/ (shared engine drivers, resolved via FACETDASH_DRIVERS_DIR or JAR location)
 *   4. Standard JVM classpath (e.g. test drivers like H2)
 *
 * Connects directly through Driver.connect(...) to bypass DriverManager's bootstrap classloader restriction.
 */
object JdbcDriverLoader {

    data class OpenedConnection(
        val connection: Connection,
        val classLoader: URLClassLoader?
    ) : AutoCloseable {
        override fun close() {
            runCatching { connection.close() }
            runCatching { classLoader?.close() }
        }
    }

    fun collectDriverJars(flowDir: Path, explicitJar: String?): List<Path> {
        val jars = linkedSetOf<Path>()

        if (!explicitJar.isNullOrBlank()) {
            val p = flowDir.resolve(explicitJar).normalize()
            require(Files.exists(p)) { "JDBC driver_jar not found: $p" }
            jars.add(p)
        }

        val searchDirs = mutableListOf(flowDir.resolve("drivers"))
        System.getenv("FACETDASH_DRIVERS_DIR")?.takeIf { it.isNotBlank() }?.let {
            searchDirs.add(Paths.get(it))
        }
        // Also check sibling drivers/ next to facetdash-flow.jar
        runCatching {
            val jarLoc = Paths.get(JdbcDriverLoader::class.java.protectionDomain.codeSource.location.toURI())
            val parent = if (Files.isRegularFile(jarLoc)) jarLoc.parent else jarLoc
            searchDirs.add(parent.resolve("drivers"))
        }

        for (dir in searchDirs) {
            if (Files.isDirectory(dir)) {
                Files.list(dir).use { s ->
                    s.filter { Files.isRegularFile(it) && it.fileName.toString().endsWith(".jar", true) }
                        .sorted()
                        .forEach { jars.add(it.toAbsolutePath().normalize()) }
                }
            }
        }
        return jars.toList()
    }

    private val sensitiveParamRegex = Regex(
        """(?i)((?:^|[?&;])(?:password|passwd|pwd|pass|secret|token|access_token|apikey|api_key)=)([^&;]+)""",
    )
    private val userInfoCredRegex = Regex("""(://[^/:@\s]+:)([^@\s]+)(@)""")

    internal fun redactJdbcUrl(url: String): String {
        val noUserInfo = userInfoCredRegex.replace(url, "$1***$3")
        return sensitiveParamRegex.replace(noUserInfo, "$1***")
    }

    internal fun resolveJdbcUrl(flowDir: Path, rawUrl: String?): String {
        val envResolved = EnvInterpolator.resolve(rawUrl)?.trim()
            ?: error("jdbc.url is required")
        val normalizedFlowDir = flowDir.toAbsolutePath().normalize().toString().replace('\\', '/')
        return envResolved.replace("\${flow_dir}", normalizedFlowDir)
    }

    fun openConnection(flowDir: Path, cfg: JdbcConfig): OpenedConnection {
        val url = resolveJdbcUrl(flowDir, cfg.url)
        require(url.isNotEmpty()) { "jdbc.url must not be empty" }

        val props = Properties()
        EnvInterpolator.resolve(cfg.user)?.takeIf { it.isNotEmpty() }?.let { props["user"] = it }
        EnvInterpolator.resolve(cfg.password)?.takeIf { it.isNotEmpty() }?.let { props["password"] = it }

        val driverJars = collectDriverJars(flowDir, cfg.driverJar)
        var loader: URLClassLoader? = null

        try {
            if (driverJars.isNotEmpty()) {
                val urls: Array<URL> = driverJars.map { it.toUri().toURL() }.toTypedArray()
                loader = URLClassLoader(urls, JdbcDriverLoader::class.java.classLoader)

                // 1. Explicit driver class name if specified
                if (!cfg.driver.isNullOrBlank()) {
                    val clazz = loader.loadClass(cfg.driver.trim())
                    val drv = clazz.getDeclaredConstructor().newInstance() as Driver
                    val conn = drv.connect(url, props)
                        ?: error("JDBC driver '${cfg.driver}' rejected URL '${redactJdbcUrl(url)}'")
                    return OpenedConnection(conn, loader)
                }

                // 2. ServiceLoader discovery across loaded vendor JARs
                for (drv in ServiceLoader.load(Driver::class.java, loader)) {
                    if (drv.acceptsURL(url)) {
                        val conn = drv.connect(url, props)
                        if (conn != null) return OpenedConnection(conn, loader)
                    }
                }
            }

            // 3. Fallback to standard classpath drivers (e.g. bundled or test drivers)
            if (!cfg.driver.isNullOrBlank()) {
                val clazz = Class.forName(cfg.driver.trim())
                val drv = clazz.getDeclaredConstructor().newInstance() as Driver
                val conn = drv.connect(url, props)
                    ?: error("JDBC driver '${cfg.driver}' rejected URL '${redactJdbcUrl(url)}'")
                return OpenedConnection(conn, loader)
            }

            val conn = DriverManager.getConnection(url, props)
            return OpenedConnection(conn, loader)
        } catch (t: Throwable) {
            runCatching { loader?.close() }
            throw RuntimeException(
                "Failed to open JDBC connection to '${redactJdbcUrl(url)}' (scanned ${driverJars.size} external driver JAR(s)): ${t.message}",
                t
            )
        }
    }
}
