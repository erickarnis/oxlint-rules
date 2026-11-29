import { defineRule, type ESTree } from "@oxlint/plugins"

interface ScopeFrame {
  pools: Map<string, ESTree.Node>
  handled: Set<string>
}

const DEFAULT_PACKAGES = ["pg", "pg-pool"]
const LISTENER_METHODS = new Set(["on", "addListener", "once"])

const isErrorListenerCall = (node: ESTree.Node): boolean =>
  node.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  node.callee.property.type === "Identifier" &&
  LISTENER_METHODS.has(node.callee.property.name) &&
  node.arguments[0]?.type === "Literal" &&
  node.arguments[0].value === "error"

const hasChainedErrorListener = (node: ESTree.NewExpression): boolean => {
  let current: ESTree.Node = node
  while (
    current.parent.type === "MemberExpression" &&
    current.parent.object === current &&
    current.parent.parent.type === "CallExpression" &&
    current.parent.parent.callee === current.parent
  ) {
    const call: ESTree.CallExpression = current.parent.parent
    if (isErrorListenerCall(call)) return true
    current = call
  }
  return false
}

const getReceiverKey = (node: ESTree.Node): string | undefined => {
  if (node.type === "Identifier") return node.name
  if (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "ThisExpression" &&
    node.property.type === "Identifier"
  ) {
    return `this.${node.property.name}`
  }
  return undefined
}

/**
 * In node-postgres, an idle Pool client error emits an 'error' event that
 * becomes an uncaught exception unless the Pool has an 'error' listener.
 */
export const pgPoolErrorHandlerRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require an 'error' event listener whenever constructing a node-postgres Pool.",
    },
    schema: [
      {
        type: "object",
        properties: {
          packages: {
            type: "array",
            items: { type: "string" },
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      missing:
        "Attach pool.on('error', ...) immediately after new Pool(...) so idle backend errors do not crash the process.",
    },
  },
  create(context) {
    const raw: unknown = context.options[0]
    const configuredPackages =
      typeof raw === "object" &&
      raw !== null &&
      "packages" in raw &&
      Array.isArray(raw.packages)
        ? raw.packages.filter((p): p is string => typeof p === "string")
        : DEFAULT_PACKAGES
    const packages = new Set(configuredPackages)

    const poolConstructors = new Set<string>()
    const pgNamespaces = new Set<string>()
    const scopes: ScopeFrame[] = []

    const pushScope = () => {
      scopes.push({ pools: new Map(), handled: new Set() })
    }

    const popScope = () => {
      const frame = scopes.pop()
      if (!frame) return
      for (const [key, node] of frame.pools) {
        if (!frame.handled.has(key)) {
          context.report({ node, messageId: "missing" })
        }
      }
    }

    const recordPool = (key: string, node: ESTree.Node) => {
      const current = scopes.at(-1)
      if (!current) return
      const existing = current.pools.get(key)
      if (existing && !current.handled.has(key)) {
        context.report({ node: existing, messageId: "missing" })
      }
      current.pools.set(key, node)
      current.handled.delete(key)
    }

    const markHandled = (key: string) => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const frame = scopes[i]
        if (frame?.pools.has(key)) {
          frame.handled.add(key)
          return
        }
      }
      // Also record on current scope in case listener appears before a hoisted/later ref.
      scopes.at(-1)?.handled.add(key)
    }

    const isPgPoolConstruction = (node: ESTree.NewExpression): boolean => {
      if (node.callee.type === "Identifier") {
        return poolConstructors.has(node.callee.name)
      }
      if (
        node.callee.type === "MemberExpression" &&
        !node.callee.computed &&
        node.callee.object.type === "Identifier" &&
        node.callee.property.type === "Identifier" &&
        node.callee.property.name === "Pool"
      ) {
        return pgNamespaces.has(node.callee.object.name)
      }
      return false
    }

    return {
      Program: pushScope,
      "Program:exit": popScope,
      FunctionDeclaration: pushScope,
      "FunctionDeclaration:exit": popScope,
      FunctionExpression: pushScope,
      "FunctionExpression:exit": popScope,
      ArrowFunctionExpression: pushScope,
      "ArrowFunctionExpression:exit": popScope,
      BlockStatement: pushScope,
      "BlockStatement:exit": popScope,

      ImportDeclaration(node) {
        if (typeof node.source.value !== "string") return
        if (!packages.has(node.source.value)) return
        for (const spec of node.specifiers) {
          if (
            spec.type === "ImportSpecifier" &&
            spec.imported.type === "Identifier" &&
            spec.imported.name === "Pool"
          ) {
            poolConstructors.add(spec.local.name)
          } else if (spec.type === "ImportNamespaceSpecifier") {
            pgNamespaces.add(spec.local.name)
          } else if (spec.type === "ImportDefaultSpecifier") {
            if (node.source.value === "pg-pool") {
              poolConstructors.add(spec.local.name)
            } else {
              pgNamespaces.add(spec.local.name)
            }
          }
        }
      },

      NewExpression(node) {
        if (!isPgPoolConstruction(node)) return
        if (hasChainedErrorListener(node)) return

        const parent = node.parent
        if (
          parent.type === "VariableDeclarator" &&
          parent.init === node &&
          parent.id.type === "Identifier"
        ) {
          recordPool(parent.id.name, node)
          return
        }

        if (parent.type === "AssignmentExpression" && parent.right === node) {
          const key = getReceiverKey(parent.left)
          if (key) {
            recordPool(key, node)
            return
          }
        }

        // Unassigned or returned directly without a chained .on('error', ...).
        context.report({ node, messageId: "missing" })
      },

      CallExpression(node) {
        if (!isErrorListenerCall(node)) return
        if (node.callee.type !== "MemberExpression") return
        const key = getReceiverKey(node.callee.object)
        if (key) markHandled(key)
      },
    }
  },
})
