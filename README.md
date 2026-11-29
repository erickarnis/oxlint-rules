# oxlint-rules

Small, self-contained custom [Oxlint](https://oxc.rs/docs/guide/usage/linter) rules for PostgreSQL, Kysely, and TypeScript.

These rules are meant to be **vendored** (copied into your repo), not installed from npm. Each file under `rules/` depends only on `@oxlint/plugins`, so you can copy the whole directory or grab a single rule and tweak it for your codebase.

## Usage (vendor)

Copy `index.ts` and the `rules/` files you want into your project (for example `tools/oxlint/rules/`), install `@oxlint/plugins` as a devDependency, and wire them up in `.oxlintrc.json`:

```json
{
  "jsPlugins": [
    {
      "name": "custom",
      "specifier": "./tools/oxlint/index.ts"
    }
  ],
  "rules": {
    "custom/pg-pool-error-handler": "error",
    "custom/sql-numeric-aggregate": "error",
    "custom/ordered-for-update": "error",
    "custom/no-silent-catch": "error",
    "custom/validate-storage-reads": "error"
  }
}
```

## Rules

| Rule | What it prevents | Options |
| --- | --- | --- |
| [`pg-pool-error-handler`](./rules/pg-pool-error-handler.ts) | Uncaught exceptions crashing Node/Bun when an idle `node-postgres` `Pool` client emits `'error'` with no listener. | `{ packages?: string[] }` (default `["pg", "pg-pool"]`) |
| [`sql-numeric-aggregate`](./rules/sql-numeric-aggregate.ts) | PostgreSQL `sum()` / `avg()` (and optionally `count()`) returning `numeric` / `bigint` as strings at runtime while typed `sql<number>`. | `{ tag?: string, allowBigintCast?: boolean, includeCount?: boolean }` |
| [`ordered-for-update`](./rules/ordered-for-update.ts) | Lock-order deadlocks from multi-row `SELECT ... FOR UPDATE` queries without `.orderBy(...)`. | `{ wrappers?: string[] }` (e.g. `["selectRows"]`) |
| [`no-silent-catch`](./rules/no-silent-catch.ts) | Empty or no-op rejection handlers (`.catch(() => {})`, `.catch(() => undefined)`, `.then(ok, () => {})`) silently swallowing errors. | — |
| [`validate-storage-reads`](./rules/validate-storage-reads.ts) | Trusting `JSON.parse()` of `localStorage` / `sessionStorage` without passing it through a runtime schema validator. | `{ validators?: string[] }` |

### Notes on rule options

- **`sql-numeric-aggregate`**: By default, `::bigint` / `::int8` is **not** treated as a numeric cast because `node-postgres` decodes `int8` to a `string`. If you register a custom OID 20 (`int8`) parser that decodes to `number`, pass `{ "allowBigintCast": true }`. Pass `{ "includeCount": true }` to also catch uncast `count(*)` in `sql<number>`.
- **`ordered-for-update`**: Automatically skips single-row queries (`.executeTakeFirst()`, `.executeTakeFirstOrThrow()`, `.limit(1)`, `.first()`, `.single()`, `.maybeSingle()`). If your codebase passes unexecuted query builders to a helper like `selectRows(query)`, configure `{ "wrappers": ["selectRows"] }`.
- **`validate-storage-reads`**: Recognizes `safeParse`, `parse`, `decodeUnknown*`, `assert`, `check`, and `validate` out of the box (Valibot, Zod, Effect Schema, ArkType, etc.), in both inline (`v.safeParse(S, JSON.parse(raw))`) and two-step (`const data = JSON.parse(raw); S.parse(data)`) forms.

## Development

```bash
bun install
bun run check   # typecheck + lint + tests
```
