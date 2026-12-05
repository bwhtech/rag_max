// Releases a version of @ragmax/client: bun run release:client <patch|minor|major|x.y.z>
// Checks everything, sets the version, commits "Release @ragmax/client vX", tags client-vX and pushes both.
// The tag starts .github/workflows/release-client.yml, which publishes to npm.
import { $ } from "bun"

const file = "packages/client/package.json"
const bump = process.argv[2]
if (!bump) throw new Error("Give the new version: patch, minor, major or a version such as 0.2.0.")

if ((await $`git branch --show-current`.text()).trim() !== "main") throw new Error("Release from main.")
if ((await $`git status --porcelain`.text()).trim()) throw new Error("Commit or stash your changes first.")
await $`git pull --ff-only`

const pkg = await Bun.file(file).json()
const version = nextVersion(pkg.version, bump)
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`"${version}" is not a version.`)
if ((await $`git tag --list client-v${version}`.text()).trim()) throw new Error(`The tag client-v${version} exists already.`)

await $`bun run check`
pkg.version = version
await Bun.write(file, `${JSON.stringify(pkg, null, 2)}\n`)
await $`bun install` // bun.lock records the version of each workspace
await $`git add ${file} bun.lock`
await $`git commit -m ${`Release @ragmax/client v${version}`}`
await $`git tag client-v${version}`
await $`git push origin main client-v${version}`
console.log(`Pushed client-v${version}. The release workflow publishes it to npm.`)

function nextVersion(current: string, bump: string) {
  const [major, minor, patch] = current.split("-")[0].split(".").map(Number)
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`
  if (bump === "minor") return `${major}.${minor + 1}.0`
  if (bump === "major") return `${major + 1}.0.0`
  return bump
}
