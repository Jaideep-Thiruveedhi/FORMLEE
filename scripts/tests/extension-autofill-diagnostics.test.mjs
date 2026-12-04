import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const EXT = path.join(ROOT, 'extensions', 'formlee-apply-agent')
const require = createRequire(import.meta.url)
const Diagnostics = require(path.join(EXT, 'shared', 'autofill-diagnostics.js'))
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8')

const approved = [{ index: 3, canonical: 'fullName' }]
const plan = { items: [{
  index: 3,
  label: 'Candidate Name',
  status: 'mapped',
  canonical: 'fullName',
  confidence: 'HIGH',
  needsReview: false,
  kind: 'text',
  source: 'EXACT_ADAPTER',
}] }

test('diagnostics mark each actually observed stage PASS without exposing field values', () => {
  const privateSyntheticValue = 'SYNTHETIC PRIVATE CANDIDATE NAME'
  const reports = Diagnostics.buildReports(approved, plan, {
    pairingIdentity: true,
    profileFound: true,
    values: { fullName: privateSyntheticValue },
    approvalAccepted: true,
    backgroundDelivered: true,
    fillResponse: {
      contentReceived: true,
      results: [{ index: 3, targetFound: true, status: 'filled', eventsDispatched: true, value: privateSyntheticValue }],
    },
    finalResults: [{ index: 3, status: 'filled' }],
  })
  const report = reports[0]
  for (const [key] of Diagnostics.STAGE_ORDER) assert.equal(report.stages[key].status, 'PASS', key)
  const formatted = Diagnostics.formatReports(reports, () => 'Candidate name')
  assert.match(formatted, /PASS — Student profile connected/)
  assert.match(formatted, /PASS — Final value verified/)
  assert.ok(!JSON.stringify(reports).includes(privateSyntheticValue))
  assert.ok(!formatted.includes(privateSyntheticValue))
})

test('diagnostics identify failures and leave unreached stages as NOT RUN', () => {
  const reports = Diagnostics.buildReports(approved, plan, {
    profileFound: false,
    values: {},
    approvalAccepted: false,
    approvalCode: 'APPROVAL_REJECTED',
    backgroundDelivered: false,
    backgroundCode: 'MESSAGE_CHANNEL_CLOSED',
  })
  const stages = reports[0].stages
  assert.equal(stages.profileConnected.status, 'FAIL')
  assert.equal(stages.valueAvailable.status, 'FAIL')
  assert.equal(stages.labelDetected.status, 'PASS')
  assert.equal(stages.mapping.status, 'PASS')
  assert.equal(stages.approvalRegistered.status, 'FAIL')
  assert.equal(stages.backgroundMessage.status, 'FAIL')
  assert.equal(stages.contentScriptReceived.status, 'NOT_RUN')
  assert.equal(stages.targetInputFound.status, 'NOT_RUN')
  assert.equal(stages.valueAssignment.status, 'NOT_RUN')
  assert.equal(stages.finalValueVerified.status, 'NOT_RUN')
})

test('diagnostics distinguish content delivery, missing targets, portal rejection and final mismatch', () => {
  const reports = Diagnostics.buildReports(approved, plan, {
    profileFound: true,
    values: { fullName: 'synthetic value' },
    approvalAccepted: true,
    backgroundDelivered: true,
    fillResponse: {
      contentReceived: true,
      results: [{ index: 3, targetFound: false, status: 'unverified', code: 'DOM_VALUE_NOT_RETAINED' }],
    },
    finalResults: [{ index: 3, status: 'unverified' }],
  })
  const stages = reports[0].stages
  assert.equal(stages.contentScriptReceived.status, 'PASS')
  assert.equal(stages.targetInputFound.status, 'FAIL')
  assert.equal(stages.valueAssignment.status, 'FAIL')
  assert.match(stages.valueAssignment.reason, /did not retain/)
  assert.equal(stages.finalValueVerified.status, 'FAIL')
})

test('diagnose analyzes unapproved and unmapped rows without filling them', () => {
  const scannedPlan = { items: [
    ...plan.items,
    { index: 4, label: 'Mother name', status: 'mapped', canonical: 'motherName', confidence: 'HIGH', kind: 'text' },
    { index: 6, label: 'Father name', status: 'mapped', canonical: 'fatherName', confidence: 'HIGH', kind: 'text' },
    { index: 5, label: 'Unknown field', status: 'unmapped', canonical: null, kind: 'text' },
  ] }
  const reports = Diagnostics.buildPlanReports(scannedPlan, [], {
    profileFound: true,
    values: { fullName: 'synthetic', motherName: 'synthetic' },
  })
  assert.equal(reports.length, 4)
  assert.equal(reports[0].stages.approvalRegistered.code, 'NOT_APPROVED_BY_STUDENT')
  assert.match(reports[0].stages.approvalRegistered.reason, /checkbox was not selected/)
  assert.equal(reports[0].stages.contentScriptReceived.status, 'NOT_RUN')
  assert.equal(reports[1].stages.valueAvailable.status, 'PASS')
  assert.equal(reports[1].stages.approvalRegistered.status, 'FAIL')
  assert.equal(reports[2].stages.valueAvailable.code, 'VALUE_MISSING')
  assert.equal(reports[2].stages.approvalRegistered.code, 'FIELD_NOT_APPROVABLE')
  assert.match(reports[2].stages.approvalRegistered.reason, /no saved value/)
  assert.equal(reports[3].stages.mapping.status, 'FAIL')
  assert.equal(reports[3].stages.valueAvailable.code, 'NO_PROPERTY_MAPPING')
})

test('diagnose is read-only and never enters the approval, fill or credit path', () => {
  const panel = read('extensions', 'formlee-apply-agent', 'sidepanel.js')
  const html = read('extensions', 'formlee-apply-agent', 'sidepanel.html')
  const background = read('extensions', 'formlee-apply-agent', 'background.js')
  const content = read('extensions', 'formlee-apply-agent', 'content', 'agent.js')
  assert.match(html, /id="diagnose-btn"[^>]*>Diagnose Autofill/)
  assert.match(html, /Diagnosis is read-only/)
  assert.match(panel, /els\.diagnoseBtn\.addEventListener\('click', runDiagnostics\)/)
  assert.match(panel, /type: 'DIAGNOSE'/)
  assert.match(background, /case 'DIAGNOSE':/)
  assert.match(background, /diagnoseActiveTab/)
  assert.match(background, /FORMLEE_LOCATE/)
  assert.match(content, /FORMLEE_LOCATE/)
  assert.match(content, /Read-only target lookup/)
  assert.doesNotMatch(panel, /runFill\(true\)/)
  assert.doesNotMatch(panel, /type: 'FILL',[\s\S]*diagnose,/)
  assert.doesNotMatch(background, /diagnostic === true/)
  assert.match(panel, /diagnosticOutput\.textContent/)
  assert.doesNotMatch(panel, /diagnosticOutput\.innerHTML/)
})

test('read-only diagnosis reports target discovery but leaves writes as NOT RUN', () => {
  const reports = Diagnostics.buildPlanReports(plan, [], {
    pairingIdentity: true,
    profileFound: true,
    values: { fullName: 'synthetic' },
    backgroundDelivered: true,
    locateResponse: {
      ok: true,
      contentReceived: true,
      results: [{ index: 3, canonical: 'fullName', targetFound: true, status: 'found' }],
    },
  })
  const stages = reports[0].stages
  assert.equal(stages.pairingIdentity.status, 'PASS')
  assert.equal(stages.valueAvailable.status, 'PASS')
  assert.equal(stages.mapping.status, 'PASS')
  assert.equal(stages.approvalRegistered.status, 'FAIL')
  assert.equal(stages.backgroundMessage.status, 'PASS')
  assert.equal(stages.contentScriptReceived.status, 'PASS')
  assert.equal(stages.targetInputFound.status, 'PASS')
  assert.equal(stages.valueAssignment.status, 'NOT_RUN')
  assert.equal(stages.eventDispatch.status, 'NOT_RUN')
  assert.equal(stages.finalValueVerified.status, 'NOT_RUN')
})

test('profile presence is returned as a boolean without adding profile values to diagnostics', () => {
  const values = read('src', 'lib', 'agent', 'values.ts')
  assert.match(values, /profileFound\?: boolean/)
  assert.match(values, /profileFound: false/)
  assert.match(values, /profileFound: true/)
})
