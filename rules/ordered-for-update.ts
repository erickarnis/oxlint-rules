import { defineRule, type ESTree } from "@oxlint/plugins"

const LOCK_METHODS = new Set(["forUpdate", "forNoKeyUpdate"])
const ORDER_METHODS = new Set(["orderBy", "orderByRaw"])
const SINGLE_ROW_METHODS = new Set([
  "executeTakeFirst",
  "executeTakeFirstOrThrow",
  "first",
  "single",
  "maybeSingle",
])

interface ChainInfo {
  methods: Set<string>
  hasLimitOne: boolean
}

const inspectChain = (node: ESTree.Node): ChainInfo => {
  const methods = new Set<string>()
  let hasLimitOne = false
  let current: ESTree.Node = node

  while (current.type === "CallExpression") {
    if (
      current.callee.type === "MemberExpression" &&
      current.callee.property.type === "Identifier"
    ) {
      const name = current.callee.property.name
      methods.add(name)
      if (
        name === "limit" &&
        current.arguments.length === 1 &&
        current.arguments[0]?.type === "Literal" &&
        current.arguments[0].value === 1
      ) {
        hasLimitOne = true
      }
      current = current.callee.object
    } else {
      break
    }
  }

  return { methods, hasLimitOne }
}

const isOutermostChainCall = (node: ESTree.CallExpression): boolean =>
  !(
    node.parent.type === "MemberExpression" &&
    node.parent.object === node &&
    node.parent.parent.type === "CallExpression" &&
    node.parent.parent.callee === node.parent
  )

const isPassedToWrapper = (
  node: ESTree.CallExpression,
  wrappers: Set<string>
): boolean => {
  if (wrappers.size === 0) return false
  const parent = node.parent
  if (parent.type !== "CallExpression" || parent.arguments[0] !== node) {
    return false
  }
  if (parent.callee.type === "Identifier") {
    return wrappers.has(parent.callee.name)
  }
  if (
    parent.callee.type === "MemberExpression" &&
    parent.callee.property.type === "Identifier"
  ) {
    return wrappers.has(parent.callee.property.name)
  }
  return false
}

/**
 * Multi-row SELECT ... FOR UPDATE without ORDER BY can acquire row locks in
 * conflicting orders across concurrent transactions and deadlock PostgreSQL.
 */
export const orderedForUpdateRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require .orderBy() on multi-row .forUpdate() / .forNoKeyUpdate() queries to prevent lock-order deadlocks.",
    },
    schema: [
      {
        type: "object",
        properties: {
          wrappers: {
            type: "array",
            items: { type: "string" },
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      unordered:
        "Multi-row FOR UPDATE queries must call .orderBy(...) so concurrent transactions lock rows in a deterministic order.",
    },
  },
  create(context) {
    const raw: unknown = context.options[0]
    const configuredWrappers =
      typeof raw === "object" &&
      raw !== null &&
      "wrappers" in raw &&
      Array.isArray(raw.wrappers)
        ? raw.wrappers.filter((w): w is string => typeof w === "string")
        : []
    const wrappers = new Set(configuredWrappers)

    return {
      CallExpression(node) {
        if (!isOutermostChainCall(node)) return
        const { methods, hasLimitOne } = inspectChain(node)

        const hasLock = [...LOCK_METHODS].some((m) => methods.has(m))
        if (!hasLock) return

        const isExecuted =
          methods.has("execute") || isPassedToWrapper(node, wrappers)
        if (!isExecuted) return

        if (hasLimitOne) return
        if ([...SINGLE_ROW_METHODS].some((m) => methods.has(m))) return
        if ([...ORDER_METHODS].some((m) => methods.has(m))) return

        context.report({ node, messageId: "unordered" })
      },
    }
  },
})
