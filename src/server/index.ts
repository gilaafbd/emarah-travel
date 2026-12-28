import { buildApp } from './app.ts'
import { config } from './config.ts'
import { migrate, pool } from './db.ts'
import { startSender } from './notify.ts'

await migrate()
const app = await buildApp()
await app.listen({ port: config.port, host: config.host })
startSender()
console.log(`Emarah Travel is running on ${config.host}:${config.port}`)
for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, async () => { await app.close(); await pool.end(); process.exit(0) })
