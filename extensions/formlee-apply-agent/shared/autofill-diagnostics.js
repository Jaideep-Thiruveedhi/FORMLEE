/** Safe stage reporting for the explicit Formlee autofill workflow. */
;(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  root.FormleeAutofillDiagnostics = api
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  const STAGE_ORDER = Object.freeze([
    ['pairingIdentity', 'Pairing identity'],
    ['profileConnected', 'Student profile connected'],
    ['valueAvailable', 'Student value available'],
    ['labelDetected', 'Field label detected'],
    ['mapping', 'Field mapped'],
    ['approvalRegistered', 'Approval registered'],
    ['backgroundMessage', 'Background message delivered'],
    ['contentScriptReceived', 'Content script received request'],
    ['targetInputFound', 'Target input found'],
    ['valueAssignment', 'Value assignment successful'],
    ['eventDispatch', 'Input and change events dispatched'],
    ['finalValueVerified', 'Final value verified'],
  ])

  function stage(status, reason, code) {
    return { status, reason, ...(code ? { code } : {}) }
  }

  function fillFailureReason(status) {
    switch (status) {
      case 'unverified': return 'The page did not retain the assigned value after input and change events.'
      case 'no-option': return 'The saved choice does not match any available option on this page.'
      case 'skipped': return 'The target control is read-only or could not be changed safely.'
      case 'stale': return 'The page or target control changed after it was scanned.'
      case 'refused': return 'The target was refused by Formlee safety rules.'
      case 'unsupported': return 'This control type is not supported for autofill.'
      case 'no-saved-value': return 'No saved value was available at fill time.'
      default: return 'The page did not confirm a successful assignment.'
    }
  }

  function buildReports(approved, plan, state = {}) {
    const items = plan && Array.isArray(plan.items) ? plan.items : []
    const fills = state.fillResponse && Array.isArray(state.fillResponse.results) ? state.fillResponse.results : []
    const finals = Array.isArray(state.finalResults) ? state.finalResults : []
    return (Array.isArray(approved) ? approved : []).map(selection => {
      const item = items.find(candidate => candidate && candidate.index === selection.index)
      const fill = fills.find(result => result && result.index === selection.index)
      const final = finals.find(result => result && result.index === selection.index)
      const rawValue = state.values && state.values[selection.canonical]
      const valueAvailable = (typeof rawValue === 'string' && rawValue.trim().length > 0) || rawValue === true
      const mappingOk = !!item && item.status === 'mapped' && item.canonical === selection.canonical &&
        item.confidence === 'HIGH' && item.needsReview !== true && item.kind !== 'file'
      const hasLabel = !!item && typeof item.label === 'string' && item.label.trim().length > 0 && item.label !== '(no label detected)'

      const pairing = typeof state.pairingIdentity === 'boolean'
        ? stage(state.pairingIdentity ? 'PASS' : 'FAIL', state.pairingIdentity ? 'The paired AgentSession authenticated this workspace-scoped server request.' : 'The paired AgentSession did not authenticate this request.', state.pairingIdentity ? undefined : (state.pairingCode || 'AGENT_SESSION_INVALID'))
        : stage('NOT_RUN', 'Pairing identity has not been checked.')
      const profile = typeof state.profileFound === 'boolean'
        ? stage(state.profileFound ? 'PASS' : 'FAIL', state.profileFound ? 'A Student Vault profile exists in the paired workspace.' : 'No Student Vault profile exists in the paired workspace.', state.profileFound ? undefined : 'PROFILE_NOT_FOUND')
        : state.profileLookupError
          ? stage('FAIL', 'The Student Vault profile could not be read from the paired workspace.', state.profileLookupCode || 'PROFILE_LOOKUP_FAILED')
          : stage('NOT_RUN', 'Profile lookup has not completed.')
      const value = !item || !item.canonical || item.status !== 'mapped'
        ? stage('FAIL', 'The field has no approved Student Vault property mapping, so a saved value cannot be checked.', 'NO_PROPERTY_MAPPING')
        : state.profileLookupError
        ? stage('FAIL', 'The Vault value request failed before a saved value could be checked.', state.profileLookupCode || 'VALUES_UNAVAILABLE')
        : typeof state.profileFound === 'boolean'
          ? stage(valueAvailable ? 'PASS' : 'FAIL', valueAvailable ? 'A saved value is available for this Student Vault property.' : 'No usable saved value was returned for this Student Vault property.', valueAvailable ? undefined : 'VALUE_MISSING')
          : stage('NOT_RUN', 'Saved-value lookup has not completed.')
      const approval = typeof state.approvalAccepted === 'boolean'
        ? stage(state.approvalAccepted ? 'PASS' : 'FAIL', state.approvalAccepted ? 'The server accepted the student approval.' : (state.approvalReason || 'The server did not accept the student approval.'), state.approvalAccepted ? undefined : (state.approvalCode || 'APPROVAL_REJECTED'))
        : stage('NOT_RUN', 'Server approval has not been checked.')
      const background = typeof state.backgroundDelivered === 'boolean'
        ? stage(state.backgroundDelivered ? 'PASS' : 'FAIL', state.backgroundDelivered ? 'The extension background service worker handled the request.' : 'Chrome did not deliver the request to the extension background service worker.', state.backgroundDelivered ? undefined : (state.backgroundCode || 'BACKGROUND_MESSAGE_FAILED'))
        : stage('NOT_RUN', 'The request has not been sent to the background service worker.')
      const content = state.fillResponse
        ? stage(state.fillResponse.contentReceived === true ? 'PASS' : 'FAIL', state.fillResponse.contentReceived === true ? 'The page content script received the fill request.' : 'The page content script did not confirm receiving the fill request.', state.fillResponse.contentReceived === true ? undefined : 'CONTENT_SCRIPT_NO_ACK')
        : state.locateResponse
        ? stage(state.locateResponse.contentReceived === true ? 'PASS' : 'FAIL', state.locateResponse.contentReceived === true ? 'The page content script answered the read-only target lookup.' : 'The page content script did not answer the read-only target lookup.', state.locateResponse.contentReceived === true ? undefined : 'CONTENT_SCRIPT_NO_ACK')
        : typeof state.contentError === 'string'
          ? stage('FAIL', 'Chrome could not reach the page content script.', state.contentCode || 'CONTENT_SCRIPT_UNAVAILABLE')
          : stage('NOT_RUN', 'The page content script has not been checked.')
      const locate = state.locateResponse && Array.isArray(state.locateResponse.results)
        ? state.locateResponse.results.find(result => result && result.index === selection.index)
        : null
      const immediateOk = !!fill && fill.status === 'filled'
      const finalOk = !!final && final.status === 'filled'

      return {
        index: selection.index,
        canonical: selection.canonical,
        stages: {
          pairingIdentity: pairing,
          profileConnected: profile,
          valueAvailable: value,
          labelDetected: stage(hasLabel ? 'PASS' : 'FAIL', hasLabel ? 'The page supplied a readable label for this field.' : 'The page did not supply a readable label for this field.', hasLabel ? undefined : 'LABEL_NOT_DETECTED'),
          mapping: stage(mappingOk ? 'PASS' : 'FAIL', mappingOk ? 'The reviewed mapping points to ' + selection.canonical + ' at HIGH confidence.' : 'The field is not mapped to this Student Vault property at safe, reviewable confidence.', mappingOk ? undefined : 'MAPPING_NOT_APPROVED'),
          approvalRegistered: approval,
          backgroundMessage: background,
          contentScriptReceived: !state.fillResponse && ['NO_CONTENT_SCRIPT', 'CONTENT_SCRIPT_NO_ACK'].includes(state.runCode)
            ? stage('FAIL', 'The extension could not get a response from the page script.', state.runCode)
            : content,
          targetInputFound: state.fillResponse && state.fillResponse.ok === false
            ? stage('FAIL', 'The page script rejected the fill before it could confirm the target control.', state.fillResponse.code || 'PAGE_FILL_REJECTED')
            : !state.fillResponse && ['PAGE_CHANGED', 'STALE_PLAN', 'TAB_MISMATCH', 'PAGE_CHECK_FAILED'].includes(state.runCode)
            ? stage('FAIL', 'The page no longer matches the inspected form, so the target was not changed.', state.runCode)
            : fill && typeof fill.targetFound === 'boolean'
            ? stage(fill.targetFound ? 'PASS' : 'FAIL', fill.targetFound ? 'The approved page control was found.' : 'The approved page control could not be found in the current scan.', fill.targetFound ? undefined : 'TARGET_NOT_FOUND')
            : locate && typeof locate.targetFound === 'boolean'
            ? stage(locate.targetFound ? 'PASS' : 'FAIL', locate.targetFound ? 'The reviewed page control was found without reading or writing its value.' : 'The reviewed page control could not be found in the current scan.', locate.targetFound ? undefined : 'TARGET_NOT_FOUND')
            : stage('NOT_RUN', 'The content script did not return a per-field target result.'),
          valueAssignment: fill
            ? stage(immediateOk ? 'PASS' : 'FAIL', immediateOk ? 'The control accepted the value and immediate readback matched.' : fillFailureReason(fill.status), immediateOk ? undefined : (fill.code || fill.status || 'VALUE_ASSIGNMENT_FAILED'))
            : stage('NOT_RUN', 'Read-only diagnosis did not assign a value.'),
          eventDispatch: fill && typeof fill.eventsDispatched === 'boolean'
            ? stage(fill.eventsDispatched ? 'PASS' : 'FAIL', fill.eventsDispatched ? 'The control received the dispatched input and change events.' : 'The control write did not dispatch both input and change events.', fill.eventsDispatched ? undefined : 'EVENT_DISPATCH_FAILED')
            : stage('NOT_RUN', 'Read-only diagnosis did not dispatch events.'),
          finalValueVerified: final
            ? stage(finalOk ? 'PASS' : 'FAIL', finalOk ? 'A local readback matched the expected saved value.' : 'The final local readback did not match the expected saved value.', finalOk ? undefined : (final.status || 'FINAL_VALUE_MISMATCH'))
            : stage('NOT_RUN', 'Final local value verification did not run.'),
        },
      }
    })
  }

  // Explain every scanned row locally. Only entries in `approved` may proceed
  // to the real background/content fill path; all others stop at approval.
  function buildPlanReports(plan, approved, state = {}) {
    const items = plan && Array.isArray(plan.items) ? plan.items : []
    const approvedIndices = new Set((Array.isArray(approved) ? approved : []).map(item => item.index))
    return items.flatMap(item => {
      const selection = { index: item.index, canonical: item.canonical || (item.label ? 'Unmapped field: ' + item.label : 'Field ' + item.index) }
      const isApproved = approvedIndices.has(item.index)
      const savedValue = item.canonical && state.values && state.values[item.canonical]
      const hasValue = (typeof savedValue === 'string' && savedValue.trim().length > 0) || savedValue === true
      const readyToApprove = item.status === 'mapped' && item.confidence === 'HIGH' && item.needsReview !== true && item.kind !== 'file' && hasValue
      const approvalReason = item.status !== 'mapped' || !item.canonical
        ? 'Approval is disabled because this page field has no safe Student Vault mapping.'
        : item.confidence !== 'HIGH' || item.needsReview === true || item.kind === 'file'
          ? 'Approval is disabled because this mapping or control needs review before it can be filled.'
          : !hasValue
            ? 'Approval is disabled because no saved value is available for this Student Vault property.'
            : 'This field was eligible, but its approval checkbox was not selected.'
      const reportState = isApproved
        ? state
        : {
            ...state,
            approvalAccepted: false,
            approvalCode: readyToApprove ? 'NOT_APPROVED_BY_STUDENT' : 'FIELD_NOT_APPROVABLE',
            approvalReason,
            fillResponse: undefined,
            finalResults: undefined,
          }
      return buildReports([selection], plan, reportState)
    })
  }

  function formatReports(reports, fieldName) {
    return (Array.isArray(reports) ? reports : []).map(report => {
      const title = typeof fieldName === 'function' ? fieldName(report.canonical) : report.canonical
      const lines = [String(title || 'Selected field')]
      for (const [key, label] of STAGE_ORDER) {
        const result = report.stages && report.stages[key]
        if (!result) continue
        lines.push(`${result.status} — ${label}: ${result.reason}${result.code ? ` [${result.code}]` : ''}`)
      }
      return lines.join('\n')
    }).join('\n\n')
  }

  return Object.freeze({ STAGE_ORDER, buildReports, buildPlanReports, formatReports })
})
