import path from 'node:path'

const need = (k: string) => {
  const v = process.env[k]
  if (!v) throw new Error(`Missing environment variable ${k}`)
  return v
}
export const config = {
  port: Number(process.env.PORT ?? 8080),
  host: process.env.HOST ?? '127.0.0.1',
  databaseUrl: need('DATABASE_URL'),
  setupCode: process.env.SETUP_CODE ?? '',
  secureCookies: process.env.COOKIE_SECURE !== 'false',
  timezone: process.env.TZ_NAME ?? 'Asia/Riyadh',
  uploadDir: path.resolve(process.env.UPLOAD_DIR ?? './uploads'),
  webDir: path.resolve(process.env.WEB_DIR ?? './dist'),
}
