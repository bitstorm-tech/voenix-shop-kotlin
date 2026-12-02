import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import { migrate } from '@/platform/db/migrate'
import { testDatabase } from '@test-support/database'

const database = testDatabase({ template: false })

/** The message a promise rejects with, or `undefined` when it resolves. */
const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )

describe('migrate', () => {
  test('applies every file in version order to an empty database and nothing on a second run', async () => {
    const applied = await migrate(database.settings)
    expect(applied).toHaveLength(47)
    expect(applied[0]).toBe('V1__create_countries.sql')
    expect(applied[1]).toBe('V2__create_value_added_taxes.sql')
    expect(applied.at(-1)).toBe('V48__article_mug_document_format_required.sql')

    expect(await migrate(database.settings)).toEqual([])

    const recorded = await database.db
      .selectFrom('schema_migrations')
      .select('version')
      .orderBy('version')
      .execute()
    expect(recorded).toHaveLength(47)
    expect(recorded.at(-1)).toEqual({ version: 48 })
    const seeded = await sql<{
      count: number
    }>`SELECT count(*)::int AS count FROM countries`.execute(database.db)
    expect(seeded.rows[0]).toEqual({ count: 8 })

    const nextOrderId = await sql<{
      id: string
    }>`SELECT nextval(pg_get_serial_sequence('orders', 'id'))::text AS id`.execute(database.db)
    expect(nextOrderId.rows[0]).toEqual({ id: '11000' })

    const openEmailIndex = await sql<{
      indexname: string
      indexdef: string
    }>`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'ix_email_jobs_open'`.execute(
      database.db,
    )
    expect(openEmailIndex.rows).toHaveLength(1)
    expect(openEmailIndex.rows[0]?.indexdef).toContain(
      'WHERE ((sent_at IS NULL) AND (failed_permanently_at IS NULL))',
    )
  })

  // Runs after the test above, on the migrated database.
  test('refuses to start when an applied migration no longer matches its file', async () => {
    await database.db
      .updateTable('schema_migrations')
      .set({ name: 'V46__other_branch.sql' })
      .where('version', '=', 46)
      .execute()
    expect(await failureOf(migrate(database.settings))).toContain(
      'Migration version 46 is recorded as V46__other_branch.sql, but the file is V46__article_spod_variant_stock.sql',
    )

    await database.db
      .updateTable('schema_migrations')
      .set({ name: 'V46__article_spod_variant_stock.sql', checksum: 'rewritten' })
      .where('version', '=', 46)
      .execute()
    expect(await failureOf(migrate(database.settings))).toContain(
      'Migration V46__article_spod_variant_stock.sql was changed after it was applied',
    )
  })

  test('records the checksum of rows applied before checksums existed', async () => {
    await sql`ALTER TABLE schema_migrations ALTER COLUMN checksum DROP NOT NULL`.execute(
      database.db,
    )
    await sql`UPDATE schema_migrations SET checksum = NULL`.execute(database.db)

    expect(await migrate(database.settings)).toEqual([])

    const missing = await sql<{
      count: number
    }>`SELECT count(*)::int AS count FROM schema_migrations WHERE checksum IS NULL`.execute(
      database.db,
    )
    expect(missing.rows[0]).toEqual({ count: 0 })
  })

  test('refuses two files with the same version before touching the database', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'migrations-'))
    writeFileSync(join(directory, 'V1__first_branch.sql'), 'SELECT 1')
    writeFileSync(join(directory, 'V1__second_branch.sql'), 'SELECT 2')

    expect(await failureOf(migrate(database.settings, directory))).toContain(
      'Migrations V1__first_branch.sql and V1__second_branch.sql share version 1',
    )
  })
})
