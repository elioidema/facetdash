package com.facetdash.flow

import com.fasterxml.jackson.core.JsonGenerator

data class CompiledMapping(
    val fieldNames: List<String>,
    val evaluators: List<(Array<String>) -> Any?>,
    val filterFn: ((Array<String>) -> Boolean)?
)

enum class MapOutcome {
    WRITTEN,
    FILTERED
}

/**
 * Single authoritative row-to-Solr-JSON document mapper shared by both batch and streaming sinks.
 * Eliminates emitRow / emitStreamRow duplication and unifies referenced-key extraction with
 * [ExpressionCompiler].
 */
class DocumentMapper(
    val config: FlowConfig,
    val factName: String?,
    private val enricher: HierarchyEnricher,
    private val rowTransform: RowTransform?
) {
    val needsDocMap: Boolean = (rowTransform != null) || !enricher.isEmpty || (factName != null)

    fun compile(headerIndex: Map<String, Int>): CompiledMapping {
        val fieldNames = ArrayList<String>(config.mapping.size)
        val evaluators = ArrayList<(Array<String>) -> Any?>(config.mapping.size)
        for ((solrField, expr) in config.mapping) {
            fieldNames.add(solrField)
            evaluators.add(ExpressionCompiler.compile(expr, headerIndex))
        }
        val filterFn = config.filter?.let { ExpressionCompiler.compileFilter(it, headerIndex) }
        return CompiledMapping(fieldNames, evaluators, filterFn)
    }

    fun newDocMap(fieldCount: Int): LinkedHashMap<String, Any?>? =
        if (needsDocMap) LinkedHashMap(fieldCount * 2) else null

    /**
     * Collects all field/key names referenced in mapping expressions and filter predicates
     * via [ExpressionCompiler] (single source of truth).
     */
    fun extractReferencedKeys(): List<String> {
        val keys = LinkedHashSet<String>()
        for (expr in config.mapping.values) {
            keys.addAll(ExpressionCompiler.extractKeys(expr))
        }
        config.filter?.let { keys.addAll(ExpressionCompiler.extractFilterKeys(it)) }
        return keys.toList()
    }

    /**
     * Evaluates filter, mapping expressions, optional Java RowTransform, hierarchy enrichments,
     * and multi-fact namespacing, then writes the resulting Solr JSON object to [gen].
     */
    fun writeRow(
        gen: JsonGenerator,
        mapping: CompiledMapping,
        rowBuffer: Array<String>,
        docMap: LinkedHashMap<String, Any?>?
    ): MapOutcome {
        val filterFn = mapping.filterFn
        if (filterFn != null && !filterFn(rowBuffer)) {
            return MapOutcome.FILTERED
        }

        val fieldNames = mapping.fieldNames
        val evaluators = mapping.evaluators

        if (needsDocMap && docMap != null) {
            docMap.clear()
            for (f in fieldNames.indices) {
                val value = evaluators[f](rowBuffer)
                if (value != null) docMap[fieldNames[f]] = value
            }
            if (rowTransform != null && !rowTransform.transform(docMap)) {
                return MapOutcome.FILTERED
            }
            if (!enricher.isEmpty) {
                enricher.enrich(docMap)
            }
            if (factName != null) {
                docMap.putIfAbsent("dim_fact_type", factName)
                val rawId = docMap["id"]?.toString()
                if (!rawId.isNullOrEmpty() && !rawId.startsWith("$factName::")) {
                    docMap["id"] = "$factName::$rawId"
                }
            }
            gen.writeStartObject()
            for ((k, v) in docMap) {
                if (v != null) writeJsonValue(gen, k, v)
            }
            gen.writeEndObject()
        } else {
            val values = arrayOfNulls<Any>(fieldNames.size)
            for (f in fieldNames.indices) {
                values[f] = evaluators[f](rowBuffer)
            }
            gen.writeStartObject()
            for (f in fieldNames.indices) {
                val value = values[f] ?: continue
                writeJsonValue(gen, fieldNames[f], value)
            }
            gen.writeEndObject()
        }
        return MapOutcome.WRITTEN
    }

    companion object {
        fun writeJsonValue(gen: JsonGenerator, field: String, value: Any) {
            when (value) {
                is String -> gen.writeStringField(field, value)
                is Double -> gen.writeNumberField(field, value)
                is Long -> gen.writeNumberField(field, value)
                is Int -> gen.writeNumberField(field, value)
                is Boolean -> gen.writeBooleanField(field, value)
                is List<*> -> {
                    if (value.isEmpty()) return
                    gen.writeArrayFieldStart(field)
                    for (item in value) {
                        if (item != null) gen.writeString(item.toString())
                    }
                    gen.writeEndArray()
                }
                else -> gen.writeStringField(field, value.toString())
            }
        }
    }
}
