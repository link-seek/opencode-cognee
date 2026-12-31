#!/usr/bin/env node
/**
 * Assemble the installable DSH plugin bundle.
 *
 * DSH loads Cordis plugins as npm packages from a profile. The adapter
 * (`adapters/dsh/index.ts`) imports the shared core with repo-relative paths,
 * so the bundle keeps that exact layout:
 *
 *   dist/dsh-plugin/package.json              main = adapters/dsh/index.ts
 *   dist/dsh-plugin/adapters/dsh/index.ts
 *   dist/dsh-plugin/.opencode/plugins/cognee/*.ts
 *
 * Node 24 type-strips the .ts sources, so there is no compile step. The
 * bundle is what the DSH image installs and what `dsh plugin add file:...`
 * consumes; nothing here is OpenCode-specific.
 */
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const out = join(root, "dist", "dsh-plugin")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))

rmSync(out, { recursive: true, force: true })
mkdirSync(join(out, "adapters", "dsh"), { recursive: true })
mkdirSync(join(out, ".opencode", "plugins", "cognee"), { recursive: true })

cpSync(join(root, "adapters", "dsh", "index.ts"), join(out, "adapters", "dsh", "index.ts"))
cpSync(join(root, ".opencode", "plugins", "cognee"), join(out, ".opencode", "plugins", "cognee"), {
  recursive: true,
  filter: (source) => /[\\/]cognee$/.test(source) || (source.endsWith(".ts") && !source.endsWith(".test.ts")),
})
cpSync(join(root, "adapters", "dsh", "README.md"), join(out, "README.md"))

writeFileSync(
  join(out, "package.json"),
  JSON.stringify(
    {
      name: "@linkseek/dsh-cognee-memory",
      version: pkg.version,
      description: "DSH (DeepSeek Harness) adapter for the shared Cognee memory core",
      type: "module",
      main: "adapters/dsh/index.ts",
      files: ["adapters", ".opencode", "README.md"],
      license: "MIT",
      peerDependencies: { "@deepseek-ai/cordis": "~4.3.0" },
    },
    null,
    2,
  ) + "\n",
)

const files = readdirSync(join(out, ".opencode", "plugins", "cognee")).length
console.log(JSON.stringify({ bundle: out, coreFiles: files, version: pkg.version }))
