#!/usr/bin/env node
/**
 * Assemble the installable DSH plugin bundle.
 *
 * DSH loads Cordis plugins as npm packages from a profile, and Node refuses
 * to type-strip TypeScript under `node_modules`, so the bundle must be plain
 * JavaScript. This script transpiles the adapter and the shared core with the
 * repository's TypeScript compiler (no type checking) and rewrites the
 * relative `.ts` import specifiers to `.js`.
 *
 * The layout is kept identical to the repo so the adapter's
 * `../../.opencode/plugins/cognee/...` imports keep working:
 *
 *   dist/dsh-plugin/package.json                  main = adapters/dsh/index.js
 *   dist/dsh-plugin/adapters/dsh/index.js
 *   dist/dsh-plugin/.opencode/plugins/cognee/*.js
 */
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const out = join(root, "dist", "dsh-plugin")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))

rmSync(out, { recursive: true, force: true })
mkdirSync(join(out, "adapters", "dsh"), { recursive: true })
mkdirSync(join(out, ".opencode", "plugins", "cognee"), { recursive: true })

const compilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  verbatimModuleSyntax: false,
}

function transpile(sourceFile, targetFile) {
  const result = ts.transpileModule(readFileSync(sourceFile, "utf8"), {
    compilerOptions,
    fileName: sourceFile,
  })
  // Relative `.ts` specifiers must become `.js` in the emitted tree.
  const rewritten = result.outputText.replace(
    /(\bfrom\s+["'])(\.[^"']+?)(\.ts)(["'])/g,
    (_match, prefix, specifier, _ext, suffix) => `${prefix}${specifier}.js${suffix}`,
  )
  writeFileSync(targetFile, rewritten)
}

transpile(join(root, "adapters", "dsh", "index.ts"), join(out, "adapters", "dsh", "index.js"))

const coreDir = join(root, ".opencode", "plugins", "cognee")
let coreFiles = 0
for (const name of readdirSync(coreDir)) {
  if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue
  if (!statSync(join(coreDir, name)).isFile()) continue
  transpile(join(coreDir, name), join(out, ".opencode", "plugins", "cognee", name.replace(/\.ts$/, ".js")))
  coreFiles++
}

cpSync(join(root, "adapters", "dsh", "README.md"), join(out, "README.md"))

// Declared as a DSH *bundle* so `dsh plugin add` mounts it as a profile layer
// instead of leaving it as an inert dependency. The patch is what inserts the
// plugin into the Cordis tree.
writeFileSync(
  join(out, "cordis.patch.yml"),
  `# Applied by DSH as the @linkseek/dsh-cognee-memory bundle layer.\n` +
    `- insert:\n` +
    `    - id: cognee-memory\n` +
    `      name: '@linkseek/dsh-cognee-memory'\n` +
    `      config: {}\n`,
)

writeFileSync(
  join(out, "package.json"),
  JSON.stringify(
    {
      name: "@linkseek/dsh-cognee-memory",
      version: pkg.version,
      description: "DSH (DeepSeek Harness) adapter for the shared Cognee memory core",
      type: "module",
      main: "adapters/dsh/index.js",
      files: ["adapters", ".opencode", "cordis.patch.yml", "README.md"],
      license: "MIT",
      engines: { node: ">=24" },
      dsh: { manifestVersion: 1, bundle: { patch: "./cordis.patch.yml" } },
      peerDependencies: { "@deepseek-ai/cordis": "~4.3.0" },
    },
    null,
    2,
  ) + "\n",
)

console.log(JSON.stringify({ bundle: relative(process.cwd(), out) || ".", coreFiles, version: pkg.version }))
