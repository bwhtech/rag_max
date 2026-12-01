import { chmodSync, writeFileSync } from "node:fs"
import { migrate, sql } from "rag-max-core"

/** API keys. A key gives access to some knowledge bases, or to all. Only its hash is stored. */

export function hashKey(key: string) {
  return new Bun.CryptoHasher("sha256").update(key).digest("hex")
}

/** The knowledge bases a key may use: a list, null for all, or undefined when the key is unknown or revoked. */
export async function accessOf(key: string): Promise<string[] | null | undefined> {
  const [row] = await sql`select knowledge_bases from api_keys where key_hash = ${hashKey(key)} and revoked_at is null`
  return row ? (row.knowledge_bases ?? null) : undefined
}

export async function createKey(name: string, knowledgeBases: string[] | null) {
  const key = `rag_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`
  const [row] = await sql`insert into api_keys (name, key_hash, knowledge_bases) values (${name}, ${hashKey(key)}, ${knowledgeBases === null ? null : sql.array(knowledgeBases, "text")}) returning id::text`
  return { id: row.id as string, key }
}

// The command line: bun packages/server/src/keys.ts create <name> [--kb a,b] [--out <file>] | list | revoke <id>
if (import.meta.main) {
  await migrate()
  const [command, ...rest] = process.argv.slice(2)
  const option = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined)
  if (command === "create" && rest[0] && !rest[0].startsWith("--")) {
    const { id, key } = await createKey(rest[0], option("--kb")?.split(",").map((kb) => kb.trim()).filter(Boolean) ?? null)
    const out = option("--out")
    if (out) {
      writeFileSync(out, key + "\n", { mode: 0o600 })
      chmodSync(out, 0o600)
      console.log(`Key ${id} for "${rest[0]}" written to ${out}.`)
    } else console.log(`Key ${id} for "${rest[0]}". It is shown once:\n${key}`)
  } else if (command === "list") {
    const rows = await sql`select id::text, name, knowledge_bases, created_at, revoked_at from api_keys order by created_at`
    for (const row of rows) console.log(`${row.id}  ${row.name}  ${row.knowledge_bases ? row.knowledge_bases.join(",") : "all knowledge bases"}  ${row.revoked_at ? "revoked" : "active"}`)
    if (!rows.length) console.log("No keys.")
  } else if (command === "revoke" && rest[0]) {
    const rows = await sql`update api_keys set revoked_at = now() where id = ${rest[0]} and revoked_at is null returning id`
    console.log(rows.length ? `Revoked ${rest[0]}.` : `No active key ${rest[0]}.`)
  } else {
    console.log("Usage:\n  keys create <name> [--kb <id>,<id>] [--out <file>]\n  keys list\n  keys revoke <key id>")
    process.exit(command ? 1 : 0)
  }
  process.exit(0)
}
