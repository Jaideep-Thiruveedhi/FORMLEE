import { access } from 'node:fs/promises'
import path from 'node:path'
import { chromium } from 'playwright'

/** Shared Chromium/MV3 extension harness for browser-level tests. */

export async function findChromium() {
  const candidates = [
    process.env.FORMLEE_CHROMIUM_PATH,
    chromium.executablePath(),
    path.join(process.env.LOCALAPPDATA || '', 'ms-playwright', 'chromium-1254', 'chrome-win64', 'chrome.exe'),
    'C:\\Program Files\\Google\\Chrome for Testing\\Application\\chrome.exe',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try { await access(candidate); return candidate } catch {}
  }
  return null
}

export async function launchExtensionContext({ extensionDir, profileDir, chromePath }) {
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    executablePath: chromePath,
    args: [
      '--disable-extensions-except=' + extensionDir,
      '--load-extension=' + extensionDir,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  })
  let worker = context.serviceWorkers()[0]
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 20000 })
  return { context, extensionId: new URL(worker.url()).host }
}

export async function openExtensionPanel(context, extensionId) {
  const panel = await context.newPage()
  await panel.goto('chrome-extension://' + extensionId + '/sidepanel.html')
  await panel.waitForLoadState('domcontentloaded')
  await panel.waitForFunction(() => typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.storage)
  return panel
}

export async function waitForPet(page) {
  await page.waitForSelector('#formlee-pet-host', { state: 'attached', timeout: 15000 })
}

export async function sendFromPanel({ panel, target, message }) {
  await target.bringToFront()
  return panel.evaluate(async payload => {
    try { return await chrome.runtime.sendMessage(payload) }
    catch (error) { return { ok: false, error: error && error.message || String(error), code: 'SEND_FAILED' } }
  }, message)
}

export async function directTabMessage({ panel, target, message }) {
  await target.bringToFront()
  return panel.evaluate(async payload => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (!tab || typeof tab.id !== 'number') return { ok: false, error: 'No active tab for direct content message.' }
      return await new Promise(resolve => {
        chrome.tabs.sendMessage(tab.id, payload, response => {
          const error = chrome.runtime.lastError
          if (error) resolve({ ok: false, error: error.message || String(error) })
          else resolve(response == null ? { ok: false, error: 'Empty direct content response.' } : response)
        })
      })
    } catch (error) {
      return { ok: false, error: error && error.message || String(error) }
    }
  }, message)
}
