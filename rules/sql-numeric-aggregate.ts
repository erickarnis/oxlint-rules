import { defineRule, type ESTree } from "@oxlint/plugins"

interface Options {
  /** Tagged template identifier to inspect. Defaults to "sql". */
  tag?: string
  /**
   * Whether ::bigint / ::int8 casts decode to JavaScript numbers in your driver.
   * Defaults to false (node-postgres decodes int8 as string by default).
   */
  allowBigintCast?: boolean
  /**
   * Also flag uncast count(...) calls in sql<number> templates when
   * allowBigintCast is false. Defaults to false.
   */
  includeCount?: boolean
}

const SAFE_NUMBER_TYPES =
  "(?:int|int2|int4|integer|smallint|float4|float8|real|double\\s+precision)"
const BIGINT_TYPES = "(?:int8|bigint)"

const buildTypePattern = (allowBigintCast: boolean): string =>
  allowBigintCast
    ? `(?:${SAFE_NUMBER_TYPES}|${BIGINT_TYPES})`
    : SAFE_NUMBER_TYPES

const FLOAT_CAST_ARITHMETIC =
  /::\s*(?:float4|float8|real|double\s+precision)\s*[*/+-]\s*$/i

const SQL_CLAUSE_ONLY_METHODS = new Set(["having", "where", "orderBy"])

/** Strip SQL comments and single-quoted string literals, preserving length/positions. */
const sanitizeSql = (raw: string): string =>
  raw
    .replace(/--[^\n]*/g, (m) => " ".repeat(m.length))
    .replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length))
    .replace(/'(?:''|[^'])*'/g, (m) => " ".repeat(m.length))

/** Find matching ')' for the '(' at openIdx, or -1 if unbalanced. */
const findMatchingParen = (text: string, openIdx: number): number => {
  let depth = 0
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]
    if (ch === "(") depth++
    else if (ch === ")") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** Find the enclosing '(' that wraps position idx, or -1 if at top level. */
const findEnclosingOpenParen = (text: string, idx: number): number => {
  let depth = 0
  for (let i = idx - 1; i >= 0; i--) {
    const ch = text[i]
    if (ch === ")") depth++
    else if (ch === "(") {
      if (depth === 0) return i
      depth--
    }
  }
  return -1
}

/** Advance past optional FILTER (...) and OVER (...) clauses after an aggregate call. */
const skipAggregateSuffixes = (text: string, afterCloseParen: number): number => {
  let cursor = afterCloseParen
  for (;;) {
    const rest = text.slice(cursor)
    const clause = /^\s*(?:filter|over)\s*\(/i.exec(rest)
    if (!clause) return cursor
    const openIdx = cursor + clause[0].length - 1
    const closeIdx = findMatchingParen(text, openIdx)
    if (closeIdx === -1) return cursor
    cursor = closeIdx + 1
  }
}

const isAggregateCast = (
  sql: string,
  aggStart: number,
  openParenIdx: number,
  castSuffixRe: RegExp,
  castAsEndRe: RegExp
): boolean => {
  const closeParenIdx = findMatchingParen(sql, openParenIdx)
  if (closeParenIdx === -1) return true // Malformed SQL; don't false-positive.

  // Float arithmetic on the left (e.g. x::float8 / sum(y)) promotes numeric to float8 in Postgres.
  if (FLOAT_CAST_ARITHMETIC.test(sql.slice(0, aggStart))) return true

  const afterAgg = skipAggregateSuffixes(sql, closeParenIdx + 1)
  if (castSuffixRe.test(sql.slice(afterAgg))) return true

  // Walk outward through enclosing parentheses (e.g. coalesce(sum(x), 0)::float8,
  // (SELECT sum(x) FROM ...)::int, CAST(sum(x) AS integer)).
  let cursor = aggStart
  for (;;) {
    const enclosingOpen = findEnclosingOpenParen(sql, cursor)
    if (enclosingOpen === -1) return false
    const enclosingClose = findMatchingParen(sql, enclosingOpen)
    if (enclosingClose === -1) return false

    // Check CAST(... AS <type>)
    const beforeOpen = sql.slice(0, enclosingOpen)
    if (/\bcast\s*$/i.test(beforeOpen)) {
      const inside = sql.slice(enclosingOpen + 1, enclosingClose)
      if (castAsEndRe.test(inside)) return true
    }

    // Check (...)::<type>
    if (castSuffixRe.test(sql.slice(enclosingClose + 1))) return true

    cursor = enclosingOpen
  }
}

const isNumericTypeArgument = (
  node: ESTree.TaggedTemplateExpression
): boolean => {
  const [type] = node.typeArguments?.params ?? []
  if (!type) return false
  if (type.type === "TSNumberKeyword") return true
  if (type.type === "TSUnionType") {
    return type.types.some((member) => member.type === "TSNumberKeyword")
  }
  return false
}

const isSqlOnlyClauseArgument = (
  node: ESTree.TaggedTemplateExpression
): boolean =>
  node.parent?.type === "CallExpression" &&
  node.parent.callee.type === "MemberExpression" &&
  node.parent.callee.property.type === "Identifier" &&
  SQL_CLAUSE_ONLY_METHODS.has(node.parent.callee.property.name)

/**
 * PostgreSQL returns numeric for sum() of integer columns and every avg(),
 * and int8/bigint for count(). node-postgres decodes both to strings unless cast.
 */
export const sqlNumericAggregateRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require an explicit integer or float cast on PostgreSQL numeric/bigint aggregates in sql<number> templates.",
    },
    schema: [
      {
        type: "object",
        properties: {
          tag: { type: "string" },
          allowBigintCast: { type: "boolean" },
          includeCount: { type: "boolean" },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      uncast:
        "PostgreSQL {{fn}}() returns {{pgType}}, which decodes to a string. Cast the result (::int or ::float8) so {{tag}}<number> is true.",
    },
  },
  create(context) {
    const rawOptions = context.options[0] as Options | undefined
    const tag = rawOptions?.tag ?? "sql"
    const allowBigintCast = rawOptions?.allowBigintCast ?? false
    const includeCount = (rawOptions?.includeCount ?? false) && !allowBigintCast

    const typePattern = buildTypePattern(allowBigintCast)
    const castSuffixRe = new RegExp(`^\\s*::\\s*${typePattern}\\b`, "i")
    const castAsEndRe = new RegExp(`\\bas\\s+${typePattern}\\s*$`, "i")
    const aggRe = includeCount
      ? /\b(sum|avg|count)\s*\(/gi
      : /\b(sum|avg)\s*\(/gi

    return {
      TaggedTemplateExpression(node) {
        if (node.tag.type !== "Identifier" || node.tag.name !== tag) return
        if (!isNumericTypeArgument(node)) return
        if (isSqlOnlyClauseArgument(node)) return

        const rawSql = node.quasi.quasis
          .map((part) => part.value.raw)
          .join(" __expr__ ")
        const sql = sanitizeSql(rawSql)

        aggRe.lastIndex = 0
        for (const match of sql.matchAll(aggRe)) {
          const fn = (match[1] ?? "sum").toLowerCase()
          const aggStart = match.index
          const openParenIdx = aggStart + match[0].length - 1
          if (
            !isAggregateCast(sql, aggStart, openParenIdx, castSuffixRe, castAsEndRe)
          ) {
            context.report({
              node,
              messageId: "uncast",
              data: {
                fn,
                pgType: fn === "count" ? "bigint" : "numeric",
                tag,
              },
            })
            return
          }
        }
      },
    }
  },
})
