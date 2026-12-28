import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import writeExcel from 'write-excel-file/node'
import { z } from 'zod'
import { config } from '../config.ts'
import { one, pool, rows } from '../db.ts'
import { notifySettings, ready } from '../notify.ts'
import { assertBranch, bad, f, notFound, parse, route } from '../http.ts'

// the type is decided by the file's first bytes, not by its name
const sniff = (b: Buffer): [string, string] | null =>
  b.subarray(0, 5).toString() === '%PDF-' ? ['application/pdf', 'pdf']
  : b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? ['image/jpeg', 'jpg']
  : b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? ['image/png', 'png']
  : b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' ? ['image/webp', 'webp'] : null

export default async function files(app: FastifyInstance) {
  fs.mkdirSync(config.uploadDir, { recursive: true })

  route(app, 'POST', '/files', ['sales.create', 'cashbook.create', 'due.collect', 'config.manage', 'clients.manage'], async ({ user, req }) => {
    const up = await req.file()
    if (!up) throw bad('Choose a file')
    const buf = await up.toBuffer()
    if (buf.length > 10 * 1024 * 1024) throw bad('Files can be up to 10 MB')
    const type = sniff(buf)
    if (!type) throw bad('Only PDF, JPG, PNG and WebP files can be attached')
    const stored = `${randomUUID()}.${type[1]}`
    await fs.promises.writeFile(path.join(config.uploadDir, stored), buf, { mode: 0o600 })
    const name = path.basename(up.filename || `file.${type[1]}`).slice(0, 150)
    return one(pool, 'insert into files (stored_name, name, mime, size, branch_id, uploaded_by) values ($1,$2,$3,$4,$5,$6) returning id, name, size', [stored, name, type[0], buf.length, user.branch_id, user.id])
  })

  route(app, 'GET', '/files/:id', null, async ({ user, id, reply }) => {
    const r = await one(pool, 'select * from files where id=$1', [id])
    if (!r) throw notFound('File')
    if (r.entity !== 'company') assertBranch(user, r.branch_id)
    return reply.header('content-type', r.mime).header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(r.name)}`)
      .header('x-content-type-options', 'nosniff').send(fs.createReadStream(path.join(config.uploadDir, r.stored_name)))
  })
  // logo is shown on the sign-in page too
  app.get('/api/brand', async () => {
    const s = (await one(pool, `select value from settings where key='company'`))?.value ?? {}
    const n = await notifySettings(pool)
    return { name: s.name ?? 'Emarah Travel', logo: !!s.logo_file_id, reset: ready(n).email && !!n.base_url }
  })
  app.get('/api/brand/logo', async (_req, reply) => {
    const s = (await one(pool, `select value from settings where key='company'`))?.value ?? {}
    const r = s.logo_file_id && await one(pool, `select * from files where id=$1 and entity='company'`, [s.logo_file_id])
    if (!r) return reply.code(404).send({ error: 'No logo' })
    return reply.header('content-type', r.mime).header('x-content-type-options', 'nosniff').send(fs.createReadStream(path.join(config.uploadDir, r.stored_name)))
  })

  /** Any table on screen as a real .xlsx file. */
  route(app, 'POST', '/export/xlsx', null, async ({ body, reply }) => {
    const b = parse(z.object({
      title: f.req('Title', 120), columns: z.array(z.object({ title: z.string().max(80), num: z.boolean().default(false) })).min(1).max(60),
      rows: z.array(z.array(z.union([z.string().max(2000), z.number(), z.null()])).max(60)).max(20000),
    }), body)
    const data = [
      b.columns.map(c => ({ value: c.title, fontWeight: 'bold' as const, backgroundColor: '#E3EEEA' })),
      ...b.rows.map(r => r.map((v, i) => (v === null || v === '' ? null : b.columns[i]?.num && typeof v === 'number' ? { value: v, type: Number, format: '#,##0.00' } : { value: String(v), type: String }))),
    ]
    const widths = b.columns.map((c, i) => ({ width: Math.min(40, Math.max(c.title.length + 2, ...b.rows.slice(0, 200).map(r => String(r[i] ?? '').length + 2))) }))
    const buf = await writeExcel(data as any, { columns: widths, sheet: b.title.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31), stickyRowsCount: 1 } as any).toBuffer()
    return reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(b.title)}.xlsx`).send(buf)
  })
}
void rows
