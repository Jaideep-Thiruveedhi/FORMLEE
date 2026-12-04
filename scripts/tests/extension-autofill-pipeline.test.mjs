import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mapJeeMainField } from '../../src/lib/agent/jee-main.ts'
import { valueFromProfileRow } from '../../src/lib/agent/value-source.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const EXT = path.join(ROOT, 'extensions', 'formlee-apply-agent')
const require = createRequire(import.meta.url)
const Review = require(path.join(EXT, 'shared', 'field-review.js'))
const contentSource = readFileSync(path.join(EXT, 'content', 'agent.js'), 'utf8')
const backgroundSource = readFileSync(path.join(EXT, 'background.js'), 'utf8')
const panelSource = readFileSync(path.join(EXT, 'sidepanel.js'), 'utf8')

const profile = Object.freeze({
  fullName: 'Synthetic Candidate',
  motherName: 'Synthetic Mother',
  fatherName: 'Synthetic Father',
  dateOfBirth: '2007-04-19',
  gender: 'MALE',
})

class SyntheticElement {
  constructor(tagName, attrs = {}) {
    this.tagName = tagName.toUpperCase()
    this.attrs = attrs
    this.id = attrs.id || ''
    this.name = attrs.name || ''
    this.type = attrs.type || ''
    this.label = attrs['aria-label'] || ''
    this.required = false
    this.disabled = false
    this.readOnly = false
    this.isConnected = true
    this.parentElement = null
    this.events = []
    this._value = ''
    this.className = ''
  }
  getAttribute(name) { return this.attrs[name] ?? null }
  closest(selector) { return null }
  getClientRects() { return [{}] }
  dispatchEvent(event) { this.events.push(event.type); return true }
}

class SyntheticInput extends SyntheticElement {
  constructor(attrs = {}) { super('input', attrs) }
}
Object.defineProperty(SyntheticInput.prototype, 'value', {
  get() { return this._value },
  set(value) { this._value = String(value) },
})
Object.defineProperty(SyntheticInput.prototype, 'checked', {
  get() { return this._checked === true },
  set(value) { this._checked = value === true },
})

class SyntheticTextarea extends SyntheticElement {
  constructor(attrs = {}) { super('textarea', attrs) }
}
Object.defineProperty(SyntheticTextarea.prototype, 'value', {
  get() { return this._value },
  set(value) { this._value = String(value) },
})

class SyntheticSelect extends SyntheticElement {
  constructor(attrs = {}, options = []) {
    super('select', attrs)
    this.options = options.map((option, index) => ({ ...option, index }))
    this._selectedIndex = -1
  }
  get selectedIndex() { return this._selectedIndex }
  set selectedIndex(index) { this._selectedIndex = Number(index) }
  get value() { return this.options[this._selectedIndex]?.value || '' }
  set value(value) { this._selectedIndex = this.options.findIndex(option => option.value === String(value)) }
}

function fingerprint(fields) {
  const parts = fields.map(field => [field.kind, field.label.toLowerCase(), field.group.toLowerCase(), (field.inputName || '').toLowerCase(), (field.inputId || '').toLowerCase(), field.required ? '1' : '0', String(field.options.length)].join('~'))
  const input = parts.join('||')
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return ('00000000' + hash.toString(16)).slice(-8)
}

function loadContent(controls) {
  let listener
  const location = { href: 'https://examinationservices.nic.in/JeeMaink2027/root/Home.aspx' }
  const headings = [{ tagName: 'H2', textContent: 'Personal Details', getClientRects: () => [{}] }]
  const document = {
    body: {},
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === 'input, textarea, select') return controls
      if (selector === 'h1, h2, h3, h4, h5, h6, legend') return headings
      return []
    },
  }
  const core = {
    sanitizeUrl(raw) { const url = new URL(raw); return url.origin + url.pathname },
    classifyUrl(raw) { return { adapter: 'jee-main-2027', sanitizedUrl: this.sanitizeUrl(raw), official: true, fixture: false } },
    classifyPageKind() { return 'personal' },
    isFillablePageKind(kind) { return kind === 'personal' || kind === 'qualification' },
    computeFingerprint: fingerprint,
    adapterById() { return { name: 'JEE Main', statusLabel: 'Documentation backed' } },
    pageNotice() { return 'Unsupported page' },
    verifyWrite(_kind, expected, actual) { return expected === actual },
  }
  const window = { getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }), CSS: { escape: value => value } }
  const chrome = { runtime: { onMessage: { addListener(fn) { listener = fn } } } }
  runInNewContext(contentSource, {
    globalThis: { AgentCore: core, FormleeFieldLabels: { resolveLabel: control => control.label } },
    AgentCore: core,
    FormleeFieldLabels: { resolveLabel: control => control.label },
    window,
    document,
    location,
    chrome,
    URL,
    Event: class { constructor(type, init) { this.type = type; this.bubbles = init.bubbles } },
    HTMLElement: SyntheticElement,
    HTMLInputElement: SyntheticInput,
    HTMLTextAreaElement: SyntheticTextarea,
    HTMLSelectElement: SyntheticSelect,
    CSS: window.CSS,
    console,
  })
  assert.equal(typeof listener, 'function', 'content script registers its extension-only message listener')
  return { listener, controls, location }
}

function send(listener, message) {
  let result
  listener(message, {}, value => { result = value })
  return result
}

function controlFor(kind, label) {
  const attrs = { 'aria-label': label, id: label.toLowerCase().replace(/\W+/g, '-'), name: label.toLowerCase().replace(/\W+/g, '_') }
  if (kind === 'select') {
    return new SyntheticSelect(attrs, [
      { text: 'Male', value: 'M' }, { text: 'Female', value: 'F' },
      { text: '19', value: '19' }, { text: 'April', value: 'April' },
      { text: '2007', value: '2007' },
    ])
  }
  return new SyntheticInput({ ...attrs, type: kind === 'date' ? 'date' : 'text' })
}

function mapAndResolve(label, kind, options = []) {
  const mapped = mapJeeMainField({ label, kind, group: '', options, inputName: '', inputId: '' }, 'personal')
  assert.equal(mapped.status, 'mapped', `${label} should map only through an explicit JEE label rule`)
  const value = valueFromProfileRow(profile, mapped.canonical)
  assert.ok(value !== null, `${mapped.canonical} is present in the synthetic Vault profile`)
  return { canonical: mapped.canonical, value }
}

async function fillOne(label, kind, rawValue) {
  const control = controlFor(kind, label)
  const runtime = loadContent([control])
  const scan = send(runtime.listener, { type: 'FORMLEE_SCAN' })
  assert.equal(scan.ok, true)
  const filled = send(runtime.listener, {
    type: 'FORMLEE_FILL',
    fills: [{ index: 0, value: rawValue }],
    expectedFingerprint: scan.page.fingerprint,
  })
  return { control, scan, filled }
}

test('Full Name maps to the saved fullName property and can be explicitly filled', async () => {
  const mapping = mapAndResolve('Full Name', 'text')
  assert.equal(mapping.canonical, 'fullName')
  const { control, filled } = await fillOne('Full Name', 'text', mapping.value)
  assert.equal(control.value, 'Synthetic Candidate')
  assert.deepEqual(control.events, ['input', 'change'])
  assert.equal(filled.results[0].status, 'filled')
  assert.equal(filled.results[0].eventsDispatched, true)
})

test('FORMLEE_LOCATE discovers the target without reading, writing or dispatching events', () => {
  const control = controlFor('text', 'Full Name')
  const runtime = loadContent([control])
  const scan = send(runtime.listener, { type: 'FORMLEE_SCAN' })
  const located = send(runtime.listener, {
    type: 'FORMLEE_LOCATE',
    items: [{ index: 0, canonical: 'fullName' }],
  })
  assert.equal(located.ok, true)
  assert.equal(located.contentReceived, true)
  assert.equal(located.results[0].targetFound, true)
  assert.equal(located.results[0].status, 'found')
  assert.equal(control.value, '')
  assert.deepEqual(control.events, [])
})

test('Mother and father full names map to their distinct saved Vault properties and fill', async () => {
  for (const [label, canonical, value] of [
    ["Mother's Full Name", 'motherName', 'Synthetic Mother'],
    ["Father's Full Name", 'fatherName', 'Synthetic Father'],
  ]) {
    const mapping = mapAndResolve(label, 'text')
    assert.equal(mapping.canonical, canonical)
    assert.equal(mapping.value, value)
    const { control, filled } = await fillOne(label, 'text', mapping.value)
    assert.equal(control.value, value)
    assert.equal(filled.results[0].status, 'filled')
  }
})

test('date of birth and gender use actual saved properties and portal option matching', async () => {
  const dob = mapAndResolve('Date of Birth', 'date')
  assert.equal(dob.canonical, 'dateOfBirth')
  const dateResult = await fillOne('Date of Birth', 'date', dob.value)
  assert.equal(dateResult.control.value, '2007-04-19')
  assert.equal(dateResult.filled.results[0].status, 'filled')

  const gender = mapAndResolve('Gender', 'select', [{ text: 'Male', value: 'M' }, { text: 'Female', value: 'F' }])
  assert.equal(gender.canonical, 'gender')
  const genderResult = await fillOne('Gender', 'select', gender.value)
  assert.equal(genderResult.control.value, 'M')
  assert.equal(genderResult.filled.results[0].status, 'filled')
  assert.deepEqual(genderResult.control.events, ['input', 'change'])
})

test('a bare Day select under a Date of Birth table heading maps from saved DOB', () => {
  const day = new SyntheticSelect({ 'aria-label': 'Day', id: 'birth-day', name: 'birth_day' }, [
    { text: '19', value: '19' }, { text: '20', value: '20' },
  ])
  const headingCell = { tagName: 'TD', colSpan: 1, textContent: 'Date of Birth', querySelector: () => null }
  const valueCell = { tagName: 'TD', colSpan: 1, textContent: '', querySelector: () => null }
  const headingRow = { cells: [headingCell], children: [headingCell] }
  const valueRow = { cells: [valueCell], children: [valueCell] }
  const table = { querySelectorAll: () => [headingRow, valueRow] }
  day.closest = selector => selector === 'table' ? table : selector === 'tr' ? valueRow : null

  const runtime = loadContent([day])
  const scan = send(runtime.listener, { type: 'FORMLEE_SCAN' })
  assert.equal(scan.fields[0].group, 'Date of Birth')
  const mapped = mapJeeMainField({
    label: scan.fields[0].label,
    kind: scan.fields[0].kind,
    group: scan.fields[0].group,
    options: scan.fields[0].options,
  }, 'personal')
  assert.equal(mapped.canonical, 'dateOfBirthDay')
  const savedDay = valueFromProfileRow(profile, mapped.canonical)
  assert.equal(savedDay, '19')
  const response = send(runtime.listener, {
    type: 'FORMLEE_FILL', fills: [{ index: 0, value: savedDay }],
    expectedFingerprint: scan.page.fingerprint,
  })
  assert.equal(response.results[0].status, 'filled')
  assert.equal(day.value, '19')
})

test('missing values and mappings requiring review remain unapprovable with a precise reason', () => {
  const item = { index: 2, status: 'mapped', canonical: 'fatherName', kind: 'text', confidence: 'HIGH', source: 'EXACT_ADAPTER', needsReview: false, reason: 'Explicit father label matched.' }
  assert.equal(Review.isReady(item, {}), false)
  assert.match(Review.readinessReason(item, {}), /fatherName.*No usable saved value/)
  assert.equal(Review.isReady({ ...item, needsReview: true }, profile), false)
  assert.match(Review.readinessReason({ ...item, needsReview: true }, profile), /manual review/)
  assert.match(Review.readinessReason(item, {}, 'offline'), /Vault lookup failed: offline/)
})

test('a page identity change stops filling before any DOM assignment', () => {
  const control = controlFor('text', 'Full Name')
  const runtime = loadContent([control])
  const scan = send(runtime.listener, { type: 'FORMLEE_SCAN' })
  runtime.controls.unshift(controlFor('text', 'New Field'))
  const response = send(runtime.listener, {
    type: 'FORMLEE_FILL', fills: [{ index: 0, value: profile.fullName }],
    expectedFingerprint: scan.page.fingerprint,
  })
  assert.equal(response.ok, false)
  assert.equal(response.code, 'PAGE_CHANGED')
  assert.equal(control.value, '')
})

test('a changed form control id or name invalidates the reviewed field identity', () => {
  const control = controlFor('text', 'Full Name')
  const runtime = loadContent([control])
  const scan = send(runtime.listener, { type: 'FORMLEE_SCAN' })
  control.id = 'replaced-control-id'
  control.name = 'replaced_control_name'
  const response = send(runtime.listener, {
    type: 'FORMLEE_FILL', fills: [{ index: 0, value: profile.fullName }],
    expectedFingerprint: scan.page.fingerprint,
  })
  assert.equal(response.ok, false)
  assert.equal(response.code, 'PAGE_CHANGED')
  assert.equal(control.value, '')
})

test('individual fill failures are returned beside successful DOM writes', () => {
  const ready = controlFor('text', 'Full Name')
  const readOnly = controlFor('text', 'Mother Name')
  readOnly.readOnly = true
  const runtime = loadContent([ready, readOnly])
  const scan = send(runtime.listener, { type: 'FORMLEE_SCAN' })
  const response = send(runtime.listener, {
    type: 'FORMLEE_FILL',
    fills: [{ index: 0, value: profile.fullName }, { index: 1, value: profile.motherName }],
    expectedFingerprint: scan.page.fingerprint,
  })
  assert.deepEqual(Array.from(response.results, item => item.status), ['filled', 'skipped'])
  assert.equal(ready.value, profile.fullName)
  assert.equal(readOnly.value, '')
})

test('password, OTP, CAPTCHA, payment, declaration and submit controls are never filled', () => {
  const controls = [
    controlFor('text', 'One time password'),
    controlFor('text', 'CAPTCHA answer'),
    controlFor('text', 'Payment security code'),
    controlFor('text', 'I agree declaration'),
    new SyntheticInput({ type: 'submit', 'aria-label': 'Submit application' }),
    new SyntheticInput({ type: 'password', 'aria-label': 'Password' }),
  ]
  const runtime = loadContent(controls)
  const scan = send(runtime.listener, { type: 'FORMLEE_SCAN' })
  assert.ok(scan.fields.some(field => /CAPTCHA/.test(field.label)), 'unsafe text input may be detected but must remain refused')
  assert.ok(scan.fields.every(field => !/password|submit/i.test(field.inputType)))
  const response = send(runtime.listener, {
    type: 'FORMLEE_FILL',
    fills: scan.fields.map(field => ({ index: field.index, value: 'synthetic-only' })),
    expectedFingerprint: scan.page.fingerprint,
  })
  assert.equal(response.results.length, 4)
  assert.ok(Array.from(response.results, item => item.status).every(status => status === 'refused'))
  assert.ok(controls.every(control => control.value === ''))
})

test('side-panel and service-worker message shapes connect approval to content fill results', () => {
  assert.match(panelSource, /FieldReview\.approvedItems\(state\.plan, state\.values, selected\)/)
  assert.match(panelSource, /FieldReview\.readinessReason\(item, state\.values, state\.valuesError\)/)
  assert.match(panelSource, /disabled aria-label="' \+ escapeText\(why\)/)
  assert.match(panelSource, /type: 'CREATE_APPROVAL',[\s\S]*approved: approved\.map/)
  assert.match(panelSource, /type: 'FILL',[\s\S]*approved: approved\.map/)
  assert.match(backgroundSource, /type: 'FORMLEE_FILL',[\s\S]*fills,[\s\S]*expectedFingerprint/)
  assert.match(contentSource, /Array\.isArray\(message\.fills\) \? message\.fills : \[\]/)
  assert.match(backgroundSource, /fillByIndex[\s\S]*readbackByIndex[\s\S]*const results = await Promise\.all/)
})
