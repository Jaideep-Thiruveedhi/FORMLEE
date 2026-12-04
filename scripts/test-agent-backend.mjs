import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Safe launcher for the isolated agent backend integration test.
 *
 * The repository .env points at Render. This runner never reads or forwards
 * those database URLs: it explicitly supplies a localhost-only test URL and
 * refuses to continue if a caller has already supplied a non-local URL.
 */

// 55432 is the required default. Windows Hyper-V excluded-port ranges can
// reserve it on some hosts; only then may the runner fall back to another
// loopback-only port. A caller may override explicitly, but never with a
// non-local host.
function canBindLocalPort(port) {
  return new Promise(resolve => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen(Number(port), '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

const explicitlyRequestedPort = process.env.FORMLEE_AGENT_TEST_DB_PORT
let TEST_DB_PORT = String(explicitlyRequestedPort || '55432')
if (!/^\d{4,5}$/.test(TEST_DB_PORT)) {
  console.error('FORMLEE_AGENT_TEST_DB_PORT must be a numeric local port.')
  process.exit(1)
}
if (!(await canBindLocalPort(TEST_DB_PORT))) {
  if (explicitlyRequestedPort) {
    console.error(`Refusing to run: 127.0.0.1:${TEST_DB_PORT} is not available.`)
    process.exit(1)
  }
  const fallback = '55620'
  if (!(await canBindLocalPort(fallback))) {
    console.error('Neither the required 127.0.0.1:55432 nor the loopback fallback 55620 is available.')
    process.exit(1)
  }
  TEST_DB_PORT = fallback
  console.log(
    `Port 55432 is reserved by the operating system; using the isolated loopback fallback 127.0.0.1:${TEST_DB_PORT}.`
  )
}
const LOCAL_DATABASE_URL =
  `postgresql://postgres:postgres@127.0.0.1:${TEST_DB_PORT}/formlee_agent_test?schema=public`
const LOCAL_AUTH_URL = 'http://localhost:3000'

function isSafeLocalDatabaseUrl(raw) {
  try {
    const url = new URL(raw)
    return (
      (url.protocol === 'postgresql:' || url.protocol === 'postgres:') &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost') &&
      url.port === TEST_DB_PORT &&
      url.pathname === '/formlee_agent_test'
    )
  } catch {
    return false
  }
}

for (const key of ['DATABASE_URL', 'DIRECT_DATABASE_URL']) {
  if (process.env[key] && !isSafeLocalDatabaseUrl(process.env[key])) {
    console.error(
      `Refusing to run: ${key} is not the isolated 127.0.0.1:${TEST_DB_PORT}/formlee_agent_test database.`
    )
    process.exit(1)
  }
}

const env = {
  ...process.env,
  NODE_ENV: 'development',
  DATABASE_URL: LOCAL_DATABASE_URL,
  DIRECT_DATABASE_URL: LOCAL_DATABASE_URL,
  FORMLEE_AGENT_TEST_DB_PORT: TEST_DB_PORT,
  BETTER_AUTH_URL: LOCAL_AUTH_URL,
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  AGENT_MODEL_PROVIDER: 'ollama',
  FORMLEE_STORAGE_DIR: path.join(os.tmpdir(), 'formlee-agent-backend-storage'),
  NEXT_TELEMETRY_DISABLED: '1',
}

// Make the no-paid-AI boundary explicit even if a developer shell exported a
// hosted provider key.
delete env.OPENROUTER_API_KEY
delete env.OPENROUTER_MODEL

const child = spawn(
  process.execPath,
  ['--test', 'scripts/tests/agent-backend-e2e.test.mjs'],
  { cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), env, stdio: 'inherit' }
)

child.on('exit', code => {
  process.exitCode = code == null ? 1 : code
})
