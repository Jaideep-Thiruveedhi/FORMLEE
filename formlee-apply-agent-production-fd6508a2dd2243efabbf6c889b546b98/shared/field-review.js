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

  return Object.freeze({ hasSavedValue, isReady, readyIndices, selectAllReady, clearSelections, approvedItems, previewValue })
})
