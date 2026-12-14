package com.facetdash.flow

import java.time.LocalDate
import java.time.LocalDateTime
import java.time.Year
import java.time.YearMonth
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import kotlin.math.abs
import kotlin.math.pow
import kotlin.math.round

/**
 * Pre-compiles declarative flow.yaml mapping and filter expressions into fast lambdas
 * operating directly on column indices (zero regex overhead per row for 5M+ rows).
 * Also provides authoritative referenced-key extraction sharing the exact same parser
 * so JSONL/command key extraction and validator checks can never diverge from compilation.
 */
object ExpressionCompiler {

    private val colRefRegex = Regex("""^\$\{([^}]+)}$""")
    private val funcRegex = Regex("""^([a-zA-Z_][a-zA-Z0-9_]*)\((.*)\)$""")
    private val templateVarRegex = Regex("""\$\{([^}]+)}""")
    private val comparisonRegex = Regex("""^(.+?)\s*(==|!=|>=|<=|>|<)\s*(.+)$""")
    private val numericFuncPrefixRegex = Regex("""\b(?:double|long|int|round|abs)\s*\(""", RegexOption.IGNORE_CASE)

    /**
     * Extracts all column/field keys referenced by a mapping expression using the same
     * AST rules as [compile]. Handles nested function calls, `round`, `abs`, arithmetic,
     * and `${field}` templates accurately without picking up string/number literals.
     */
    fun extractKeys(expr: String): Set<String> {
        val out = LinkedHashSet<String>()
        collectKeys(expr, out)
        return out
    }

    /**
     * Extracts all column/field keys referenced by a filter expression (including `&&` / `||`).
     */
    fun extractFilterKeys(filterExpr: String): Set<String> {
        val out = LinkedHashSet<String>()
        collectFilterKeys(filterExpr, out)
        return out
    }

    private fun collectFilterKeys(filterExpr: String, out: MutableSet<String>) {
        val trimmed = stripOuterParens(filterExpr.trim())
        val orParts = splitLogical(trimmed, "||")
        if (orParts.size > 1) {
            orParts.forEach { collectFilterKeys(it, out) }
            return
        }
        val andParts = splitLogical(trimmed, "&&")
        if (andParts.size > 1) {
            andParts.forEach { collectFilterKeys(it, out) }
            return
        }
        val m = comparisonRegex.matchEntire(trimmed) ?: return
        collectKeys(m.groupValues[1].trim(), out)
        collectKeys(m.groupValues[3].trim(), out)
    }

    private fun collectKeys(expr: String, out: MutableSet<String>) {
        val trimmed = stripOuterParens(expr.trim())
        if (trimmed.isEmpty()) return

        // 1. Direct column reference: ${col}
        colRefRegex.matchEntire(trimmed)?.let { m ->
            val key = m.groupValues[1].trim()
            if (key.isNotEmpty()) out.add(key)
            return
        }

        // 2. Single balanced function call
        funcRegex.matchEntire(trimmed)?.let { m ->
            if (isBalancedSingleCall(trimmed)) {
                val fnName = m.groupValues[1].trim().lowercase()
                val args = splitArgs(m.groupValues[2].trim())
                collectFunctionKeys(fnName, args, out)
                return
            }
        }

        // 3. String template containing ${...} (checked before arithmetic so "ORD-${id}" isn't parsed as subtraction)
        if (isStringTemplate(trimmed)) {
            for (m in templateVarRegex.findAll(trimmed)) {
                val key = m.groupValues[1].trim()
                if (key.isNotEmpty()) out.add(key)
            }
            return
        }

        // 4. Binary arithmetic expression
        findTopLevelOperator(trimmed, charArrayOf('+', '-'))?.let { (opIdx, _) ->
            collectNumericKeys(trimmed.substring(0, opIdx).trim(), out)
            collectNumericKeys(trimmed.substring(opIdx + 1).trim(), out)
            return
        }
        findTopLevelOperator(trimmed, charArrayOf('*', '/'))?.let { (opIdx, _) ->
            collectNumericKeys(trimmed.substring(0, opIdx).trim(), out)
            collectNumericKeys(trimmed.substring(opIdx + 1).trim(), out)
            return
        }

        // 5. Fallback string template containing ${...}
        if (trimmed.contains("\${")) {
            for (m in templateVarRegex.findAll(trimmed)) {
                val key = m.groupValues[1].trim()
                if (key.isNotEmpty()) out.add(key)
            }
        }
    }

    private fun collectFunctionKeys(fnName: String, args: List<String>, out: MutableSet<String>) {
        when (fnName) {
            "double", "long", "int", "bool", "split", "isodate", "truncdate", "datetrunc" -> {
                args.firstOrNull()?.let { a ->
                    val col = unquote(a)
                    if (col.isNotEmpty()) out.add(col)
                }
            }
            "hierarchy" -> {
                for (a in args) {
                    val col = unquote(a)
                    if (col.isNotEmpty()) out.add(col)
                }
            }
            "lower", "upper", "trim", "replace" -> {
                args.firstOrNull()?.let { collectArgOrColKeys(it, out) }
            }
            "coalesce", "concat" -> {
                for (a in args) collectArgOrColKeys(a, out)
            }
            "round", "abs" -> {
                args.firstOrNull()?.let { collectNumericKeys(it, out) }
            }
            else -> {
                for (a in args) collectArgOrColKeys(a, out)
            }
        }
    }

    private fun collectArgOrColKeys(arg: String, out: MutableSet<String>) {
        val t = arg.trim()
        if (t.isEmpty()) return
        if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith("\"") && t.endsWith("\""))) return
        if (colRefRegex.matches(t)) {
            collectKeys(t, out)
            return
        }
        if (t.contains('(') || t.contains("\${") ||
            findTopLevelOperator(t, charArrayOf('+', '-')) != null ||
            findTopLevelOperator(t, charArrayOf('*', '/')) != null
        ) {
            collectKeys(t, out)
            return
        }
        if (t.toDoubleOrNull() != null && t.toIntOrNull() == null) return
        out.add(t)
    }

    private fun collectNumericKeys(expr: String, out: MutableSet<String>) {
        val t = expr.trim()
        if (t.isEmpty() || t.toDoubleOrNull() != null) return
        collectKeys(t, out)
    }

    fun compile(expr: String, headerIndex: Map<String, Int>): (Array<String>) -> Any? {
        val trimmed = stripOuterParens(expr.trim())

        // 1. Direct column reference: ${col} or ${0} (headerless index)
        colRefRegex.matchEntire(trimmed)?.let { m ->
            val idx = requireCol(m.groupValues[1].trim(), headerIndex)
            return { row -> row.getOrNull(idx)?.takeIf { it.isNotEmpty() } }
        }

        // 2. Single balanced function call (checked before binary arithmetic so args aren't split)
        funcRegex.matchEntire(trimmed)?.let { m ->
            if (isBalancedSingleCall(trimmed)) {
                val fnName = m.groupValues[1].trim()
                val argsStr = m.groupValues[2].trim()
                return compileFunction(fnName, splitArgs(argsStr), headerIndex)
            }
        }

        // 3. String template containing ${...} (checked before binary arithmetic so "ORD-${id}" or "${a}-${b}" stay strings)
        if (isStringTemplate(trimmed)) {
            return compileTemplate(trimmed, headerIndex)
        }

        // 4. Arithmetic expression with standard operator precedence (+,- lowest; *,/ higher)
        findTopLevelOperator(trimmed, charArrayOf('+', '-'))?.let { (opIdx, op) ->
            val left = compileNumeric(trimmed.substring(0, opIdx).trim(), headerIndex)
            val right = compileNumeric(trimmed.substring(opIdx + 1).trim(), headerIndex)
            return if (op == '+') { row -> left(row) + right(row) } else { row -> left(row) - right(row) }
        }
        findTopLevelOperator(trimmed, charArrayOf('*', '/'))?.let { (opIdx, op) ->
            val left = compileNumeric(trimmed.substring(0, opIdx).trim(), headerIndex)
            val right = compileNumeric(trimmed.substring(opIdx + 1).trim(), headerIndex)
            return if (op == '*') {
                { row -> left(row) * right(row) }
            } else {
                { row ->
                    val r = right(row)
                    if (r == 0.0) 0.0 else left(row) / r
                }
            }
        }

        // 5. Fallback string template containing ${...}
        if (trimmed.contains("\${")) {
            return compileTemplate(trimmed, headerIndex)
        }

        // 5. Numeric or string literal
        trimmed.toDoubleOrNull()?.let { num -> return { num } }
        val unquoted = trimmed.removeSurrounding("'").removeSurrounding("\"")
        return { unquoted }
    }

    private fun isStringTemplate(expr: String): Boolean {
        if (!expr.contains("\${")) return false
        return !numericFuncPrefixRegex.containsMatchIn(expr)
    }

    private fun compileTemplate(expr: String, headerIndex: Map<String, Int>): (Array<String>) -> Any? {
        val parts = mutableListOf<(Array<String>) -> String>()
        var lastEnd = 0
        for (m in templateVarRegex.findAll(expr)) {
            if (m.range.first > lastEnd) {
                val literal = expr.substring(lastEnd, m.range.first)
                parts.add { literal }
            }
            val idx = requireCol(m.groupValues[1].trim(), headerIndex)
            parts.add { row -> row.getOrNull(idx) ?: "" }
            lastEnd = m.range.last + 1
        }
        if (lastEnd < expr.length) {
            val tail = expr.substring(lastEnd)
            parts.add { tail }
        }
        return { row ->
            val sb = StringBuilder()
            for (p in parts) sb.append(p(row))
            sb.toString().trim().takeIf { it.isNotEmpty() }
        }
    }

    /**
     * Compiles a row filter predicate such as:
     *   "long(quantity) > 0"
     *   "${region} != 'Test'"
     *   "double(unit_price) >= 10 && long(quantity) > 0"
     *   "(long(a) == 1 || long(b) == 1) && ${status} != 'CANCELLED'"
     */
    fun compileFilter(filterExpr: String, headerIndex: Map<String, Int>): (Array<String>) -> Boolean {
        val trimmed = stripOuterParens(filterExpr.trim())
        // Standard boolean precedence: split || (lower) before && (higher)
        val orParts = splitLogical(trimmed, "||")
        if (orParts.size > 1) {
            val preds = orParts.map { compileFilter(it, headerIndex) }
            return { row -> preds.any { it(row) } }
        }
        val andParts = splitLogical(trimmed, "&&")
        if (andParts.size > 1) {
            val preds = andParts.map { compileFilter(it, headerIndex) }
            return { row -> preds.all { it(row) } }
        }

        val m = comparisonRegex.matchEntire(trimmed)
            ?: error("Invalid filter expression '$filterExpr'. Expected comparison like 'long(qty) > 0' or '\${status} != \"CANCELLED\"'.")
        val leftFn = compile(m.groupValues[1].trim(), headerIndex)
        val op = m.groupValues[2]
        val rightFn = compile(m.groupValues[3].trim(), headerIndex)

        return { row ->
            val l = leftFn(row)
            val r = rightFn(row)
            when (op) {
                "==" -> compareValuesEqual(l, r)
                "!=" -> !compareValuesEqual(l, r)
                ">" -> toDouble(l) > toDouble(r)
                ">=" -> toDouble(l) >= toDouble(r)
                "<" -> toDouble(l) < toDouble(r)
                "<=" -> toDouble(l) <= toDouble(r)
                else -> false
            }
        }
    }

    private fun compileFunction(
        fnName: String,
        args: List<String>,
        headerIndex: Map<String, Int>
    ): (Array<String>) -> Any? {
        return when (fnName.lowercase()) {
            "double" -> {
                require(args.isNotEmpty()) { "double() requires 1 argument" }
                val idx = requireCol(unquote(args[0]), headerIndex)
                val fn: (Array<String>) -> Any? = { row -> row.getOrNull(idx)?.trim()?.toDoubleOrNull() ?: 0.0 }
                fn
            }
            "long", "int" -> {
                require(args.isNotEmpty()) { "$fnName() requires 1 argument" }
                val idx = requireCol(unquote(args[0]), headerIndex)
                val fn: (Array<String>) -> Any? = { row -> row.getOrNull(idx)?.trim()?.toLongOrNull() ?: 0L }
                fn
            }
            "bool" -> {
                require(args.isNotEmpty()) { "bool() requires 1 argument" }
                val idx = requireCol(unquote(args[0]), headerIndex)
                val fn: (Array<String>) -> Any? = { row ->
                    val v = row.getOrNull(idx)?.trim()?.lowercase()
                    v == "true" || v == "1" || v == "yes" || v == "y"
                }
                fn
            }
            "lower" -> {
                require(args.isNotEmpty()) { "lower() requires 1 argument" }
                val inner = compileArgOrCol(args[0], headerIndex)
                val fn: (Array<String>) -> Any? = { row -> inner(row)?.toString()?.lowercase() }
                fn
            }
            "upper" -> {
                require(args.isNotEmpty()) { "upper() requires 1 argument" }
                val inner = compileArgOrCol(args[0], headerIndex)
                val fn: (Array<String>) -> Any? = { row -> inner(row)?.toString()?.uppercase() }
                fn
            }
            "trim" -> {
                require(args.isNotEmpty()) { "trim() requires 1 argument" }
                val inner = compileArgOrCol(args[0], headerIndex)
                val fn: (Array<String>) -> Any? = { row -> inner(row)?.toString()?.trim()?.takeIf { it.isNotEmpty() } }
                fn
            }
            "coalesce" -> {
                require(args.isNotEmpty()) { "coalesce() requires at least 1 argument" }
                val fns = args.map { compileArgOrCol(it, headerIndex) }
                val fn: (Array<String>) -> Any? = { row ->
                    var found: Any? = null
                    for (f in fns) {
                        val v = f(row)
                        if (v != null && v.toString().isNotBlank()) {
                            found = v
                            break
                        }
                    }
                    found
                }
                fn
            }
            "concat" -> {
                require(args.isNotEmpty()) { "concat() requires at least 1 argument" }
                val fns = args.map { compileArgOrCol(it, headerIndex) }
                val fn: (Array<String>) -> Any? = { row ->
                    val sb = StringBuilder()
                    for (f in fns) {
                        val v = f(row)
                        if (v != null) sb.append(v)
                    }
                    sb.toString().takeIf { it.isNotEmpty() }
                }
                fn
            }
            "replace" -> {
                require(args.size >= 3) { "replace() requires 3 arguments: replace(field, target, replacement)" }
                val inner = compileArgOrCol(args[0], headerIndex)
                val target = unquote(args[1])
                val repl = unquote(args[2])
                val fn: (Array<String>) -> Any? = { row -> inner(row)?.toString()?.replace(target, repl) }
                fn
            }
            "round" -> {
                require(args.isNotEmpty()) { "round() requires at least 1 argument" }
                val inner = compileNumeric(args[0], headerIndex)
                val decimals = if (args.size > 1) args[1].trim().toInt() else 2
                val factor = 10.0.pow(decimals)
                val fn: (Array<String>) -> Any? = { row -> round(inner(row) * factor) / factor }
                fn
            }
            "abs" -> {
                require(args.isNotEmpty()) { "abs() requires 1 argument" }
                val inner = compileNumeric(args[0], headerIndex)
                val fn: (Array<String>) -> Any? = { row -> abs(inner(row)) }
                fn
            }
            "hierarchy" -> {
                require(args.isNotEmpty()) { "hierarchy() requires at least 1 column argument" }
                val indices = args.map { requireCol(unquote(it), headerIndex) }.toIntArray()
                val fn: (Array<String>) -> Any? = { row -> buildHierarchyPaths(indices, row) }
                fn
            }
            "split" -> {
                require(args.isNotEmpty()) { "split() requires at least 1 argument" }
                val idx = requireCol(unquote(args[0]), headerIndex)
                val delim = if (args.size > 1) unquote(args[1]) else ";"
                val fn: (Array<String>) -> Any? = { row ->
                    val raw = row.getOrNull(idx)
                    if (raw.isNullOrBlank()) null
                    else raw.split(delim).map { it.trim() }.filter { it.isNotEmpty() }
                }
                fn
            }
            "isodate" -> {
                require(args.isNotEmpty()) { "isoDate() requires at least 1 argument" }
                val idx = requireCol(unquote(args[0]), headerIndex)
                val pattern = if (args.size > 1) unquote(args[1]) else "yyyy-MM-dd"
                val hasTime = pattern.contains('H') || pattern.contains('h')
                val hasDay = pattern.contains('d')
                val hasMonth = pattern.contains('M')
                val formatter = DateTimeFormatter.ofPattern(pattern)
                if (pattern == "yyyy-MM-dd") {
                    val fn: (Array<String>) -> Any? = { row ->
                        val raw = row.getOrNull(idx)?.trim()
                        if (raw != null && raw.length == 10 && raw[4] == '-' && raw[7] == '-') {
                            "${raw}T00:00:00Z"
                        } else if (!raw.isNullOrEmpty()) {
                            LocalDate.parse(raw, formatter).atStartOfDay(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
                        } else null
                    }
                    fn
                } else if (hasTime) {
                    val fn: (Array<String>) -> Any? = { row ->
                        val raw = row.getOrNull(idx)?.trim()
                        if (raw.isNullOrEmpty()) null
                        else LocalDateTime.parse(raw, formatter).atOffset(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
                    }
                    fn
                } else if (!hasDay && hasMonth) {
                    val fn: (Array<String>) -> Any? = { row ->
                        val raw = row.getOrNull(idx)?.trim()
                        if (raw.isNullOrEmpty()) null
                        else YearMonth.parse(raw, formatter).atDay(1).atStartOfDay(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
                    }
                    fn
                } else if (!hasDay && !hasMonth) {
                    val fn: (Array<String>) -> Any? = { row ->
                        val raw = row.getOrNull(idx)?.trim()
                        if (raw.isNullOrEmpty()) null
                        else Year.parse(raw, formatter).atDay(1).atStartOfDay(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
                    }
                    fn
                } else {
                    val fn: (Array<String>) -> Any? = { row ->
                        val raw = row.getOrNull(idx)?.trim()
                        if (raw.isNullOrEmpty()) null
                        else LocalDate.parse(raw, formatter).atStartOfDay(ZoneOffset.UTC).format(DateTimeFormatter.ISO_INSTANT)
                    }
                    fn
                }
            }
            "truncdate", "datetrunc" -> {
                require(args.size >= 2) { "$fnName() requires at least 2 arguments: $fnName(field, grain[, pattern])" }
                val idx = requireCol(unquote(args[0]), headerIndex)
                val grain = unquote(args[1]).lowercase()
                require(grain in setOf("year", "quarter", "month", "week", "day")) {
                    "Unsupported truncDate grain '$grain'. Expected: year, quarter, month, week, or day."
                }
                val pattern = if (args.size > 2) unquote(args[2]) else "yyyy-MM-dd"
                val formatter = DateTimeFormatter.ofPattern(pattern)
                val hasDay = pattern.contains('d')
                val hasMonth = pattern.contains('M')
                val fn: (Array<String>) -> Any? = { row ->
                    val raw = row.getOrNull(idx)?.trim()
                    if (raw.isNullOrEmpty()) {
                        null
                    } else {
                        val date = when {
                            pattern == "yyyy-MM-dd" && raw.length >= 10 && raw[4] == '-' && raw[7] == '-' ->
                                LocalDate.parse(raw.substring(0, 10))
                            !hasDay && hasMonth -> YearMonth.parse(raw, formatter).atDay(1)
                            !hasDay && !hasMonth -> Year.parse(raw, formatter).atDay(1)
                            else -> LocalDate.parse(raw, formatter)
                        }
                        HierarchyEnricher.truncateDate(date, grain)
                            .atStartOfDay(ZoneOffset.UTC)
                            .format(DateTimeFormatter.ISO_INSTANT)
                    }
                }
                fn
            }
            else -> error("Unknown mapping function: $fnName")
        }
    }

    private fun compileArgOrCol(arg: String, headerIndex: Map<String, Int>): (Array<String>) -> Any? {
        val t = arg.trim()
        if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith("\"") && t.endsWith("\""))) {
            val lit = t.substring(1, t.length - 1)
            return { lit }
        }
        if (headerIndex.containsKey(t) || t.toIntOrNull() != null) {
            val idx = requireCol(t, headerIndex)
            return { row -> row.getOrNull(idx)?.takeIf { it.isNotEmpty() } }
        }
        return compile(t, headerIndex)
    }

    private fun compileNumeric(expr: String, headerIndex: Map<String, Int>): (Array<String>) -> Double {
        expr.toDoubleOrNull()?.let { c -> return { c } }
        val compiled = compile(expr, headerIndex)
        return { row -> toDouble(compiled(row)) }
    }

    private fun toDouble(v: Any?): Double = when (v) {
        is Number -> v.toDouble()
        is String -> v.trim().toDoubleOrNull() ?: 0.0
        else -> 0.0
    }

    private fun compareValuesEqual(a: Any?, b: Any?): Boolean {
        if (a == null && b == null) return true
        if (a == null || b == null) return false
        if (a is Number && b is Number) return a.toDouble() == b.toDouble()
        return a.toString() == b.toString()
    }

    fun buildHierarchyPaths(indices: IntArray, row: Array<String>): List<String> {
        val result = ArrayList<String>(indices.size)
        val path = StringBuilder()
        var depth = 0
        for (idx in indices) {
            val part = row.getOrNull(idx)?.trim()
            if (part.isNullOrEmpty()) break
            if (depth > 0) path.append('/')
            path.append(part)
            result.add("$depth/$path")
            depth++
        }
        return result
    }

    private fun stripOuterParens(s: String): String {
        var cur = s
        while (cur.startsWith('(') && cur.endsWith(')') && isBalancedSingleCall("f$cur")) {
            cur = cur.substring(1, cur.length - 1).trim()
        }
        return cur
    }

    private fun findTopLevelOperator(s: String, ops: CharArray): Pair<Int, Char>? {
        var depth = 0
        var braceDepth = 0
        var inQuotes = false
        var quoteChar = '\''
        // Scan right-to-left for left-associativity (a - b - c == (a - b) - c)
        for (i in s.length - 1 downTo 1) {
            val ch = s[i]
            if (!inQuotes && (ch == '\'' || ch == '"')) {
                inQuotes = true
                quoteChar = ch
            } else if (inQuotes && ch == quoteChar) {
                inQuotes = false
            } else if (!inQuotes) {
                when (ch) {
                    ')' -> depth++
                    '(' -> depth--
                    '}' -> braceDepth++
                    '{' -> if (braceDepth > 0) braceDepth--
                    else -> if (depth == 0 && braceDepth == 0 && ops.contains(ch)) {
                        // Avoid splitting inside ${...} or unary minus at start
                        val prev = s.substring(0, i).trimEnd()
                        if (prev.isNotEmpty() && prev.last() !in charArrayOf('+', '-', '*', '/', '(', ',')) {
                            return i to ch
                        }
                    }
                }
            }
        }
        return null
    }

    private fun splitLogical(s: String, sep: String): List<String> {
        val result = mutableListOf<String>()
        var depth = 0
        var inQuotes = false
        var quoteChar = '\''
        var start = 0
        var i = 0
        while (i < s.length) {
            val ch = s[i]
            if (!inQuotes && (ch == '\'' || ch == '"')) {
                inQuotes = true; quoteChar = ch
            } else if (inQuotes && ch == quoteChar) {
                inQuotes = false
            } else if (!inQuotes) {
                if (ch == '(') depth++
                else if (ch == ')') depth--
                else if (depth == 0 && s.startsWith(sep, i)) {
                    result.add(s.substring(start, i).trim())
                    i += sep.length
                    start = i
                    continue
                }
            }
            i++
        }
        result.add(s.substring(start).trim())
        return result
    }

    private fun isBalancedSingleCall(s: String): Boolean {
        val openIdx = s.indexOf('(')
        if (openIdx < 0 || !s.endsWith(')')) return false
        var depth = 0
        var inQuotes = false
        var quoteChar = '\''
        for (i in openIdx until s.length) {
            val ch = s[i]
            if (!inQuotes && (ch == '\'' || ch == '"')) {
                inQuotes = true; quoteChar = ch
            } else if (inQuotes && ch == quoteChar) {
                inQuotes = false
            } else if (!inQuotes) {
                when (ch) {
                    '(' -> depth++
                    ')' -> {
                        depth--
                        if (depth == 0 && i < s.length - 1) return false
                    }
                }
            }
        }
        return depth == 0
    }

    private fun splitArgs(argsStr: String): List<String> {
        if (argsStr.isEmpty()) return emptyList()
        val result = mutableListOf<String>()
        val current = StringBuilder()
        var inQuotes = false
        var quoteChar = '\''
        var depth = 0
        for (ch in argsStr) {
            if (!inQuotes && (ch == '\'' || ch == '"')) {
                inQuotes = true; quoteChar = ch; current.append(ch)
            } else if (inQuotes && ch == quoteChar) {
                inQuotes = false; current.append(ch)
            } else if (!inQuotes) {
                if (ch == '(') { depth++; current.append(ch) }
                else if (ch == ')') { depth--; current.append(ch) }
                else if (ch == ',' && depth == 0) {
                    result.add(current.toString().trim())
                    current.setLength(0)
                } else {
                    current.append(ch)
                }
            } else {
                current.append(ch)
            }
        }
        if (current.isNotEmpty()) result.add(current.toString().trim())
        return result
    }

    private fun unquote(s: String): String =
        s.trim().removeSurrounding("'").removeSurrounding("\"").removePrefix("\${").removeSuffix("}")

    private fun requireCol(colName: String, headerIndex: Map<String, Int>): Int {
        headerIndex[colName]?.let { return it }
        colName.toIntOrNull()?.let { idx -> if (idx >= 0) return idx }
        error("Column '$colName' not found in source fields: ${headerIndex.keys}")
    }
}
