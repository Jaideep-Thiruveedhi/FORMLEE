/** Pure approval eligibility and selection rules for the side-panel review. */
;(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  root.FormleeFieldReview = api
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  function hasSavedValue(value) {
    return (typeof value === 'string' && value.trim().length > 0) || value === true
  }

  function isReady(item, values) {
    return !!item && item.status === 'mapped' && typeof item.canonical === 'string' &&
      item.kind !== 'file' && item.needsReview !== true && item.confidence === 'HIGH' &&
      hasSavedValue(values && values[item.canonical])
  }

  function readinessReason(item, values, valuesError) {
    if (!item) return 'Field information is unavailable. Inspect the page again.'
    if (item.status === 'unsafe') return item.reason || 'This field is protected and is never autofilled.'
    if (item.status === 'ambiguous') return item.reason || 'More than one Student Vault property could match. Choose the correct field yourself.'
    if (item.status === 'manual' || item.status === 'unmapped') return item.reason || 'No safe Student Vault mapping is available. Enter this field yourself.'
    if (item.status !== 'mapped' || typeof item.canonical !== 'string') return item.reason || 'This field has no safe Student Vault mapping.'

    const source = item.source ? ` via ${item.source}` : ''
    const confidence = item.confidence ? ` (${item.confidence} confidence)` : ''
    const match = `Matched Student Vault property: ${item.canonical}${source}${confidence}.`
    const explanations = [match]
    const hasValue = hasSavedValue(values && values[item.canonical])
    if (valuesError) explanations.push(`Vault lookup failed: ${valuesError}`)
    else if (!hasValue) explanations.push('No usable saved value was returned for this property in the paired workspace.')
    if (item.kind === 'file') explanations.push('Upload controls are never autofilled.')
    if (item.needsReview === true || item.confidence !== 'HIGH') explanations.push('This mapping needs manual review before it can be approved.')
    if (hasValue && !valuesError && item.kind !== 'file' && item.needsReview !== true && item.confidence === 'HIGH') {
      explanations.push('A saved value is available. Tick the checkbox to explicitly approve filling it.')
    }
    if (item.reason) explanations.push(item.reason)
    return explanations.join(' ')
  }

  function readyIndices(plan, values) {
    return plan && Array.isArray(plan.items)
      ? plan.items.filter(item => isReady(item, values)).map(item => item.index)
      : []
  }

  function selectAllReady(plan, values) {
    return readyIndices(plan, values)
  }

  function clearSelections() {
    return []
  }

  function approvedItems(plan, values, selectedIndices) {
    if (!plan || !Array.isArray(plan.items) || !Array.isArray(selectedIndices)) return []
    const selected = new Set(selectedIndices)
    return plan.items
      .filter(item => selected.has(item.index) && isReady(item, values))
      .map(item => ({ index: item.index, canonical: item.canonical }))
  }

  function previewValue(canonical, value) {
    const text = String(value == null ? '' : value)
    if (canonical === 'email') {
      const at = text.indexOf('@')
      return at > 0 ? text[0] + '•••' + text.slice(at) : '•••'
    }
    if (/mobile|phone|pin/i.test(canonical)) {
      const digits = text.replace(/\D/g, '')
      return digits.length > 4 ? '••••••' + digits.slice(-4) : '•••'
    }
    if (/dateOfBirth/i.test(canonical)) {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
      return match ? '••/••/' + match[1] : '••••••••'
    }
    if (/address/i.test(canonical)) return text ? text.slice(0, Math.min(12, text.length)) + '…' : ''
    return text
  }

  return Object.freeze({ hasSavedValue, isReady, readinessReason, readyIndices, selectAllReady, clearSelections, approvedItems, previewValue })
})
