package com.facetdash.flow

import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale

/**
 * Manages Solr core lifecycle for batch (`swap`, `replace`, `replace_fact`, `upsert`)
 * and streaming runs, including zero-downtime `slot_a <-> slot_b` atomic swaps and rollback.
 */
class CoreSwapManager(
    private val solr: SolrHttpClient
) {
    data class TargetCoreHandle(
        val projectName: String,
        val targetCore: String,
        val stagingCore: String?,
        val targetSlotDir: Path?,
        val isReplaceFact: Boolean = false
    )

    data class FinalizeResult(
        val swapped: Boolean,
        val commitSeconds: Double
    )

    fun prepareTarget(projectName: String, dataDir: Path, mode: String, factName: String?): TargetCoreHandle {
        val existingInfo = solr.getCoreInfo(projectName)
        var targetCore = projectName
        var stagingCore: String? = null
        var targetSlotDir: Path? = null

        if (mode == "swap") {
            if (existingInfo == null) {
                val slotA = dataDir.resolve("slot_a")
                solr.createCore(projectName, slotA)
                targetSlotDir = slotA
            } else {
                val activeFolder = existingInfo.instanceDir.fileName?.toString()
                if (activeFolder == "slot_a" || activeFolder == "slot_b") {
                    val nextSlotName = if (activeFolder == "slot_a") "slot_b" else "slot_a"
                    val nextSlotDir = dataDir.resolve(nextSlotName)
                    val stageName = "${projectName}__staging"
                    if (solr.coreExists(stageName)) {
                        solr.unloadCore(stageName, deleteData = true)
                    }
                    if (Files.exists(nextSlotDir)) {
                        nextSlotDir.toFile().deleteRecursively()
                    }
                    println("   Zero-downtime SWAP: active=$activeFolder -> staging=$nextSlotName ($stageName)")
                    solr.createCore(stageName, nextSlotDir)
                    targetCore = stageName
                    stagingCore = stageName
                    targetSlotDir = nextSlotDir
                } else {
                    println("   Note: core '$projectName' uses legacy data/ layout (not slot_a/slot_b); falling back to in-place replace.")
                    print("   Clearing existing index... ")
                    System.out.flush()
                    solr.deleteAll(projectName)
                    println("done.")
                    System.out.flush()
                }
            }
        } else {
            val defaultDir = if (Files.exists(dataDir.resolve("core.properties"))) dataDir else dataDir.resolve("slot_a")
            solr.ensureCore(projectName, defaultDir)
            if (mode == "replace") {
                print("   Clearing existing index... ")
                System.out.flush()
                solr.deleteAll(projectName)
                println("done.")
                System.out.flush()
            } else if (mode == "replace_fact" && factName != null) {
                val escapedFact = factName.replace("\\", "\\\\").replace("\"", "\\\"")
                print("   Staging atomic replace for fact '$factName' (uncommitted deleteByQuery)... ")
                System.out.flush()
                solr.deleteByQuery(projectName, """dim_fact_type:"$escapedFact"""", commit = false)
                println("done.")
                System.out.flush()
            }
        }

        return TargetCoreHandle(
            projectName = projectName,
            targetCore = targetCore,
            stagingCore = stagingCore,
            targetSlotDir = targetSlotDir,
            isReplaceFact = (mode == "replace_fact" && factName != null)
        )
    }

    fun prepareStreamingTarget(projectName: String, dataDir: Path, mode: String): String {
        val defaultDir = if (Files.exists(dataDir.resolve("core.properties"))) dataDir else dataDir.resolve("slot_a")
        solr.ensureCore(projectName, defaultDir)
        if (mode == "replace") {
            print("   Clearing existing index... ")
            solr.deleteAll(projectName)
            println("done.")
        }
        return projectName
    }

    fun commitAndFinalize(handle: TargetCoreHandle, optimizeSegments: Int?): FinalizeResult {
        print("   Committing index (building DocValues & opening searcher)... ")
        System.out.flush()
        val commitStartNs = System.nanoTime()
        solr.commit(handle.targetCore)
        if (optimizeSegments != null && optimizeSegments > 0) {
            print("optimizing to $optimizeSegments segment(s)... ")
            System.out.flush()
            solr.optimize(handle.targetCore, optimizeSegments)
        }
        val commitSec = (System.nanoTime() - commitStartNs) / 1_000_000_000.0
        println(String.format(Locale.US, "done (%.2fs).", commitSec))
        System.out.flush()

        var swapped = false
        if (handle.stagingCore != null) {
            print("   Performing zero-downtime atomic SWAP (${handle.projectName} <-> ${handle.stagingCore})... ")
            System.out.flush()
            solr.swapCores(handle.projectName, handle.stagingCore)
            handle.targetSlotDir?.let { solr.writeRelativeCoreProperties(it, handle.projectName) }
            solr.unloadCore(handle.stagingCore, deleteData = true)
            swapped = true
            println("done!")
            System.out.flush()
        }

        return FinalizeResult(swapped, commitSec)
    }

    fun abort(handle: TargetCoreHandle) {
        if (handle.stagingCore != null) {
            runCatching { solr.unloadCore(handle.stagingCore, deleteData = true) }
        } else if (handle.isReplaceFact) {
            runCatching { solr.rollback(handle.targetCore) }
        }
    }
}
