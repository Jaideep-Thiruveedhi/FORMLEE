import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const EXT = path.join(ROOT, 'extensions', 'formlee-apply-agent')
const require = createRequire(import.meta.url)
const Labels = require(path.join(EXT, 'shared', 'field-labels.js'))
const Review = require(path.join(EXT, 'shared', 'field-review.js'))
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8')

function element(tagName, textContent = '', attrs = {}) {
  return {
    tagName: tagName.toUpperCase(),
    textContent,
    className: attrs.class || '',
    id: attrs.id || '',
    name: attrs.name || '',
    parentElement: null,
    previousElementSibling: null,
    children: [],
    getAttribute(name) { return attrs[name] ?? null },
    querySelector() { return null },
    closest(selector) {
      if (selector === 'td, th') return this.cell || null
      if (selector === 'label') return this.nestedLabel || null
      return null
    },
  }
}

const emptyDocument = { querySelector: () => null, getElementById: () => null }

test('table-cell bilingual labels are extracted from the same row relation', () => {
  const labelCell = element('td', 'माता / अभिभावक का नाम (Mother / Guardian Name)')
  const inputCell = element('td')
  const row = { children: [labelCell, inputCell] }
  labelCell.parentElement = row
  inputCell.parentElement = row
  const control = element('input', '', { id: 'ctl00_Main_txtMotherName' })
  control.cell = inputCell
  assert.equal(Labels.resolveLabel(control, emptyDocument), 'माता / अभिभावक का नाम (Mother / Guardian Name)')
})

test('neighbouring container text is accepted only from a label-like element', () => {
  const fieldLabel = element('span', 'Permanent address', { class: 'field-label' })
  const wrapper = element('div')
  const control = element('input')
  fieldLabel.parentElement = wrapper
  control.parentElement = wrapper
  control.previousElementSibling = fieldLabel
  assert.equal(Labels.resolveLabel(control, emptyDocument), 'Permanent address')

  const arbitraryText = element('div', 'Instructions: complete all required fields')
  const unrelatedControl = element('input')
  arbitraryText.parentElement = wrapper
  unrelatedControl.parentElement = wrapper
  unrelatedControl.previousElementSibling = arbitraryText
  assert.equal(Labels.resolveLabel(unrelatedControl, emptyDocument), '', 'unrelated nearby text is not treated as a label')
})

test('associated label, aria-labelledby, aria-label, placeholder and ASP.NET IDs are supported', () => {
  const label = element('label', 'Date of birth')
  const explicitControl = element('input', '', { id: 'dob' })
  assert.equal(Labels.resolveLabel(explicitControl, { querySelector: () => label, getElementById: () => null }), 'Date of birth')

  const labelledControl = element('input', '', { 'aria-labelledby': 'field-label' })
  assert.equal(Labels.resolveLabel(labelledControl, { querySelector: () => null, getElementById: id => id === 'field-label' ? element('span', 'लिंग (Gender)') : null }), 'लिंग (Gender)')
  const ariaControl = element('input', '', { 'aria-label': 'Email address' })
  assert.equal(Labels.resolveLabel(ariaControl, emptyDocument), 'Email address')
  const placeholderControl = element('input', '', { placeholder: 'Enter your mobile number' })
  assert.equal(Labels.resolveLabel(placeholderControl, emptyDocument), 'mobile number')
  const aspControl = element('input', '', { id: 'ctl00_ContentPlaceHolder1_txtMotherName' })
  assert.equal(Labels.resolveLabel(aspControl, emptyDocument), 'Mother name')
  const stateCell = element('td', 'State')
  const stateInputCell = element('td')
  const stateRow = { children: [stateCell, stateInputCell] }
  stateCell.parentElement = stateRow
  stateInputCell.parentElement = stateRow
  const stateControl = element('input', '', { id: 'ctl00_ContentPlaceHolder1_txtPermanentState' })
  stateControl.cell = stateInputCell
  assert.equal(Labels.resolveLabel(stateControl, emptyDocument), 'State (Permanent state)')
})

test('only saved HIGH-confidence mappings are READY and selections are explicit', () => {
  const plan = { items: [
    { index: 1, status: 'mapped', canonical: 'motherName', kind: 'text', confidence: 'HIGH', needsReview: false },
    { index: 2, status: 'mapped', canonical: 'fatherName', kind: 'text', confidence: 'HIGH', needsReview: false },
    { index: 3, status: 'mapped', canonical: 'email', kind: 'email', confidence: 'MEDIUM', needsReview: false },
    { index: 4, status: 'mapped', canonical: 'mobileNumber', kind: 'tel', confidence: 'HIGH', needsReview: true },
    { index: 5, status: 'unsafe', canonical: null, kind: 'file', confidence: 'LOW', needsReview: false },
    { index: 6, status: 'mapped', canonical: 'dateOfBirth', kind: 'file', confidence: 'HIGH', needsReview: false },
  ] }
  const values = { motherName: 'SREE Lakshmi', email: 'student@example.com', mobileNumber: '9876543210' }
  assert.equal(Review.isReady(plan.items[0], values), true)
  assert.equal(Review.isReady(plan.items[1], values), false, 'missing father name must not be fabricated')
  assert.equal(Review.isReady(plan.items[2], values), false, 'medium confidence is not READY')
  assert.equal(Review.isReady(plan.items[3], values), false, 'review mappings are not READY')
  assert.equal(Review.isReady(plan.items[4], values), false, 'unsafe fields are excluded')
  assert.equal(Review.isReady(plan.items[5], values), false, 'file fields are excluded')

  assert.deepEqual(Review.selectAllReady(plan, values), [1])
  assert.deepEqual(Review.clearSelections(), [])
  assert.deepEqual(Review.approvedItems(plan, values, []), [], 'no checkbox selection means no approved fields')
  assert.deepEqual(Review.approvedItems(plan, values, [1, 2, 3, 4, 5]), [{ index: 1, canonical: 'motherName' }])
})

test('personal previews expose parent names while masking contact, birth-date and address values', () => {
  assert.equal(Review.previewValue('motherName', 'SREE Lakshmi'), 'SREE Lakshmi')
  assert.equal(Review.previewValue('email', 'student@example.com'), 's•••@example.com')
  assert.equal(Review.previewValue('mobileNumber', '+91 9876543210'), '••••••3210')
  assert.equal(Review.previewValue('dateOfBirth', '2007-04-19'), '••/••/2007')
  assert.match(Review.previewValue('permanentAddressLine', 'Long address with multiple parts and locality'), /…$/)
})

test('side panel contains one explicit-fill button and selection controls without a duplicate fill action', () => {
  const html = read('extensions', 'formlee-apply-agent', 'sidepanel.html')
  const js = read('extensions', 'formlee-apply-agent', 'sidepanel.js')
  assert.equal((html.match(/id="fill-btn"/g) || []).length, 1)
  assert.match(html, /Fill Selected Fields/)
  assert.match(html, /id="select-all-ready-btn"/)
  assert.match(html, /id="clear-selections-btn"/)
  assert.match(html, /id="selection-status"/)
  assert.match(html, /Review detected fields/)
  assert.match(js, /FieldReview\.approvedItems\(state\.plan, state\.values, selected\)/)
  const checkboxRender = js.slice(js.indexOf('const checkbox = ready'), js.indexOf('const value = item.status', js.indexOf('const checkbox = ready')))
  assert.ok(checkboxRender.includes('type="checkbox" class="sp-approve-check" data-index='))
  assert.doesNotMatch(checkboxRender, /checked/, 'fields must never be pre-approved')
  assert.match(js, /els\.fillBtn\.disabled = !state\.plan \|\| approvedCount === 0/)
  assert.match(js, /type: 'FILL',[\s\S]*approved: approved\.map/)
})
