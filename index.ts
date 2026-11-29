import { eslintCompatPlugin } from "@oxlint/plugins"

import { noSilentCatchRule } from "./rules/no-silent-catch.ts"
import { orderedForUpdateRule } from "./rules/ordered-for-update.ts"
import { pgPoolErrorHandlerRule } from "./rules/pg-pool-error-handler.ts"
import { sqlNumericAggregateRule } from "./rules/sql-numeric-aggregate.ts"
import { validateStorageReadsRule } from "./rules/validate-storage-reads.ts"

export const rules = {
  "no-silent-catch": noSilentCatchRule,
  "ordered-for-update": orderedForUpdateRule,
  "pg-pool-error-handler": pgPoolErrorHandlerRule,
  "sql-numeric-aggregate": sqlNumericAggregateRule,
  "validate-storage-reads": validateStorageReadsRule,
}

export default eslintCompatPlugin({
  meta: { name: "oxlint-rules" },
  rules,
})
