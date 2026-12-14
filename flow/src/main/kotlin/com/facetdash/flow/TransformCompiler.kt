package com.facetdash.flow

import java.nio.file.Files
import java.nio.file.Path
import javax.tools.DiagnosticCollector
import javax.tools.JavaFileObject
import javax.tools.ToolProvider

/**
 * Contract for optional custom per-row JVM transform scripts placed in `<project>/flow/`.
 * Compiled in-memory using the host JDK 21 javac (0 extra dependencies, native JIT speed on 5M+ rows).
 * Return `false` to skip/filter out a document; mutate `doc` in-place to add, update, or remove fields.
 */
interface RowTransform {
    fun transform(doc: MutableMap<String, Any?>): Boolean
}

object TransformCompiler {

    private class InMemoryClassLoader(
        private val classBytes: Map<String, ByteArray>,
        parent: ClassLoader
    ) : ClassLoader(parent) {
        override fun findClass(name: String): Class<*> {
            val bytes = classBytes[name] ?: throw ClassNotFoundException(name)
            return defineClass(name, bytes, 0, bytes.size)
        }
    }

    fun compile(sourceFile: Path): RowTransform {
        require(Files.exists(sourceFile)) { "Transform script not found: $sourceFile" }
        val compiler = ToolProvider.getSystemJavaCompiler()
            ?: error("Host JDK compiler (javac) not available. Ensure you are running with a full JDK 21 (not JRE).")

        val tempOutDir = Files.createTempDirectory("facetdash-transform-")
        val classBytes = LinkedHashMap<String, ByteArray>()
        val topLevelClassNames = mutableListOf<String>()

        try {
            val diagnostics = DiagnosticCollector<JavaFileObject>()
            compiler.getStandardFileManager(diagnostics, null, Charsets.UTF_8).use { fm ->
                val units = fm.getJavaFileObjectsFromFiles(listOf(sourceFile.toFile()))
                val classpath = System.getProperty("java.class.path")
                val options = listOf("-d", tempOutDir.toAbsolutePath().toString(), "-cp", classpath)
                val ok = compiler.getTask(null, fm, diagnostics, options, null, units).call()
                if (!ok) {
                    val errors = diagnostics.diagnostics.joinToString("\n") { d ->
                        "  Line ${d.lineNumber}: ${d.getMessage(null)}"
                    }
                    error("Failed to compile transform script '$sourceFile':\n$errors")
                }
            }

            // Read all compiled .class bytes into memory so the temp directory can be deleted immediately
            Files.walk(tempOutDir).use { stream ->
                stream.filter { Files.isRegularFile(it) && it.toString().endsWith(".class") }.forEach { cf ->
                    val className = tempOutDir.relativize(cf).toString()
                        .removeSuffix(".class")
                        .replace('/', '.')
                        .replace('\\', '.')
                    classBytes[className] = Files.readAllBytes(cf)
                    if (!cf.fileName.toString().contains('$')) {
                        topLevelClassNames.add(className)
                    }
                }
            }
        } finally {
            runCatching { tempOutDir.toFile().deleteRecursively() }
        }

        val loader = InMemoryClassLoader(classBytes, RowTransform::class.java.classLoader)
        for (className in topLevelClassNames) {
            val clazz = loader.loadClass(className)
            if (RowTransform::class.java.isAssignableFrom(clazz)) {
                return clazz.getDeclaredConstructor().newInstance() as RowTransform
            }
        }
        error("No class implementing com.facetdash.flow.RowTransform found in '$sourceFile'")
    }
}
