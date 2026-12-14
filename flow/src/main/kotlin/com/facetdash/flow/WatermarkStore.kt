package com.facetdash.flow

import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path

/**
 * Persists and compares high-watermarks for incremental JDBC and command-plugin runs.
 * Scoped per fact (`data/.watermark_<fact>`) in multi-fact projects or `data/.watermark` otherwise.
 */
class WatermarkStore(
    private val dataDir: Path,
    factName: String? = null
) {
    val file: Path = if (factName != null) {
        dataDir.resolve(".watermark_$factName")
    } else {
        dataDir.resolve(".watermark")
    }

    fun readInitial(mode: String, watermarkColumn: String?, watermarkInitial: String): String? {
        if (watermarkColumn == null) return null
        return if (mode.equals("upsert", ignoreCase = true) && Files.exists(file)) {
            Files.readString(file, StandardCharsets.UTF_8).trim().ifEmpty { watermarkInitial }
        } else {
            watermarkInitial
        }
    }

    fun save(watermark: String) {
        Files.createDirectories(dataDir)
        Files.writeString(file, watermark, StandardCharsets.UTF_8)
    }

    companion object {
        fun pickMax(current: String?, candidate: String): String {
            if (current == null) return candidate
            val curLong = current.toLongOrNull()
            val candLong = candidate.toLongOrNull()
            if (curLong != null && candLong != null) {
                return if (candLong >= curLong) candidate else current
            }
            return if (candidate >= current) candidate else current
        }
    }
}
