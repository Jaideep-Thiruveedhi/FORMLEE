/** Label resolution for form controls on classic pages and examination portals. */
;(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  root.FormleeFieldLabels = api
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  function clean(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  }

  function textOf(element) {
    return element ? clean(element.textContent || element.innerText || '') : ''
  }

  function elementTextIsLabel(element, { tableCell = false } = {}) {
    if (!element) return ''
    const tag = String(element.tagName || '').toLowerCase()
    const className = typeof element.className === 'string' ? element.className : ''
    const isLabelLike = tableCell || ['label', 'th', 'legend'].includes(tag) ||
      /(?:^|[\s_-])(?:field|control|form)?[\s_-]*label(?:$|[\s_-])/i.test(className) ||
      element.getAttribute?.('data-field-label') != null
    if (!isLabelLike) return ''
    if (!tableCell && element.querySelector?.('input, textarea, select, button')) return ''
    const text = textOf(element)
    return text.length > 0 && text.length <= 240 ? text : ''
  }

  function explicitLabel(control, documentRef) {
    if (!control.id || !documentRef?.querySelector) return ''
    const escaped = typeof CSS !== 'undefined' && CSS.escape
      ? CSS.escape(control.id)
      : String(control.id).replace(/([\\"'])/g, '\\$1')
    return elementTextIsLabel(documentRef.querySelector('label[for="' + escaped + '"]'))
  }

  function labelledBy(control, documentRef) {
    const ids = clean(control.getAttribute?.('aria-labelledby'))
    if (!ids || !documentRef?.getElementById) return ''
    return ids.split(/\s+/).map(id => textOf(documentRef.getElementById(id))).filter(Boolean).join(' ')
  }

  function tableCellLabel(control) {
    const cell = control.closest?.('td, th')
    const row = cell?.parentElement
    if (!cell || !row) return ''
    const cells = Array.from(row.children || []).filter(child => ['td', 'th'].includes(String(child.tagName || '').toLowerCase()))
    const index = cells.indexOf(cell)
    if (index < 1) return ''
    for (let i = index - 1; i >= 0; i -= 1) {
      const text = elementTextIsLabel(cells[i], { tableCell: true })
      if (text) return text
    }
    return ''
  }

  function neighbourLabel(control) {
    let current = control
    for (let depth = 0; depth < 4 && current?.parentElement; depth += 1) {
      const parent = current.parentElement
      let sibling = current.previousElementSibling
      while (sibling) {
        const text = elementTextIsLabel(sibling)
        if (text) return text
        sibling = sibling.previousElementSibling
      }
      current = parent
    }
    return ''
  }

  function identifierLabel(control) {
    const raw = [control.name, control.id].filter(Boolean).join(' ')
    const compact = raw
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[^a-zA-Z0-9]+/g, ' ')
      .toLowerCase()
    const patterns = [
      [/\b(?:mother|mata|mothers)\b/, /\bname\b/, 'Mother name'],
      [/\b(?:father|pita|fathers)\b/, /\bname\b/, 'Father name'],
      [/\bguardian\b/, /\bname\b/, 'Guardian name'],
      [/\b(?:candidate|applicant|student)\b/, /\bname\b/, 'Candidate name'],
      [/\b(?:date\s+(?:of\s+)?birth|dob|birthdate)\b/, /./, 'Date of birth'],
      [/\b(?:gender|sex|ling)\b/, /./, 'Gender'],
      [/\b(?:email|mail)\b/, /./, 'Email address'],
      [/\b(?:mobile|phone|telephone)\b/, /./, 'Mobile number'],
      [/\bpermanent\b/, /\baddress\b/, 'Permanent address'],
      [/\bpermanent\b/, /\bdistrict\b/, 'Permanent district'],
      [/\bpermanent\b/, /\bstate\b/, 'Permanent state'],
      [/\bpermanent\b/, /\b(?:pin|pincode|postal)\b/, 'Permanent PIN code'],
      [/\b(?:present|current)\b/, /\baddress\b/, 'Present address'],
      [/\b(?:present|current)\b/, /\bdistrict\b/, 'Present district'],
      [/\b(?:present|current)\b/, /\bstate\b/, 'Present state'],
      [/\b(?:present|current)\b/, /\b(?:pin|pincode|postal)\b/, 'Present PIN code'],
    ]
    for (const [first, second, label] of patterns) {
      if (first.test(compact) && second.test(compact)) return label
    }
    return ''
  }

  function cleanPlaceholder(value) {
    return clean(value).replace(/^(?:please\s+)?(?:enter|type|select|choose)\s+(?:your\s+)?/i, '').replace(/[.:]+$/, '')
  }

  function resolveLabel(control, documentRef) {
    const structuralCandidates = [
      explicitLabel(control, documentRef),
      elementTextIsLabel(control.closest?.('label')),
      labelledBy(control, documentRef),
      clean(control.getAttribute?.('aria-label')),
      tableCellLabel(control),
      neighbourLabel(control),
    ]
    const label = structuralCandidates.find(Boolean) || ''
    const idHint = identifierLabel(control)
    const simpleLabel = clean(label).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
    const isGenericLabel = ['name', 'address', 'state', 'district', 'pin', 'pin code', 'date of birth'].includes(simpleLabel)
    if (label && idHint && isGenericLabel && !simpleLabel.includes(idHint.toLowerCase())) {
      return label + ' (' + idHint + ')'
    }
    if (label) return label
    return idHint || cleanPlaceholder(control.getAttribute?.('placeholder')) || ''
  }

  return Object.freeze({ resolveLabel, identifierLabel })
})
