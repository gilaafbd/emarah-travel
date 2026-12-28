import fs from 'node:fs'
import pg from 'pg'
import { config } from './config.ts'
import { seed } from './seed.ts'

pg.types.setTypeParser(1082, v => v) // date -> 'YYYY-MM-DD'
pg.types.setTypeParser(1700, v => Number(v)) // numeric
pg.types.setTypeParser(20, v => Number(v)) // bigint

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10, options: `-c timezone=${config.timezone}` })
pool.on('error', e => console.error('idle database client error', e.message))

export type Db = Pick<pg.PoolClient, 'query'>
export const rows = async <T = any>(db: Db, sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows as T[]
export const one = async <T = any>(db: Db, sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0] as T | undefined

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect()
  try {
    await c.query('begin')
    const r = await fn(c)
    await c.query('commit')
    return r
  } catch (e) {
    await c.query('rollback').catch(() => {})
    throw e
  } finally {
    c.release()
  }
}

/** Ordered, append-only list of schema changes. */
const migrations: { id: string; run: (c: Db) => Promise<void> }[] = [
  {
    id: '001_core',
    run: async c => {
      await c.query(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
      await seed(c)
    },
  },
  { id: '002_messages_targets_food', run: async c => { await c.query(fs.readFileSync(new URL('./schema-002.sql', import.meta.url), 'utf8')) } },
]

export async function migrate() {
  await tx(async c => {
    await c.query('select pg_advisory_xact_lock(727001)')
    await c.query('create table if not exists migrations (id text primary key, at timestamptz not null default now())')
    const done = new Set((await rows(c, 'select id from migrations')).map(r => r.id))
    for (const m of migrations) {
      if (done.has(m.id)) continue
      await m.run(c)
      await c.query('insert into migrations (id) values ($1)', [m.id])
      console.log('migration applied', m.id)
    }
  })
}
