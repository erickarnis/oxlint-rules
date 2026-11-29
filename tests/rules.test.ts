import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dir, "..")
const PLUGIN_PATH = join(REPO_ROOT, "index.ts")
const OXLINT_BIN = join(REPO_ROOT, "node_modules", ".bin", "oxlint")
const TEMP_DIR = mkdtempSync(join(tmpdir(), "oxlint-rules-test-"))

afterAll(() => {
  rmSync(TEMP_DIR, { recursive: true, force: true })
})

interface Diagnostic {
  code: string
  message: string
  severity: string
}

let caseCounter = 0

const lint = (
  code: string,
  ruleName: string,
  ruleConfig: "error" | ["error", Record<string, unknown>] = "error"
): Diagnostic[] => {
  const id = ++caseCounter
  const filePath = join(TEMP_DIR, `case-${id}.ts`)
  const configPath = join(TEMP_DIR, `oxlint-${id}.json`)

  writeFileSync(filePath, code, "utf8")
  writeFileSync(
    configPath,
    JSON.stringify({
      plugins: [],
      categories: { correctness: "off" },
      jsPlugins: [{ name: "custom", specifier: PLUGIN_PATH }],
      rules: {
        [`custom/${ruleName}`]: ruleConfig,
      },
    }),
    "utf8"
  )

  const proc = Bun.spawnSync(
    [OXLINT_BIN, "-c", configPath, "--format", "json", filePath],
    {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    }
  )

  const stdout = proc.stdout.toString("utf8").trim()
  if (!stdout) {
    throw new Error(
      `oxlint produced no JSON output (exit ${proc.exitCode}): ${proc.stderr.toString("utf8")}`
    )
  }

  const parsed = JSON.parse(stdout) as { diagnostics?: Diagnostic[] }
  return parsed.diagnostics ?? []
}

describe("pg-pool-error-handler", () => {
  test("passes when pool.on('error', ...) is attached", () => {
    expect(
      lint(
        `
        import { Pool } from "pg"
        const pool = new Pool({ connectionString: "postgres://..." })
        pool.on("error", (err) => console.error(err))
        `,
        "pg-pool-error-handler"
      )
    ).toHaveLength(0)
  })

  test("passes with chained .on('error', ...), addListener, and once", () => {
    expect(
      lint(
        `
        import { Pool } from "pg"
        export const p1 = new Pool().on("error", () => {})
        const p2 = new Pool()
        p2.addListener("error", () => {})
        const p3 = new Pool()
        p3.once("error", () => {})
        `,
        "pg-pool-error-handler"
      )
    ).toHaveLength(0)
  })

  test("passes when listener is attached inside a nested block", () => {
    expect(
      lint(
        `
        import { Pool } from "pg"
        const pool = new Pool()
        if (true) {
          pool.on("error", () => {})
        }
        `,
        "pg-pool-error-handler"
      )
    ).toHaveLength(0)
  })

  test("ignores Pool from unrelated packages", () => {
    expect(
      lint(
        `
        import { Pool } from "undici"
        const pool = new Pool("https://example.com")
        export { pool }
        `,
        "pg-pool-error-handler"
      )
    ).toHaveLength(0)
  })

  test("flags unhandled pg Pool, aliased Pool, namespace pg.Pool, and direct return", () => {
    const diagnostics = lint(
      `
      import pg, { Pool as PgPool } from "pg"
      const a = new PgPool()
      const b = new pg.Pool()
      function make() {
        return new PgPool()
      }
      export { a, b, make }
      `,
      "pg-pool-error-handler"
    )
    expect(diagnostics).toHaveLength(3)
  })

  test("tracks scopes independently for variables with the same name", () => {
    const diagnostics = lint(
      `
      import { Pool } from "pg"
      function ok() {
        const pool = new Pool()
        pool.on("error", () => {})
        return pool
      }
      function bad() {
        const pool = new Pool()
        return pool
      }
      export { ok, bad }
      `,
      "pg-pool-error-handler"
    )
    expect(diagnostics).toHaveLength(1)
  })

  test("handles this.pool assignments", () => {
    const ok = lint(
      `
      import { Pool } from "pg"
      class Db {
        pool: Pool
        constructor() {
          this.pool = new Pool()
          this.pool.on("error", () => {})
        }
      }
      export { Db }
      `,
      "pg-pool-error-handler"
    )
    expect(ok).toHaveLength(0)

    const bad = lint(
      `
      import { Pool } from "pg"
      class Db {
        pool: Pool
        constructor() {
          this.pool = new Pool()
        }
      }
      export { Db }
      `,
      "pg-pool-error-handler"
    )
    expect(bad).toHaveLength(1)
  })
})

describe("sql-numeric-aggregate", () => {
  test("passes on cast sum() and avg() including ::int, ::float8, CAST(), FILTER, coalesce, and float arithmetic", () => {
    expect(
      lint(
        `
        declare function sql<T>(s: TemplateStringsArray, ...v: unknown[]): T
        sql<number>\`sum(amount)::int\`
        sql<number>\`avg(score)::float8\`
        sql<number>\`coalesce(sum(x), 0)::float8\`
        sql<number>\`CAST(sum(x) AS integer)\`
        sql<number>\`CAST(avg(x) AS double precision)\`
        sql<number>\`sum(x) FILTER (WHERE active)::int\`
        sql<number>\`coalesce(sum(x) FILTER (WHERE m = 1), 0)::float8 / sum(x)\`
        sql<string>\`sum(amount)\`
        `,
        "sql-numeric-aggregate"
      )
    ).toHaveLength(0)
  })

  test("flags uncast sum() and avg(), and rejects ::bigint by default", () => {
    const diagnostics = lint(
      `
      declare function sql<T>(s: TemplateStringsArray, ...v: unknown[]): T
      sql<number>\`sum(amount)\`
      sql<number | null>\`avg(score)\`
      sql<number>\`sum(amount)::bigint\`
      `,
      "sql-numeric-aggregate"
    )
    expect(diagnostics).toHaveLength(3)
  })

  test("does not let an unrelated ::int in WHERE silence an uncast sum()", () => {
    const diagnostics = lint(
      `
      declare function sql<T>(s: TemplateStringsArray, ...v: unknown[]): T
      sql<number>\`SELECT sum(amount) FROM orders WHERE org_id = 1::int\`
      `,
      "sql-numeric-aggregate"
    )
    expect(diagnostics).toHaveLength(1)
  })

  test("allows ::bigint when allowBigintCast is true", () => {
    expect(
      lint(
        `
        declare function sql<T>(s: TemplateStringsArray, ...v: unknown[]): T
        sql<number>\`sum(amount)::bigint\`
        `,
        "sql-numeric-aggregate",
        ["error", { allowBigintCast: true }]
      )
    ).toHaveLength(0)
  })

  test("checks count() when includeCount is true, skipping .having()", () => {
    const diagnostics = lint(
      `
      declare function sql<T>(s: TemplateStringsArray, ...v: unknown[]): T
      declare const q: { having(a: unknown, b: string, c: number): unknown }
      sql<number>\`count(*)\`
      sql<number>\`count(*)::int\`
      q.having(sql<number>\`count(*)\`, ">=", 2)
      `,
      "sql-numeric-aggregate",
      ["error", { includeCount: true }]
    )
    expect(diagnostics).toHaveLength(1)
  })
})

describe("ordered-for-update", () => {
  test("passes when .orderBy() is present or query is single-row", () => {
    expect(
      lint(
        `
        declare const db: any
        await db.selectFrom("jobs").selectAll().forUpdate().orderBy("id").execute()
        await db.selectFrom("jobs").selectAll().forUpdate().executeTakeFirst()
        await db.selectFrom("jobs").selectAll().forUpdate().executeTakeFirstOrThrow()
        await db.selectFrom("jobs").selectAll().forUpdate().limit(1).execute()
        `,
        "ordered-for-update"
      )
    ).toHaveLength(0)
  })

  test("flags multi-row .forUpdate() and .forNoKeyUpdate() without .orderBy()", () => {
    const diagnostics = lint(
      `
      declare const db: any
      await db.selectFrom("jobs").selectAll().forUpdate().execute()
      await db.selectFrom("jobs").selectAll().forNoKeyUpdate().execute()
      `,
      "ordered-for-update"
    )
    expect(diagnostics).toHaveLength(2)
  })

  test("supports custom multi-row wrapper functions", () => {
    const diagnostics = lint(
      `
      declare const db: any
      declare function selectRows<T>(q: T): Promise<T>
      await selectRows(db.selectFrom("jobs").selectAll().forUpdate())
      await selectRows(db.selectFrom("jobs").selectAll().forUpdate().orderBy("id"))
      `,
      "ordered-for-update",
      ["error", { wrappers: ["selectRows"] }]
    )
    expect(diagnostics).toHaveLength(1)
  })
})

describe("no-silent-catch", () => {
  test("flags empty and no-op rejection handlers in .catch() and .then()", () => {
    const diagnostics = lint(
      `
      declare const p: Promise<void>
      p.catch(() => {})
      p.catch(function () {})
      p.catch(() => undefined)
      p.catch(() => void 0)
      p.then(() => {}, () => {})
      `,
      "no-silent-catch"
    )
    expect(diagnostics).toHaveLength(5)
  })

  test("allows handlers that log, rethrow, or return a fallback value", () => {
    expect(
      lint(
        `
        declare const p: Promise<string>
        p.catch((err) => console.error(err))
        p.catch(() => null)
        p.catch(() => "fallback")
        const maybe = await p.catch(() => undefined)
        p.then((v) => v)
        export { maybe }
        `,
        "no-silent-catch"
      )
    ).toHaveLength(0)
  })
})

describe("validate-storage-reads", () => {
  test("passes for inline and two-step schema validation", () => {
    expect(
      lint(
        `
        declare const v: { safeParse(s: unknown, d: unknown): unknown }
        declare const Schema: { parse(d: unknown): unknown }
        const raw = localStorage.getItem("prefs")
        if (raw) {
          v.safeParse(Schema, JSON.parse(raw))
        }
        const raw2 = window.sessionStorage.getItem("draft")
        if (raw2) {
          const parsed = JSON.parse(raw2)
          Schema.parse(parsed)
        }
        `,
        "validate-storage-reads"
      )
    ).toHaveLength(0)
  })

  test("flags unvalidated direct, variable, and window/globalThis storage reads", () => {
    const diagnostics = lint(
      `
      export function a() {
        return JSON.parse(localStorage.getItem("k") ?? "{}")
      }
      export function b() {
        const raw = window.localStorage.getItem("k")
        if (!raw) return null
        const data = JSON.parse(raw)
        return data
      }
      export function c() {
        const raw = globalThis.sessionStorage.getItem("k")
        if (!raw) return null
        return JSON.parse(raw)
      }
      `,
      "validate-storage-reads"
    )
    expect(diagnostics).toHaveLength(3)
  })

  test("ignores JSON.parse on non-storage values", () => {
    expect(
      lint(
        `
        export function parseBody(text: string) {
          return JSON.parse(text)
        }
        `,
        "validate-storage-reads"
      )
    ).toHaveLength(0)
  })
})
