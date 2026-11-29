import { defineRule, type ESTree } from "@oxlint/plugins"

const isUndefinedExpression = (node: ESTree.Node | null | undefined): boolean => {
  if (!node) return true
  if (node.type === "Identifier" && node.name === "undefined") return true
  if (node.type === "UnaryExpression" && node.operator === "void") return true
  return false
}

const isResultDiscarded = (node: ESTree.CallExpression): boolean => {
  const parent = node.parent
  if (parent.type === "ExpressionStatement") return true
  if (
    parent.type === "AwaitExpression" &&
    parent.parent.type === "ExpressionStatement"
  ) {
    return true
  }
  return false
}

const isSilentHandler = (
  node: ESTree.Node | null | undefined,
  resultDiscarded: boolean
): boolean => {
  if (!node) return false
  if (
    node.type !== "ArrowFunctionExpression" &&
    node.type !== "FunctionExpression"
  ) {
    return false
  }
  const { body } = node
  if (!body) return false
  if (body.type === "BlockStatement") {
    if (body.body.length === 0) return true
    if (
      resultDiscarded &&
      body.body.length === 1 &&
      body.body[0]?.type === "ReturnStatement" &&
      isUndefinedExpression(body.body[0].argument)
    ) {
      return true
    }
    return false
  }
  return resultDiscarded && isUndefinedExpression(body)
}

/**
 * Flags empty or no-op promise rejection handlers (.catch(() => {}),
 * .catch(() => undefined), .then(ok, () => {})) that silently swallow errors.
 */
export const noSilentCatchRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow empty or no-op .catch() / .then() rejection handlers that silently discard promise rejections.",
    },
    messages: {
      silent:
        "Empty rejection handler swallows errors silently. Handle the failure, or suppress with a `-- reason` comment if intentionally fire-and-forget.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type !== "MemberExpression" ||
          node.callee.property.type !== "Identifier"
        ) {
          return
        }
        const method = node.callee.property.name
        const handler =
          method === "catch"
            ? node.arguments[0]
            : method === "then"
              ? node.arguments[1]
              : undefined

        if (isSilentHandler(handler, isResultDiscarded(node))) {
          context.report({ node, messageId: "silent" })
        }
      },
    }
  },
})
