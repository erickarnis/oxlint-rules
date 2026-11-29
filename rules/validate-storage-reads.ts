import { defineRule, type ESTree } from "@oxlint/plugins"

interface ScopeFrame {
  storageVars: Set<string>
  pendingParsed: Map<string, ESTree.Node>
}

const STORAGE_OBJECTS = new Set(["localStorage", "sessionStorage"])
const GLOBAL_OBJECTS = new Set(["window", "globalThis", "self"])
const DEFAULT_VALIDATORS = [
  "safeParse",
  "parse",
  "decodeUnknownSync",
  "decodeUnknownOption",
  "decodeUnknownEither",
  "decodeUnknown",
  "assert",
  "check",
  "validate",
]

const unwrapChain = (node: ESTree.Node): ESTree.Node =>
  node.type === "ChainExpression" ? node.expression : node

const isStorageObject = (node: ESTree.Node): boolean => {
  const inner = unwrapChain(node)
  if (inner.type === "Identifier") {
    return STORAGE_OBJECTS.has(inner.name)
  }
  if (
    inner.type === "MemberExpression" &&
    !inner.computed &&
    inner.object.type === "Identifier" &&
    GLOBAL_OBJECTS.has(inner.object.name) &&
    inner.property.type === "Identifier" &&
    STORAGE_OBJECTS.has(inner.property.name)
  ) {
    return true
  }
  return false
}

const isStorageGetItem = (node: ESTree.Node | null | undefined): boolean => {
  if (!node) return false
  const inner = unwrapChain(node)
  if (
    inner.type === "CallExpression" &&
    inner.callee.type === "MemberExpression" &&
    !inner.callee.computed &&
    isStorageObject(inner.callee.object) &&
    inner.callee.property.type === "Identifier" &&
    inner.callee.property.name === "getItem"
  ) {
    return true
  }
  if (inner.type === "LogicalExpression") {
    return isStorageGetItem(inner.left) || isStorageGetItem(inner.right)
  }
  return false
}

const isJsonParseCall = (node: ESTree.CallExpression): boolean =>
  node.callee.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.object.type === "Identifier" &&
  node.callee.object.name === "JSON" &&
  node.callee.property.type === "Identifier" &&
  node.callee.property.name === "parse"

const isValidatorCall = (
  node: ESTree.Node | null | undefined,
  validators: Set<string>
): boolean => {
  if (!node || node.type !== "CallExpression") return false
  if (
    node.callee.type === "MemberExpression" &&
    node.callee.property.type === "Identifier" &&
    validators.has(node.callee.property.name)
  ) {
    return true
  }
  if (node.callee.type === "Identifier" && validators.has(node.callee.name)) {
    return true
  }
  return false
}

/**
 * Flags JSON.parse() of localStorage/sessionStorage values that are not passed
 * through a runtime schema validator.
 */
export const validateStorageReadsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require runtime schema validation on JSON.parse() results read from localStorage or sessionStorage.",
    },
    schema: [
      {
        type: "object",
        properties: {
          validators: {
            type: "array",
            items: { type: "string" },
          },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      unvalidated:
        "Validate JSON.parse() of web storage with a runtime schema (e.g. safeParse / parse / decodeUnknown) so stale or malformed browser state cannot corrupt runtime types.",
    },
  },
  create(context) {
    const raw: unknown = context.options[0]
    const configuredValidators =
      typeof raw === "object" &&
      raw !== null &&
      "validators" in raw &&
      Array.isArray(raw.validators)
        ? raw.validators.filter((v): v is string => typeof v === "string")
        : DEFAULT_VALIDATORS
    const validators = new Set(configuredValidators)
    const scopes: ScopeFrame[] = []

    const pushScope = () => {
      scopes.push({ storageVars: new Set(), pendingParsed: new Map() })
    }

    const popScope = () => {
      const frame = scopes.pop()
      if (!frame) return
      for (const node of frame.pendingParsed.values()) {
        context.report({ node, messageId: "unvalidated" })
      }
    }

    const hasStorageVar = (name: string): boolean => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        if (scopes[i]?.storageVars.has(name)) return true
      }
      return false
    }

    const isFromStorage = (node: ESTree.Node | null | undefined): boolean => {
      if (!node) return false
      if (isStorageGetItem(node)) return true
      if (node.type === "Identifier") return hasStorageVar(node.name)
      if (node.type === "LogicalExpression") {
        return isFromStorage(node.left) || isFromStorage(node.right)
      }
      return false
    }

    const markParsedValidated = (name: string) => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        if (scopes[i]?.pendingParsed.delete(name)) return
      }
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

      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || !node.init) return
        if (isStorageGetItem(node.init)) {
          scopes.at(-1)?.storageVars.add(node.id.name)
        }
      },

      CallExpression(node) {
        // Mark any tracked parsed variable passed into a validator call.
        if (isValidatorCall(node, validators)) {
          for (const arg of node.arguments) {
            if (arg.type === "Identifier") {
              markParsedValidated(arg.name)
            }
          }
        }

        if (!isJsonParseCall(node)) return
        const [arg] = node.arguments
        if (!isFromStorage(arg)) return

        // Directly validated: safeParse(Schema, JSON.parse(raw))
        if (isValidatorCall(node.parent, validators)) return

        // Two-step: const parsed = JSON.parse(raw); schema.safeParse(parsed)
        if (
          node.parent.type === "VariableDeclarator" &&
          node.parent.init === node &&
          node.parent.id.type === "Identifier"
        ) {
          scopes.at(-1)?.pendingParsed.set(node.parent.id.name, node)
          return
        }

        context.report({ node, messageId: "unvalidated" })
      },
    }
  },
})
