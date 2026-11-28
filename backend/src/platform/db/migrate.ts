import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from 'pg'
import { sslOption, type DatabaseSettings } from '@/platform/db/database'

/** The same advisory lock id the Kotlin backend took, so two starting instances never migrate at once. */
const MIGRATION_LOCK_ID = '8661739632123244899'
const migrationsDirectory = fileURLToPath(new URL('../../../migrations/', import.meta.url))

/**
 * Applies the SQL files of `migrations/` that `schema_migrations` does not list yet, ordered by the
 * version in the file name (`V12__…` is version 12), each file in one transaction. Idempotent: a
 * second run applies nothing. It runs on a plain client without the pool's timeouts, because
 * creating an index on a large table may honestly take minutes. Returns the names it applied.
 *
 * It throws, and so stops the start, before applying anything when two files share a version or
 * when an applied version's recorded name or SHA-256 checksum differs from its file: a migration
 * of another branch with the same version, or an applied file rewritten afterwards.
 */
export async function migrate(
  settings: DatabaseSettings,
  directory = migrationsDirectory,
): Promise<string[]> {
  const files = migrationFiles(directory)
  const client = new Client({
    host: settings.host,
    port: settings.port,
    database: settings.name,
    user: settings.username,
    password: settings.password,
    ssl: sslOption(settings.sslMode),
  })
  await client.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_ID])
    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${settings.searchPath}`)
      await client.query(`SET search_path TO ${settings.searchPath}`)
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           version integer PRIMARY KEY,
           name text NOT NULL,
           checksum text NOT NULL,
           applied_at timestamptz NOT NULL DEFAULT now()
         )`,
      )
      // A table created before checksums existed gets the column here and its rows below.
      await client.query('ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text')
      const applied = new Map(
        (
          await client.query<{ version: number; name: string; checksum: string | null }>(
            'SELECT version, name, checksum FROM schema_migrations',
          )
        ).rows.map((row) => [row.version, row]),
      )
      for (const file of files) {
        const recorded = applied.get(file.version)
        if (recorded === undefined) continue
        if (recorded.name !== file.name) {
          throw new Error(
            `Migration version ${String(file.version)} is recorded as ${recorded.name}, but the file is ${file.name}. Give the newer migration the next free version, or drop the database and migrate from scratch.`,
          )
        }
        if (recorded.checksum === null) {
          await client.query('UPDATE schema_migrations SET checksum = $1 WHERE version = $2', [
            file.checksum,
            file.version,
          ])
        } else if (recorded.checksum !== file.checksum) {
          throw new Error(
            `Migration ${file.name} was changed after it was applied (checksum differs). Restore the file, or drop the database and migrate from scratch.`,
          )
        }
      }
      const appliedNow: string[] = []
      for (const file of files) {
        if (applied.has(file.version)) continue
        await client.query('BEGIN')
        try {
          await client.query(file.sql)
          await client.query(
            'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
            [file.version, file.name, file.checksum],
          )
          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK')
          throw new Error(`Migration ${file.name} failed`, { cause: error })
        }
        appliedNow.push(file.name)
      }
      return appliedNow
    } finally {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_LOCK_ID])
    }
  } finally {
    await client.end()
  }
}

function migrationFiles(
  directory: string,
): { version: number; name: string; sql: string; checksum: string }[] {
  const files = readdirSync(directory)
    .flatMap((name) => {
      const version = /^V(\d+)__.+\.sql$/.exec(name)?.[1]
      if (version === undefined) return []
      const sql = readFileSync(join(directory, name), 'utf8')
      const checksum = createHash('sha256').update(sql).digest('hex')
      return [{ version: Number(version), name, sql, checksum }]
    })
    .sort((left, right) => left.version - right.version || left.name.localeCompare(right.name))
  for (const [index, file] of files.entries()) {
    const previous = files[index - 1]
    if (previous?.version === file.version) {
      throw new Error(
        `Migrations ${previous.name} and ${file.name} share version ${String(file.version)}. Give one of them the next free version.`,
      )
    }
  }
  return files
}
