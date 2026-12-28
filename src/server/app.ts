import fs from 'node:fs'
import path from 'node:path'
import cookie from '@fastify/cookie'
import helmet from '@fastify/helmet'
import multipart from '@fastify/multipart'
import staticFiles from '@fastify/static'
import Fastify from 'fastify'
import auth from './auth.ts'
import { config } from './config.ts'
import { one, pool } from './db.ts'
import { AppError } from './http.ts'
import adjustments from './routes/accounts.ts'
import admin from './routes/admin.ts'
import cashbook from './routes/cashbook.ts'
import clients from './routes/clients.ts'
import dashboard from './routes/dashboard.ts'
import filesRoutes from './routes/files.ts'
import gds from './routes/gds.ts'
import messages from './routes/messages.ts'
import plv from './routes/plv.ts'
import recon from './routes/recon.ts'
import reports from './routes/reports.ts'
import sales from './routes/sales.ts'
import targets from './routes/targets.ts'

const DB_MESSAGES: Record<string, string> = {
  '23505': 'A record with the same value already exists',
  '23503': 'This record is used elsewhere, so it cannot be changed this way',
  '23514': 'One of the values is not allowed',
}

export async function buildApp() {
  const app = Fastify({ trustProxy: ['loopback', 'linklocal', 'uniquelocal'], bodyLimit: 20 * 1024 * 1024, logger: false })
  await app.register(helmet, {
    contentSecurityPolicy: { directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:'],
      fontSrc: ["'self'", 'data:'], connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"], upgradeInsecureRequests: config.secureCookies ? [] : null,
    } },
    referrerPolicy: { policy: 'same-origin' },
  })
  await app.register(cookie)
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 20 } })

  // only this site's own pages may change data
  app.addHook('onRequest', async req => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !req.headers.origin) return
    let host = ''
    try { host = new URL(req.headers.origin).host } catch { /* malformed */ }
    if (host !== req.host) throw new AppError(403, 'This request came from another site')
  })
  app.addHook('onSend', async (req, reply) => { if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store') })

  app.setErrorHandler((e: any, req, reply) => {
    if (e instanceof AppError) return reply.code(e.status).send({ error: e.message })
    if (DB_MESSAGES[e.code]) {
      const dup = e.constraint === 'sales_ticket_uq' ? 'This ticket is already entered for this passenger' : DB_MESSAGES[e.code]
      return reply.code(409).send({ error: dup })
    }
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.statusCode === 413 ? 'The file is too large' : 'The request could not be read' })
    // details stay in the server log, never on the screen
    console.error(new Date().toISOString(), req.method, req.url.split('?')[0], e)
    return reply.code(500).send({ error: 'Something went wrong. Please try again.' })
  })

  app.get('/healthz', async () => ((await one(pool, 'select 1 ok')) ? { ok: true } : { ok: false }))

  await app.register(async a => {
    await auth(a)
    for (const r of [admin, filesRoutes, clients, sales, gds, cashbook, adjustments, plv, recon, reports, dashboard, targets, messages]) await r(a)
  })

  if (fs.existsSync(path.join(config.webDir, 'index.html'))) {
    await app.register(staticFiles, { root: config.webDir, wildcard: false, setHeaders: (res: any, p: string) => {
      res.header('cache-control', p.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache')
    } })
    app.setNotFoundHandler((req, reply) => {
      if (/^\/(api|assets)\//.test(req.url) || req.method !== 'GET') return reply.code(404).send({ error: 'Not found' })
      return reply.sendFile('index.html')
    })
  }
  return app
}
