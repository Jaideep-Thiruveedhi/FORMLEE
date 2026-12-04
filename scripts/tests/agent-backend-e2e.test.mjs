import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { PrismaClient } from '@prisma/client'
import { buildExtension } from '../../scripts/build-extension.mjs'
import {
  findChromium,
  launchExtensionContext,
  openExtensionPanel,
  sendFromPanel,
  waitForPet,
} from './support/extension-browser-harness.mjs'

/**
 * Real backend integration test for the paired FORMLEE browser agent.
 *
 * This test starts an ephemeral PostgreSQL 16 container with no volume, applies
 * the tracked Prisma migrations, starts the real Next.js application on
 * localhost:3000, creates a synthetic Better Auth account, owns a workspace,
 * saves a synthetic Student Vault profile, seeds exactly one test credit, and
 * drives the real extension through SCAN → VALUES → approval → fill → readback.
 *
 * The only test-only shortcut is the one local credit grant. No Render service,
 * production database, real Student Vault, payment provider, or AI API is used.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const APP_URL = 'http://localhost:3000'
const PAGE_PATH = '/apply/agent/jee-main-2027-demo'
const TEST_DB_PORT = String(process.env.FORMLEE_AGENT_TEST_DB_PORT || '55432')
const LOCAL_DATABASE_URL =
  `postgresql://postgres:postgres@127.0.0.1:${TEST_DB_PORT}/formlee_agent_test?schema=public`
const CONTAINER_NAME = 'formlee-agent-test-' + process.pid + '-' + Date.now()
const FULL_NAME = 'Synthetic Backend Candidate'
const FATHER_NAME = 'Synthetic Father'
const MOTHER_NAME = 'Synthetic Mother'
const MOBILE_NUMBER = '9876543210'
const PERMANENT_ADDRESS = '12 Synthetic Lane, Patna'
const CORRESPONDENCE_ADDRESS = '45 Correspondence Road, Delhi'
const DATE_OF_BIRTH = '2008-05-14'

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function assertIsolatedDatabaseEnv() {
  for (const key of ['DATABASE_URL', 'DIRECT_DATABASE_URL']) {
    const raw = process.env[key]
    assert.ok(raw, `${key} must be supplied by scripts/test-agent-backend.mjs`)
    const url = new URL(raw)
    assert.ok(
      ['postgresql:', 'postgres:'].includes(url.protocol),
      `${key} must be a PostgreSQL URL`
    )
    assert.ok(
      ['127.0.0.1', 'localhost'].includes(url.hostname),
      `${key} must resolve to localhost`
    )
    assert.equal(url.port, TEST_DB_PORT, `${key} must use the isolated test port ${TEST_DB_PORT}`)
    assert.equal(url.pathname, '/formlee_agent_test', `${key} must use formlee_agent_test`)
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180000,
    ...options,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const message = (result.stderr || result.stdout || '').trim().slice(0, 1200)
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}): ${message}`)
  }
  return result.stdout
}

function docker(args, options = {}) {
  return run('docker', args, options)
}

function dockerAvailable() {
  const result = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    encoding: 'utf8',
    timeout: 30000,
  })
  return result.status === 0 && !!String(result.stdout || '').trim()
}

async function assertPortFree(port) {
  const inUse = await new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
    socket.setTimeout(1500, () => { socket.destroy(); resolve(false) })
  })
  assert.equal(inUse, false, `Port ${port} is already in use; refusing to attach to an unknown service.`)
}

async function startPostgres() {
  const existing = docker([
    'ps',
    '-a',
    '--filter',
    'name=^/' + CONTAINER_NAME + '$',
    '--format',
    '{{.Names}}',
  ])
  assert.equal(existing.trim(), '', `Container ${CONTAINER_NAME} already exists`)
  docker([
    'run',
    '--rm',
    '-d',
    '--name',
    CONTAINER_NAME,
    '-e',
    'POSTGRES_USER=postgres',
    '-e',
    'POSTGRES_PASSWORD=postgres',
    '-e',
    'POSTGRES_DB=formlee_agent_test',
    '-p',
    `127.0.0.1:${TEST_DB_PORT}:5432`,
    'postgres:16-alpine',
  ])
}

async function waitForPostgres() {
  const deadline = Date.now() + 90000
  while (Date.now() < deadline) {
    const result = spawnSync(
      'docker',
      ['exec', CONTAINER_NAME, 'pg_isready', '-U', 'postgres', '-d', 'formlee_agent_test'],
      { encoding: 'utf8', timeout: 10000 }
    )
    if (result.status === 0) return
    await wait(500)
  }
  throw new Error('PostgreSQL container did not become ready within 90 seconds.')
}

function runPrisma(args) {
  const env = {
    ...process.env,
    DATABASE_URL: LOCAL_DATABASE_URL,
    DIRECT_DATABASE_URL: LOCAL_DATABASE_URL,
  }
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js'), ...args],
    { cwd: ROOT, env, encoding: 'utf8', timeout: 180000 }
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    const message = (result.stderr || result.stdout || '').trim().slice(0, 1600)
    throw new Error(`prisma ${args.join(' ')} failed: ${message}`)
  }
}

function startApp() {
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    DATABASE_URL: LOCAL_DATABASE_URL,
    DIRECT_DATABASE_URL: LOCAL_DATABASE_URL,
    BETTER_AUTH_URL: APP_URL,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET || 'local-test-only-secret-at-least-32-characters',
    AGENT_MODEL_PROVIDER: 'ollama',
    FORMLEE_STORAGE_DIR: process.env.FORMLEE_STORAGE_DIR || path.join(os.tmpdir(), 'formlee-agent-backend-storage'),
    NEXT_TELEMETRY_DISABLED: '1',
  }
  delete env.OPENROUTER_API_KEY
  delete env.OPENROUTER_MODEL
  return spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next'), 'dev', '-p', '3000'],
    { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] }
  )
}

async function waitForApp(child) {
  let output = ''
  child.stdout.on('data', chunk => { output += String(chunk) })
  child.stderr.on('data', chunk => { output += String(chunk) })
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    if (child.exitCode != null) {
      throw new Error('Next.js exited before becoming ready:\n' + output.slice(-2500))
    }
    try {
      const response = await fetch(APP_URL + PAGE_PATH)
      if (response.ok) return
    } catch {
      // keep waiting
    }
    await wait(500)
  }
  throw new Error('Next.js did not become ready within 120 seconds:\n' + output.slice(-2500))
}

function stopProcessTree(child) {
  if (!child || child.exitCode != null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { encoding: 'utf8' })
  } else {
    child.kill('SIGTERM')
  }
}

function stopContainer() {
  spawnSync('docker', ['rm', '-f', CONTAINER_NAME], { encoding: 'utf8', timeout: 30000 })
}

/* ------------------------------ HTTP harness ------------------------------ */

function createJar() {
  return { cookies: new Map() }
}

function storeCookies(jar, response) {
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : []
  for (const raw of setCookies) {
    const [pair] = raw.split(';')
    const equals = pair.indexOf('=')
    if (equals > 0) jar.cookies.set(pair.slice(0, equals).trim(), pair.slice(equals + 1).trim())
  }
}

async function request(jar, pathname, init = {}) {
  const headers = new Headers(init.headers ?? {})
  if (jar && jar.cookies.size > 0) {
    headers.set('cookie', Array.from(jar.cookies, ([name, value]) => `${name}=${value}`).join('; '))
  }
  let body = init.body
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) {
    headers.set('content-type', 'application/json')
    body = JSON.stringify(body)
  }
  const response = await fetch(APP_URL + pathname, {
    ...init,
    body,
    headers,
    redirect: 'manual',
  })
  if (jar) storeCookies(jar, response)
  const text = await response.text()
  let json = null
  try { json = text.length > 0 ? JSON.parse(text) : null } catch { json = null }
  return { response, status: response.status, body: json, text }
}

/* -------------------------------- test ---------------------------------- */

test('real backend: Better Auth + owned workspace + Vault + pairing + approval + credits + extension fill', { timeout: 360000 }, async t => {
  assertIsolatedDatabaseEnv()

  if (!dockerAvailable()) {
    t.skip('Docker is not available; refusing to use an external database.')
    return
  }

  const chromiumPath = await findChromium()
  if (!chromiumPath) {
    t.skip('Chromium with extension support is not installed.')
    return
  }

  let app
  let prisma
  let context
  let extensionDir
  let profileDir
  let agentsMdBefore
  let agentsMdPath
  let agentsMdChanged = false

  try {
    agentsMdPath = path.join(ROOT, 'AGENTS.md')
    agentsMdBefore = await readFile(agentsMdPath).catch(() => null)

    await assertPortFree(3000)
    await assertPortFree(Number(TEST_DB_PORT))

    console.log(`[agent-backend-e2e] starting ephemeral PostgreSQL on 127.0.0.1:${TEST_DB_PORT}`)
    await startPostgres()
    await waitForPostgres()

    console.log('[agent-backend-e2e] applying Prisma migrations to formlee_agent_test')
    runPrisma(['generate'])
    runPrisma(['migrate', 'deploy'])

    prisma = new PrismaClient()

    // Assert the actual database connection before any data writes.
    const databaseName = await prisma.$queryRaw`SELECT current_database() AS name`
    assert.equal(databaseName[0].name, 'formlee_agent_test')

    console.log('[agent-backend-e2e] starting real Next.js app on http://localhost:3000')
    app = startApp()
    await waitForApp(app)

    /* 1. Better Auth synthetic account registration. */
    const email = `formlee-agent-${Date.now()}@example.com`
    const password = 'Synthetic-Agent-Password-123!'
    const jar = createJar()
    const signUp = await request(jar, '/api/auth/sign-up/email', {
      method: 'POST',
      headers: { origin: APP_URL },
      body: { name: 'Synthetic Agent Candidate', email, password },
    })
    assert.equal(signUp.status, 200, signUp.text)
    assert.ok(jar.cookies.size > 0, 'Better Auth sign-up must set a session cookie')
    const user = await prisma.user.findUnique({ where: { email } })
    assert.ok(user, 'Better Auth user must exist in the isolated database')
    console.log('[agent-backend-e2e] authentication: PASS')

    /* 2. Owned workspace creation. */
    const workspaceResponse = await request(jar, '/api/apply/workspace', { method: 'POST' })
    assert.equal(workspaceResponse.status, 200, workspaceResponse.text)
    const workspace = await prisma.workspace.findUnique({ where: { userId: user.id } })
    assert.ok(workspace, 'signed-in user must own a workspace')
    assert.equal(workspace.id.length, 64)
    console.log('[agent-backend-e2e] workspace ownership: PASS')

    /* 3. Student Vault profile creation through the real route. */
    const profileResponse = await request(jar, '/api/apply/profile', {
      method: 'PUT',
      body: {
        fullName: FULL_NAME,
        email,
        mobileNumber: MOBILE_NUMBER,
        gender: 'FEMALE',
        dateOfBirth: DATE_OF_BIRTH,
        fatherName: FATHER_NAME,
        motherName: MOTHER_NAME,
        permanentAddressLine: PERMANENT_ADDRESS,
        permanentCity: 'Patna',
        permanentDistrict: 'Patna',
        permanentState: 'Bihar',
        permanentPinCode: '800001',
        permanentCountry: 'India',
        currentSameAsPermanent: false,
        currentAddressLine: CORRESPONDENCE_ADDRESS,
        currentCity: 'New Delhi',
        currentDistrict: 'New Delhi',
        currentState: 'Delhi',
        currentPinCode: '110001',
        currentCountry: 'India',
        category: 'GENERAL',
        categoryConfirmed: true,
      },
    })
    assert.equal(profileResponse.status, 200, profileResponse.text)
    assert.equal(profileResponse.body.profile.fullName, FULL_NAME)
    const profileRow = await prisma.studentProfile.findUnique({ where: { workspaceId: workspace.id } })
    assert.equal(profileRow.fullName, FULL_NAME)
    console.log('[agent-backend-e2e] Student Vault profile: PASS')

    /* 4. Seed exactly one local test credit. This is the only test-only
       database shortcut; reserve/consume/release below use real business logic. */
    await prisma.$transaction(async tx => {
      const account = await tx.creditAccount.upsert({
        where: { userId: user.id },
        update: { balance: 1, totalEarned: 1, totalSpent: 0 },
        create: { userId: user.id, balance: 1, totalEarned: 1, totalSpent: 0 },
      })
      await tx.creditLedgerEntry.create({
        data: {
          accountId: account.id,
          type: 'GRANT',
          amount: 1,
          balanceAfter: 1,
          idempotencyKey: 'synthetic-agent-e2e-grant-' + user.id,
          description: 'Isolated synthetic test grant',
        },
      })
    })
    console.log('[agent-backend-e2e] one local test credit seeded')

    /* 5. Real pairing ticket generation. */
    const ticket = await request(jar, '/api/agent/pairing-ticket', { method: 'POST' })
    assert.equal(ticket.status, 200, ticket.text)
    assert.ok(ticket.body.code)
    console.log('[agent-backend-e2e] pairing ticket: PASS')

    /* 6. Real extension pairing through the MV3 background worker. */
    extensionDir = path.join(os.tmpdir(), 'formlee-agent-backend-extension-' + Date.now())
    profileDir = await mkdtemp(path.join(os.tmpdir(), 'formlee-agent-backend-profile-'))
    const built = await buildExtension({ mode: 'development', outputDir: extensionDir })
    const launched = await launchExtensionContext({
      extensionDir: built.outputDir,
      profileDir,
      chromePath: chromiumPath,
    })
    context = launched.context
    const panel = await openExtensionPanel(context, launched.extensionId)
    const jee = await context.newPage()
    await jee.goto(APP_URL + PAGE_PATH)
    await waitForPet(jee)

    const send = message => sendFromPanel({ panel, target: jee, message })
    const pair = await send({ type: 'PAIR', code: ticket.body.code })
    assert.equal(pair.ok, true, JSON.stringify(pair))
    const status = await send({ type: 'STATUS' })
    assert.equal(status.ok, true)
    assert.equal(status.connected, true)
    const storedToken = await panel.evaluate(async () => {
      const value = await chrome.storage.local.get(['agentToken'])
      return value.agentToken
    })
    assert.match(storedToken, /^[0-9a-f]{64}$/)
    console.log('[agent-backend-e2e] extension pairing: PASS')

    /* 7. SCAN against the real local JEE Personal Details fixture. */
    const scan = await send({ type: 'SCAN' })
    assert.equal(scan.ok, true, JSON.stringify(scan))

    const expectedFields = [
      { canonical: 'fullName', label: /candidate'?s name/i, selector: '#fixture-candidate-name', domValue: FULL_NAME, vaultValue: FULL_NAME },
      { canonical: 'dateOfBirthDay', label: /^day$/i, selector: '#fixture-dob-day', domValue: '14', vaultValue: '14' },
      { canonical: 'dateOfBirthMonth', label: /^month$/i, selector: '#fixture-dob-month', domValue: 'May', vaultValue: 'May' },
      { canonical: 'dateOfBirthYear', label: /^year$/i, selector: '#fixture-dob-year', domValue: '2008', vaultValue: '2008' },
      { canonical: 'dateOfBirth', label: /date of birth.*native/i, controlKind: 'date', selector: '#fixture-native-dob', domValue: DATE_OF_BIRTH, vaultValue: DATE_OF_BIRTH },
      { canonical: 'gender', label: /^gender$/i, controlKind: 'select', selector: '#fixture-gender', domValue: 'F', vaultValue: 'FEMALE' },
      { canonical: 'gender', label: /^gender$/i, controlKind: 'radio', selector: '#fixture-gender-radio-f', domValue: true, vaultValue: 'FEMALE', read: 'checked' },
      { canonical: 'fatherName', label: /father/i, selector: '#fixture-father-name', domValue: FATHER_NAME, vaultValue: FATHER_NAME },
      { canonical: 'motherName', label: /mother/i, selector: '#fixture-mother-name', domValue: MOTHER_NAME, vaultValue: MOTHER_NAME },
      { canonical: 'category', label: /^category$/i, selector: '#fixture-category', domValue: 'GENERAL', vaultValue: 'GENERAL' },
      { canonical: 'email', label: /^email address$/i, selector: '#fixture-email', domValue: email, vaultValue: email },
      { canonical: 'mobileNumber', label: /^mobile number$/i, selector: '#fixture-mobile', domValue: MOBILE_NUMBER, vaultValue: MOBILE_NUMBER },
      { canonical: 'permanentAddressLine', label: /permanent address/i, selector: '#fixture-permanent-address', domValue: PERMANENT_ADDRESS, vaultValue: PERMANENT_ADDRESS },
      { canonical: 'currentAddressLine', label: /correspondence address/i, selector: '#fixture-correspondence-address', domValue: CORRESPONDENCE_ADDRESS, vaultValue: CORRESPONDENCE_ADDRESS },
    ]

    const selected = expectedFields.map(field => {
      const item = scan.plan.items.find(candidate =>
        candidate.status === 'mapped' &&
        candidate.canonical === field.canonical &&
        (!field.controlKind || candidate.kind === field.controlKind) &&
        field.label.test(candidate.label)
      )
      assert.ok(item, `${field.canonical} must be mapped from the real scan`)
      assert.equal(item.confidence, 'HIGH', `${field.canonical} must be HIGH confidence`)
      assert.equal(item.needsReview, false, `${field.canonical} must not require review`)
      return { ...field, index: item.index, planLabel: item.label }
    })
    assert.equal(new Set(selected.map(field => field.index)).size, selected.length, 'each expected field must use a unique control')
    console.log('[agent-backend-e2e] SCAN / field mapping: PASS')
    for (const field of selected) console.log(`  mapped ${field.canonical} ← ${field.planLabel}`)

    /* 8. VALUES from the real Student Vault. */
    const values = await send({ type: 'VALUES', fields: selected.map(field => field.canonical) })
    assert.equal(values.ok, true, JSON.stringify(values))
    assert.equal(values.profileFound, true)
    for (const field of selected) {
      assert.equal(values.values[field.canonical], field.vaultValue, `${field.canonical} Vault value`)
      assert.equal(values.missing.includes(field.canonical), false, `${field.canonical} must not be missing`)
    }
    console.log('[agent-backend-e2e] VALUES / Vault retrieval: PASS')

    /* 9. One explicit approval for every verified field; this keeps the test
       to a single credit reservation. */
    const approved = selected.map(field => ({ index: field.index, canonical: field.canonical }))
    const approvalResponse = await send({ type: 'CREATE_APPROVAL', approved })
    assert.equal(approvalResponse.ok, true, JSON.stringify(approvalResponse))
    assert.match(approvalResponse.approvalRef, /^[0-9a-f]{64}$/)
    const approvalBefore = await prisma.agentToolApproval.findUnique({
      where: { id: approvalResponse.approvalRef },
    })
    assert.equal(approvalBefore.workspaceId, workspace.id)
    assert.equal(approvalBefore.userId, user.id)
    assert.equal(approvalBefore.agentSessionId, storedToken)
    assert.equal(approvalBefore.status, 'APPROVED')
    assert.deepEqual(
      [...approvalBefore.approvedFieldIds].sort(),
      [...new Set(selected.map(field => field.canonical))].sort()
    )
    console.log('[agent-backend-e2e] approval creation: PASS')

    /* 10. Actual autofill through the real extension and backend. */
    await jee.evaluate(selectors => {
      window.__formleeBackendEvents = {}
      for (const selector of selectors) {
        const control = document.querySelector(selector)
        window.__formleeBackendEvents[selector] = []
        control.addEventListener('input', () => window.__formleeBackendEvents[selector].push('input'))
        control.addEventListener('change', () => window.__formleeBackendEvents[selector].push('change'))
      }
    }, selected.map(field => field.selector))

    const fill = await send({
      type: 'FILL',
      approvalRef: approvalResponse.approvalRef,
      approved,
    })
    assert.equal(fill.ok, true, JSON.stringify(fill))
    assert.equal(fill.filled, selected.length)
    assert.equal(fill.unverified, 0)
    assert.equal(fill.results.length, selected.length)

    const fillByIndex = new Map(fill.results.map(result => [result.index, result]))
    const domValues = await jee.evaluate(fields =>
      fields.map(field => {
        const control = document.querySelector(field.selector)
        if (!control) return null
        return field.read === 'checked' ? control.checked === true : control.value
      }),
    selected.map(field => ({ selector: field.selector, read: field.read })))
    const eventsBySelector = await jee.evaluate(selectors =>
      selectors.map(selector => window.__formleeBackendEvents[selector] || []),
    selected.map(field => field.selector))

    selected.forEach((field, index) => {
      const result = fillByIndex.get(field.index)
      assert.ok(result, `${field.canonical} fill result`)
      assert.equal(result.status, 'filled', `${field.canonical} fill status`)
      assert.equal(domValues[index], field.domValue, `${field.canonical} DOM value`)
      assert.deepEqual(eventsBySelector[index], ['input', 'change'], `${field.canonical} event order`)
    })
    console.log('[agent-backend-e2e] autofill + event dispatch: PASS')

    /* 11–12. Database proof: approval, reservation, receipt and consumption. */
    const approval = await prisma.agentToolApproval.findUnique({
      where: { id: approvalResponse.approvalRef },
    })
    assert.equal(approval.status, 'CREDIT_CONSUMED')
    assert.ok(approval.verificationReceipt, 'verification receipt must be stored')
    assert.equal(approval.verificationReceipt.outcome, 'VERIFIED')
    assert.equal(approval.verificationReceipt.verifiedCount, selected.length)
    assert.equal(approval.verificationReceipt.results.length, selected.length)

    const reservation = await prisma.creditReservation.findFirst({
      where: {
        workspaceId: workspace.id,
        idempotencyKey: approval.id,
        agentSessionId: storedToken,
      },
    })
    assert.ok(reservation, 'the approval must have a credit reservation')
    assert.equal(reservation.status, 'CONSUMED')
    assert.equal(reservation.amount, 1)

    const account = await prisma.creditAccount.findUnique({ where: { userId: user.id } })
    assert.equal(account.balance, 0)
    assert.equal(account.totalSpent, 1)
    assert.equal(account.totalEarned, 1)

    const ledger = await prisma.creditLedgerEntry.findMany({
      where: { accountId: account.id },
      orderBy: { createdAt: 'asc' },
    })
    assert.deepEqual(ledger.map(entry => entry.type), ['GRANT', 'RESERVE', 'CONSUME'])
    assert.deepEqual(ledger.map(entry => entry.amount), [1, -1, 0])

    const savedProfile = await prisma.studentProfile.findUnique({ where: { workspaceId: workspace.id } })
    assert.equal(savedProfile.fullName, FULL_NAME)
    assert.equal(savedProfile.fatherName, FATHER_NAME)
    assert.equal(savedProfile.motherName, MOTHER_NAME)
    assert.equal(savedProfile.permanentAddressLine, PERMANENT_ADDRESS)
    assert.equal(savedProfile.currentAddressLine, CORRESPONDENCE_ADDRESS)

    const agentSession = await prisma.agentSession.findUnique({ where: { id: storedToken } })
    assert.ok(agentSession)
    assert.equal(agentSession.workspaceId, workspace.id)
    assert.equal(agentSession.revokedAt, null)

    console.log('[agent-backend-e2e] readback verification receipt: PASS')
    console.log('[agent-backend-e2e] credit reservation + consumption: PASS')
    console.log('[agent-backend-e2e] ALL REAL BACKEND STAGES PASSED')
  } finally {
    if (context) await context.close().catch(() => {})
    stopProcessTree(app)
    if (prisma) await prisma.$disconnect().catch(() => {})
    if (extensionDir) await rm(extensionDir, { recursive: true, force: true }).catch(() => {})
    if (profileDir) await rm(profileDir, { recursive: true, force: true }).catch(() => {})
    if (agentsMdBefore && agentsMdPath) {
      const current = await readFile(agentsMdPath).catch(() => null)
      if (current && !current.equals(agentsMdBefore)) {
        await writeFile(agentsMdPath, agentsMdBefore)
        agentsMdChanged = true
      }
    }
    stopContainer()
    if (agentsMdChanged) console.log('[agent-backend-e2e] restored AGENTS.md side effect from next dev')
  }
})
