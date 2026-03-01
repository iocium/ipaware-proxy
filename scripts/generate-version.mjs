import { readFile, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)

const packageJsonPath = join(root, "package.json")
const outputPath = join(root, "src", "version.ts")

const raw = await readFile(packageJsonPath, "utf8")
const pkg = JSON.parse(raw)

const name = typeof pkg.name === "string" ? pkg.name : "ipaware-proxy"
const version = typeof pkg.version === "string" ? pkg.version : "0.0.0"

const contents = `export const PACKAGE_NAME = ${JSON.stringify(name)}\nexport const PACKAGE_VERSION = ${JSON.stringify(version)}\nexport const USER_AGENT = \`${name}/${version}\`\n`

await writeFile(outputPath, contents)
