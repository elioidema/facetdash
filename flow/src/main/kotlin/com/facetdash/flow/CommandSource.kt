package com.facetdash.flow

import java.io.BufferedReader
import java.io.InputStreamReader
import java.nio.charset.Charset
import java.nio.file.Path
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Executes a language-agnostic command plugin emitting JSONL on stdout and feeds rows
 * into a [RowSink]. Injects UTF-8 defaults (including `-Dstdout.encoding` for Java on Windows).
 */
object CommandSource {
    fun stream(
        projectName: String,
        flowDir: Path,
        cmdCfg: CommandConfig,
        activeWatermark: String?,
        mapper: DocumentMapper,
        sink: RowSink,
        stopRequested: AtomicBoolean? = null,
        maxEvents: Long = 0L,
        activeProcessRef: AtomicReference<Process?>? = null
    ) {
        require(cmdCfg.exec.isNotEmpty() && cmdCfg.exec.first().isNotBlank()) {
            "command.exec must specify at least an executable."
        }
        val rawResolvedCmd = cmdCfg.exec.map { raw ->
            val withEnv = EnvInterpolator.resolve(raw) ?: ""
            if (activeWatermark != null) withEnv.replace("\${watermark}", activeWatermark) else withEnv
        }
        // Ensure Java command plugins emit UTF-8 on stdout even on Windows (where System.out defaults to Cp1252/OEM)
        val firstBin = rawResolvedCmd.firstOrNull()?.substringAfterLast('/')?.substringAfterLast('\\')?.lowercase() ?: ""
        val resolvedCmd = if (
            (firstBin == "java" || firstBin == "java.exe") &&
            rawResolvedCmd.none { it.startsWith("-Dstdout.encoding=") }
        ) {
            listOf(rawResolvedCmd.first(), "-Dstdout.encoding=${cmdCfg.charset}") + rawResolvedCmd.drop(1)
        } else {
            rawResolvedCmd
        }
        val pb = ProcessBuilder(resolvedCmd)
        pb.directory(flowDir.toFile())
        val env = pb.environment()
        env.putIfAbsent("PYTHONUTF8", "1")
        env.putIfAbsent("PYTHONIOENCODING", cmdCfg.charset)
        env.putIfAbsent("LANG", "C.UTF-8")
        env["FACETDASH_PROJECT"] = projectName
        if (activeWatermark != null) env["FACETDASH_WATERMARK"] = activeWatermark
        for ((k, v) in cmdCfg.env) {
            env[k] = EnvInterpolator.resolve(v) ?: ""
        }

        sink.setStage("running plugin", resolvedCmd.first())
        println("   Starting command plugin: ${resolvedCmd.joinToString(" ")}")
        System.out.flush()
        val process = pb.start()
        activeProcessRef?.set(process)

        val stderrThread = Thread({
            runCatching {
                BufferedReader(InputStreamReader(process.errorStream, Charset.forName(cmdCfg.charset))).use { errReader ->
                    while (true) {
                        val line = errReader.readLine() ?: break
                        System.err.println("   [plugin] $line")
                    }
                }
            }
        }, "facetdash-plugin-stderr").apply {
            isDaemon = true
            start()
        }

        var stoppedEarly = false
        try {
            BufferedReader(InputStreamReader(process.inputStream, Charset.forName(cmdCfg.charset))).use { stdoutReader ->
                stoppedEarly = JsonlSource.streamReader(
                    reader = stdoutReader,
                    sourceLabel = resolvedCmd.first(),
                    mapper = mapper,
                    sink = sink,
                    watermarkPath = cmdCfg.watermarkColumn,
                    stopRequested = stopRequested,
                    maxEvents = maxEvents
                )
            }
        } finally {
            if (stoppedEarly || stopRequested?.get() == true) {
                if (process.isAlive) {
                    process.destroy()
                    if (!process.waitFor(2, TimeUnit.SECONDS)) process.destroyForcibly()
                }
            }
            activeProcessRef?.compareAndSet(process, null)
        }

        if (!stoppedEarly && stopRequested?.get() != true) {
            val exitCode = process.waitFor()
            runCatching { stderrThread.join(1000) }
            if (exitCode != 0) {
                error("Command plugin exited with code $exitCode: ${resolvedCmd.joinToString(" ")}")
            }
        }
    }
}
