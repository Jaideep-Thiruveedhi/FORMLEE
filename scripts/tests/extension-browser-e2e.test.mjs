import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { buildExtension } from '../../scripts/build-extension.mjs'
import { mapJeeMainField } from '../../src/lib/agent/jee-main.ts'
import {
  directTabMessage as sendDirectTabMessage,
  findChromium,
  launchExtensionContext,
  openExtensionPanel,
  sendFromPanel,
  waitForPet,
} from './support/extension-browser-harness.mjs'

/**
 * Browser-level end-to-end test for the packaged extension.
 *
 * The extension, its MV3 service worker, its Pet content script, the
 * background/content messaging, scanner injection, DOM scan, approval and fill
 * all run for real in Chromium. The Formlee HTTP API is replaced by a local
 * synthetic server because this test must never touch a production Vault,
 * credits, approvals, or an NTA form. The server still returns the real JEE
 * adapter decisions, computed by mapJeeMainField().
 */

const PAGE_PATH = '/apply/agent/jee-main-2027-demo'
const BASE_URL = 'http://localhost:3000'
const TOKEN = 'a'.repeat(64)

const PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>JEE Main 2027 - Synthetic Personal Details</title></head>
<body>
  <main>
    <h1>JEE Main 2027</h1>
    <h2>Personal Details</h2>
    <table>
      <tbody>
        <tr><td>Candidate's Name</td><td><input id="candidate-name" name="candidateName" type="text"></td></tr>
        <tr><td>Email Address</td><td><input id="candidate-email" name="email" type="email"></td></tr>
        <tr><td>Email Address</td><td><input id="candidate-email-duplicate" name="emailDuplicate" type="email"></td></tr>
        <tr><td>Mobile Number</td><td><input id="candidate-mobile" name="mobile" type="tel" disabled></td></tr>
        <tr><td>Father's Name</td><td><input id="candidate-father" name="fatherName" type="text"></td></tr>
        <tr><td>Mother's Name</td><td><input id="candidate-mother" name="motherName" type="text"></td></tr>
        <tr><td>Gender</td><td><select id="candidate-gender" name="gender"><option value="">Select</option><option value="M">Male</option><option value="F">Female</option></select></td></tr>
        <tr><td>Gender</td><td><fieldset><legend>Gender</legend><label><input id="candidate-gender-radio-m" name="genderRadio" type="radio" value="M"> Male</label><label><input id="candidate-gender-radio-f" name="genderRadio" type="radio" value="F"> Female</label></fieldset></td></tr>
        <tr><td>Date of Birth</td><td><input id="candidate-dob" name="dob" type="date"></td></tr>
        <tr><td>Category</td><td><select id="candidate-category" name="category"><option value="">Select</option><option value="GENERAL">General</option><option value="OBC_NCL">OBC-NCL</option></select></td></tr>
      </tbody>
    </table>
  </main>
</body></html>`

const vault = {
  fullName: 'Synthetic Candidate',
  email: 'synthetic@example.test',
  mobileNumber: '9876543210',
  fatherName: 'Synthetic Father',
  motherName: 'Synthetic Mother',
  gender: 'MALE',
  dateOfBirth: '2007-04-19',
  category: 'GENERAL',
}

function json(res, value, status = 200) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type,x-formlee-agent-session',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(value))
}

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return {} }
}

function planFor(fields, page) {
  const items = fields.map(field => {
    const decision = mapJeeMainField({
      label: field.label || '',
      kind: field.kind,
      group: field.group || '',
      inputName: field.inputName || '',
      inputId: field.inputId || '',
      options: Array.isArray(field.options) ? field.options : [],
    }, page.kind)
    return {
      index: field.index,
      label: field.label || '(no label detected)',
      kind: field.kind,
      required: field.required === true,
      status: decision.status,
      canonical: decision.canonical,
      ambiguous: decision.ambiguous,
      needsReview: decision.needsReview,
      reason: decision.reason,
      firedByAi: false,
      group: field.group || '',
      source: 'EXACT_ADAPTER',
      confidence: decision.status === 'mapped' ? 'HIGH' : 'LOW',
      warnings: [],
    }
  })
  return {
    createdAt: new Date().toISOString(),
    adapter: 'jee-main-2027',
    adapterLabel: 'JEE Main 2027 (Session 1)',
    adapterStatus: 'Beta - documentation-backed adapter; live portal not verified',
    adapterNote: 'Synthetic browser test. Local model is not used on the JEE adapter.',
    page: { url: page.url, kind: page.kind, fingerprint: page.fingerprint, supported: true },
    aiUsed: false,
    aiNote: null,
    counts: {
      detected: items.length,
      mapped: items.filter(item => item.status === 'mapped').length,
      ambiguous: items.filter(item => item.status === 'ambiguous').length,
      manual: items.filter(item => item.status === 'manual').length,
      unsafe: items.filter(item => item.status === 'unsafe').length,
      unmapped: items.filter(item => item.status === 'unmapped').length,
    },
    items,
  }
}

function createSyntheticServer() {
  const state = {
    omit: new Set(['email']),
    approvalCalls: 0,
    fillCalls: 0,
    verifyCalls: 0,
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', BASE_URL)
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type,x-formlee-agent-session',
      })
      res.end()
      return
    }
    if (url.pathname === PAGE_PATH) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(PAGE_HTML)
      return
    }
    if (url.pathname === '/api/agent/session') {
      json(res, { ok: true })
      return
    }
    if (url.pathname === '/api/agent/approvals/verify') {
      json(res, { ok: true })
      return
    }
    if (url.pathname.startsWith('/api/billing/reserve/')) {
      json(res, { ok: true })
      return
    }
    if (url.pathname === '/api/agent/tools/execute' && req.method === 'POST') {
      const body = await readJson(req)
      const args = body.args || {}
      if (body.tool === 'scan_supported_application_page') {
        json(res, { ok: true, result: { ok: true, browserAction: { type: 'SCAN_PAGE', payload: {} } } })
        return
      }
      if (body.tool === 'map_application_fields') {
        const plan = planFor(Array.isArray(args.fields) ? args.fields : [], args.page || {})
        json(res, { ok: true, result: { ok: true, data: { plan } } })
        return
      }
      if (body.tool === 'generate_field_preview') {
        const requested = Array.isArray(args.fields) ? args.fields : []
        const values = {}
        const missing = []
        for (const field of requested) {
          if (!state.omit.has(field) && Object.prototype.hasOwnProperty.call(vault, field)) values[field] = vault[field]
          else missing.push(field)
        }
        json(res, { ok: true, result: { ok: true, data: { values, missing, profileFound: true } } })
        return
      }
      if (body.tool === 'request_student_approval') {
        state.approvalCalls += 1
        json(res, { ok: true, result: { ok: true, data: { approvalRef: 'approval_synthetic_1' } } })
        return
      }
      if (body.tool === 'execute_approved_field_fills') {
        state.fillCalls += 1
        json(res, {
          ok: true,
          result: {
            ok: true,
            browserAction: {
              type: 'FILL',
              payload: {
                approvalRef: args.approvalRef,
                reservationId: 'reservation_synthetic_1',
                approved: Array.isArray(args.approved) ? args.approved : [],
              },
            },
          },
        })
        return
      }
      if (body.tool === 'verify_filled_fields') {
        state.verifyCalls += 1
        const results = Array.isArray(args.results) ? args.results : []
        const verifiedCount = results.filter(item => item.status === 'filled').length
        json(res, {
          ok: true,
          result: { ok: true, data: { verifiedCount, unverifiedCount: results.length - verifiedCount } },
        })
        return
      }
      json(res, { ok: false, result: { ok: false, error: 'Unsupported synthetic tool: ' + body.tool } })
      return
    }
    json(res, { error: 'not found' }, 404)
  })
  return { server, state }
}

test('real packaged extension: Pet-only SCAN injects scanner, approves and fills Candidate Name, dispatches events and verifies readback', { timeout: 180000 }, async t => {
  const chromePath = await findChromium()
  if (!chromePath) {
    t.skip('Chromium with extension support is not installed.')
    return
  }

  const extensionDir = path.join(os.tmpdir(), 'formlee-e2e-extension-' + Date.now())
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'formlee-e2e-profile-'))
  const { server, state } = createSyntheticServer()
  await new Promise((resolve, reject) => server.listen(3000, '127.0.0.1', error => error ? reject(error) : resolve()))

  let context
  try {
    const built = await buildExtension({ mode: 'development', outputDir: extensionDir })
    const launched = await launchExtensionContext({
      extensionDir: built.outputDir,
      profileDir,
      chromePath,
    })
    context = launched.context
    const extensionId = launched.extensionId

    const jee = await context.newPage()
    await jee.goto(BASE_URL + PAGE_PATH)
    await waitForPet(jee)

    const panel = await openExtensionPanel(context, extensionId)

    const send = message => sendFromPanel({ panel, target: jee, message })
    const setPaired = async paired => {
      await panel.evaluate(async value => {
        if (value) {
          await chrome.storage.local.set({
            agentToken: value.token,
            agentExpiresAt: value.expiresAt,
          })
        } else {
          await chrome.storage.local.clear()
          await chrome.storage.session.clear()
        }
      }, paired ? { token: TOKEN, expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString() } : null)
    }
    const scan = async () => {
      const response = await send({ type: 'SCAN' })
      assert.equal(response && response.ok, true, JSON.stringify(response))
      return response
    }
    const directTabMessage = message => sendDirectTabMessage({ panel, target: jee, message })

    /* -------------------- unpaired + Pet-only port closure -------------------- */
    await setPaired(false)
    const unpaired = await send({ type: 'SCAN' })
    assert.equal(unpaired.ok, false)
    assert.equal(unpaired.code, 'AGENT_SESSION_INVALID')

    const petOnlyMessage = await directTabMessage({ type: 'FORMLEE_SCAN' })
    assert.equal(petOnlyMessage.ok, false, 'before SCAN the page has the Pet listener but no scanner')
    assert.match(String(petOnlyMessage.error), /port closed|receiving end does not exist/i)

    await setPaired(true)
    assert.equal((await send({ type: 'STATUS' })).connected, true)

    const firstScan = await scan()

    const directScan = await directTabMessage({ type: 'FORMLEE_SCAN' })
    assert.equal(directScan.ok, true, 'SCAN must have injected the scanner')
    assert.ok(directScan.fields.some(field => /candidate'?s name/i.test(field.label)))

    const nameItem = firstScan.plan.items.find(item => /candidate'?s name/i.test(item.label))
    assert.ok(nameItem, 'Candidate Name must be discovered')
    assert.equal(nameItem.status, 'mapped')
    assert.equal(nameItem.canonical, 'fullName')
    assert.equal(nameItem.confidence, 'HIGH')
    assert.equal(firstScan.plan.items.some(item => /mobile number/i.test(item.label)), false, 'disabled fields must not be scanned')

    const values = await send({ type: 'VALUES', fields: [...new Set(firstScan.plan.items.filter(i => i.status === 'mapped').map(i => i.canonical))] })
    assert.equal(values.ok, true)
    assert.equal(values.values.fullName, 'Synthetic Candidate')
    assert.ok(values.missing.includes('email'), 'synthetic Vault intentionally omits email')

    /* ------------------------------ wrong mapping ----------------------------- */
    const wrongMapping = await send({
      type: 'CREATE_APPROVAL',
      approved: [{ index: nameItem.index, canonical: 'email' }],
    })
    assert.equal(wrongMapping.ok, false)
    assert.match(String(wrongMapping.error), /does not match the inspected plan/i)

    /* ------------------------------- stale DOM ------------------------------- */
    await jee.evaluate(() => {
      const cell = document.querySelector('#candidate-name')?.closest('td')?.previousElementSibling
      if (cell) cell.textContent = 'Candidate Full Name'
    })
    const staleApproval = await send({ type: 'CREATE_APPROVAL', approved: [{ index: nameItem.index, canonical: 'fullName' }] })
    assert.equal(staleApproval.ok, true)
    const staleFill = await send({
      type: 'FILL',
      approvalRef: staleApproval.approvalRef,
      approved: [{ index: nameItem.index, canonical: 'fullName' }],
    })
    assert.equal(staleFill.ok, false)
    assert.equal(staleFill.code, 'PAGE_CHANGED')
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-name').value), '')

    /* ------------------------- successful approved fill ---------------------- */
    await jee.reload()
    await waitForPet(jee)
    const freshScan = await scan()
    const freshName = freshScan.plan.items.find(item => item.canonical === 'fullName')
    assert.ok(freshName)

    await jee.evaluate(() => {
      window.__formleeEvents = []
      const control = document.querySelector('#candidate-name')
      control.addEventListener('input', () => window.__formleeEvents.push('input'))
      control.addEventListener('change', () => window.__formleeEvents.push('change'))
    })
    const approval = await send({
      type: 'CREATE_APPROVAL',
      approved: [{ index: freshName.index, canonical: 'fullName' }],
    })
    assert.equal(approval.ok, true)
    const fill = await send({
      type: 'FILL',
      approvalRef: approval.approvalRef,
      approved: [{ index: freshName.index, canonical: 'fullName' }],
    })
    assert.equal(fill.ok, true, JSON.stringify(fill))
    assert.equal(fill.filled, 1)
    assert.equal(fill.unverified, 0)
    assert.equal(fill.results[0].status, 'filled')
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-name').value), 'Synthetic Candidate')
    assert.deepEqual(await jee.evaluate(() => window.__formleeEvents), ['input', 'change'])
    assert.equal(state.fillCalls, 1)
    assert.equal(state.verifyCalls, 1)

    /* ---------------------- failed write / failed readback ------------------- */
    const secondScan = await scan()
    const secondName = secondScan.plan.items.find(item => item.canonical === 'fullName')
    await jee.evaluate(() => {
      const control = document.querySelector('#candidate-name')
      control.value = ''
      control.addEventListener('input', () => { control.value = '' }, { once: true })
    })
    const secondApproval = await send({
      type: 'CREATE_APPROVAL',
      approved: [{ index: secondName.index, canonical: 'fullName' }],
    })
    const unverifiedFill = await send({
      type: 'FILL',
      approvalRef: secondApproval.approvalRef,
      approved: [{ index: secondName.index, canonical: 'fullName' }],
    })
    assert.equal(unverifiedFill.ok, true, JSON.stringify(unverifiedFill))
    assert.equal(unverifiedFill.filled, 0)
    assert.equal(unverifiedFill.unverified, 1)
    assert.equal(unverifiedFill.results[0].status, 'unverified')
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-name').value), '')

    const approveAndFill = async item => {
      const approval = await send({
        type: 'CREATE_APPROVAL',
        approved: [{ index: item.index, canonical: item.canonical }],
      })
      assert.equal(approval.ok, true, JSON.stringify(approval))
      return send({
        type: 'FILL',
        approvalRef: approval.approvalRef,
        approved: [{ index: item.index, canonical: item.canonical }],
      })
    }

    /* -------------------- native date success + invalid date -------------------- */
    vault.dateOfBirth = '2007-04-19'
    const dateScan = await scan()
    const dateItem = dateScan.plan.items.find(item => item.kind === 'date' && item.canonical === 'dateOfBirth')
    assert.ok(dateItem, 'native date control must map to dateOfBirth')
    await jee.evaluate(() => {
      window.__dateEvents = []
      const control = document.querySelector('#candidate-dob')
      control.addEventListener('input', () => window.__dateEvents.push('input'))
      control.addEventListener('change', () => window.__dateEvents.push('change'))
    })
    const dateFill = await approveAndFill(dateItem)
    assert.equal(dateFill.ok, true, JSON.stringify(dateFill))
    assert.equal(dateFill.filled, 1)
    assert.equal(dateFill.results[0].status, 'filled')
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-dob').value), '2007-04-19')
    assert.deepEqual(await jee.evaluate(() => window.__dateEvents), ['input', 'change'])

    vault.dateOfBirth = '19-04-2007'
    await jee.evaluate(() => { document.querySelector('#candidate-dob').value = '' })
    const invalidDateScan = await scan()
    const invalidDateItem = invalidDateScan.plan.items.find(item => item.kind === 'date' && item.canonical === 'dateOfBirth')
    const invalidDateFill = await approveAndFill(invalidDateItem)
    assert.equal(invalidDateFill.ok, true, JSON.stringify(invalidDateFill))
    assert.equal(invalidDateFill.results[0].status, 'no-option')
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-dob').value), '')
    vault.dateOfBirth = '2007-04-19'

    /* ---------------------- radio success + missing option ---------------------- */
    vault.gender = 'FEMALE'
    const radioScan = await scan()
    const radioItem = radioScan.plan.items.find(item => item.kind === 'radio' && item.canonical === 'gender')
    assert.ok(radioItem, 'radio group must map to gender')
    await jee.evaluate(() => {
      window.__radioEvents = []
      const control = document.querySelector('#candidate-gender-radio-f')
      control.addEventListener('input', () => window.__radioEvents.push('input'))
      control.addEventListener('change', () => window.__radioEvents.push('change'))
    })
    const radioFill = await approveAndFill(radioItem)
    assert.equal(radioFill.ok, true, JSON.stringify(radioFill))
    assert.equal(radioFill.filled, 1)
    assert.equal(radioFill.results[0].status, 'filled')
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-gender-radio-f').checked), true)
    assert.deepEqual(await jee.evaluate(() => window.__radioEvents), ['input', 'change'])

    vault.gender = 'NONBINARY'
    await jee.evaluate(() => {
      document.querySelector('#candidate-gender-radio-m').checked = false
      document.querySelector('#candidate-gender-radio-f').checked = false
    })
    const noOptionScan = await scan()
    const noOptionRadio = noOptionScan.plan.items.find(item => item.kind === 'radio' && item.canonical === 'gender')
    const noOptionFill = await approveAndFill(noOptionRadio)
    assert.equal(noOptionFill.ok, true, JSON.stringify(noOptionFill))
    assert.equal(noOptionFill.results[0].status, 'no-option')
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-gender-radio-f').checked), false)

    vault.gender = 'FEMALE'
    const radioUnverifiedScan = await scan()
    const radioUnverifiedItem = radioUnverifiedScan.plan.items.find(item => item.kind === 'radio' && item.canonical === 'gender')
    await jee.evaluate(() => {
      const control = document.querySelector('#candidate-gender-radio-f')
      control.addEventListener('change', () => { control.checked = false }, { once: true })
    })
    const radioUnverified = await approveAndFill(radioUnverifiedItem)
    assert.equal(radioUnverified.ok, true, JSON.stringify(radioUnverified))
    assert.equal(radioUnverified.filled, 0)
    assert.equal(radioUnverified.unverified, 1)
    assert.equal(radioUnverified.results[0].status, 'unverified')
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-gender-radio-f').checked), false)
    vault.gender = 'MALE'

    /* ----------------------- duplicate labels stay index-safe ------------------- */
    state.omit.delete('email')
    const duplicateScan = await scan()
    const duplicateEmails = duplicateScan.plan.items.filter(item => item.canonical === 'email' && /^email address$/i.test(item.label))
    assert.equal(duplicateEmails.length, 2, 'both duplicate Email Address labels must be discovered independently')
    const duplicateFill = await approveAndFill(duplicateEmails[0])
    assert.equal(duplicateFill.ok, true, JSON.stringify(duplicateFill))
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-email').value), 'synthetic@example.test')
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-email-duplicate').value), '')
    state.omit.add('email')

    /* ------------------------- missing Vault value at fill ---------------------- */
    await jee.evaluate(() => {
      document.querySelector('#candidate-email').value = ''
      document.querySelector('#candidate-email-duplicate').value = ''
    })
    const missingScan = await scan()
    const missingName = missingScan.plan.items.find(item => item.canonical === 'fullName' && item.status === 'mapped')
    const missingEmail = missingScan.plan.items.find(item => item.canonical === 'email' && /^email address$/i.test(item.label))
    const missingApproval = await send({
      type: 'CREATE_APPROVAL',
      approved: [
        { index: missingName.index, canonical: 'fullName' },
        { index: missingEmail.index, canonical: 'email' },
      ],
    })
    const missingFill = await send({
      type: 'FILL',
      approvalRef: missingApproval.approvalRef,
      approved: [
        { index: missingName.index, canonical: 'fullName' },
        { index: missingEmail.index, canonical: 'email' },
      ],
    })
    const missingByIndex = new Map(missingFill.results.map(result => [result.index, result]))
    assert.equal(missingFill.ok, true, JSON.stringify(missingFill))
    assert.equal(missingByIndex.get(missingName.index).status, 'filled')
    assert.equal(missingByIndex.get(missingEmail.index).status, 'no-saved-value')
    assert.equal(await jee.evaluate(() => document.querySelector('#candidate-email').value), '')
  } finally {
    if (context) await context.close().catch(() => {})
    await new Promise(resolve => server.close(() => resolve()))
    await rm(profileDir, { recursive: true, force: true }).catch(() => {})
    await rm(extensionDir, { recursive: true, force: true }).catch(() => {})
  }
})
