const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { once } = require('node:events')
const { stripVTControlCharacters } = require('node:util')
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const Database = require('better-sqlite3')
const { syncStore } = require('../server/sync-store.cjs')
const targetHistory = require('./fixtures/historical-targets.cjs')
const { describeBrowserOutput, describeCommand, linuxEdgeSnapshot } = require('./fixtures/edge-startup-diagnostics.cjs')
const { EdgeStartupTimeout, waitForEdgePage } = require('./fixtures/edge-readiness.cjs')

const work = mkdtempSync(join(tmpdir(), 'habitline-browser-'))
const children = []
const errors = []
const start = (exe, args, options = {}) => {
  const child = spawn(exe, args, { ...options, windowsHide: true })
  children.push({ child, processGroup: options.detached })
  child.on('error', (error) => errors.push(error.message))
  child.stderr.on('data', (chunk) => {
    errors.push(chunk.toString())
    if (errors.length > 4) errors.shift()
  })
  return child
}

async function waitFor(check, label) {
  const deadline = Date.now() + 20000
  do {
    try {
      const result = await check()
      if (result) return result
    } catch {}
    await delay(150)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

async function startEdge() {
  const attempts = process.platform === 'linux' ? 2 : 1
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await startEdgeAttempt(attempt)
    } catch (error) {
      if (!(error instanceof EdgeStartupTimeout) || attempt === attempts) throw error
      console.warn(error.message)
      console.warn('Retrying Edge startup once with a fresh browser profile.')
    }
  }
}

async function startEdgeAttempt(attempt) {
  const linux = process.platform === 'linux'
  const exe = process.env.EDGE_EXE || (linux ? 'microsoft-edge' : 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
  const profile = join(work, `edge-profile-${attempt}`)
  const args = ['--headless=new', '--ignore-certificate-errors', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', '--user-data-dir=' + profile]
  const env = { ...process.env }
  if (linux) {
    args.push('--ozone-platform=headless', '--disable-dev-shm-usage')
    // Let Chromium disable D-Bus session autolaunch instead of inheriting a desktop session address.
    delete env.DBUS_SESSION_BUS_ADDRESS
  }
  args.push('about:blank')
  const edge = start(exe, args, { env, detached: linux, stdio: ['ignore', 'pipe', 'pipe'] })
  const entry = children.at(-1)
  let stdout = ''
  let stderr = ''
  let spawnError
  edge.on('error', (error) => { spawnError = error })
  edge.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-16384) })
  edge.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-16384) })
  const fail = (reason, ErrorType = Error) => {
    let status = 'still running'
    if (spawnError) status = 'spawn failed'
    else if (edge.exitCode !== null || edge.signalCode !== null) status = `exit code ${edge.exitCode}, signal ${edge.signalCode}`
    const details = [
      `Edge startup attempt ${attempt} failed: ${reason} (PID ${edge.pid ?? 'unassigned'}, ${status})`,
      `Command: ${linux ? describeCommand([exe, ...args], args, profile) : exe + ' ' + args.join(' ')}`,
      `Edge stdout:\n${linux ? describeBrowserOutput(stdout) : stdout.trim() || '(empty)'}`,
      `Edge stderr:\n${linux ? describeBrowserOutput(stderr) : stderr.trim() || '(empty)'}`,
    ]
    if (linux) {
      try {
        details.push(linuxEdgeSnapshot(edge, profile, args, env, process.env))
      } catch {
        details.push('Linux Edge startup snapshot unavailable')
      }
    }
    const error = new ErrorType(details.join('\n'))
    error.linuxEdgeStartup = linux
    return error
  }

  try {
    return await waitForEdgePage({
      checkProcess() {
        if (spawnError) throw fail(linux ? `could not spawn Edge (${spawnError.code || spawnError.name})` : spawnError.message)
        if (edge.exitCode !== null || edge.signalCode !== null) throw fail('process exited before DevTools became ready')
      },
      readPort() {
        try {
          const port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim()
          if (port) return port
        } catch (error) {
          if (error.code !== 'ENOENT') throw fail(`could not read DevToolsActivePort: ${linux ? error.code || error.name : error.message}`)
        }
        return `${stderr}\n${stdout}`.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\//)?.[1]
      },
      onPort(port, elapsed) {
        console.log(`Edge startup attempt ${attempt} published DevTools port ${port} in ${elapsed} ms.`)
      },
    })
  } catch (error) {
    if (!(error instanceof EdgeStartupTimeout)) throw error
    const diagnostic = fail(error.message, EdgeStartupTimeout)
    try {
      await stopChild(entry)
    } catch (cleanupError) {
      console.warn(diagnostic.message)
      throw new Error('Edge startup cleanup failed', { cause: cleanupError })
    }
    edge.stdout.destroy()
    edge.stderr.destroy()
    children.splice(children.indexOf(entry), 1)
    throw diagnostic
  }
}

async function main() {
  const adapterArgs = process.env.HABITLINE_TEST_WIFI_IP ? [] : ['--require', './tests/fixtures/browser-pairing-network.cjs']
  const server = start(process.execPath, [...adapterArgs, 'server/index.cjs'], {
    env: { ...process.env, PORT: '0', DATA_DIR: work, DATABASE_PATH: join(work, 'browser.db'), NODE_ENV: 'test' },
  })
  const [stdout] = await once(server.stdout, 'data')
  const backend = stdout.toString().match(/http:\/\/localhost:\d+/)[0].replace('localhost', '127.0.0.1')
  const mode = process.argv.includes('--preview') ? ['preview'] : []
  const web = start(process.execPath, ['node_modules/vite/bin/vite.js', ...mode, '--host', '127.0.0.1', '--port', '0'], {
    cwd: 'web', env: { ...process.env, HABITLINE_API_TARGET: backend },
  })
  let output = ''
  web.stdout.on('data', (chunk) => { output += chunk })
  const loopbackSite = await waitFor(() => stripVTControlCharacters(output).match(/https:\/\/127\.0\.0\.1:\d+/)?.[0], 'Vite startup')
  const site = loopbackSite.replace('127.0.0.1', 'localhost')
  const socket = new WebSocket(await startEdge())
  let sequence = 0
  const pending = new Map()
  const exceptions = []
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.exception?.description)
    if (!pending.has(message.id)) return
    const { resolve, reject } = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) reject(message.error)
    else resolve(message.result)
  })
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
  async function screenshot(name) {
    const folder = process.env.HABITLINE_SCREENSHOT_DIR
    if (!folder) return
    const { data } = await call('Page.captureScreenshot', { format: 'png' })
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, name + '.png'), Buffer.from(data, 'base64'))
  }
  const evaluate = async (expression) => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description)
    return result.result.value
  }
  const evaluateFn = (fn, ...args) => evaluate('(' + fn + ')(' + args.map((arg) => JSON.stringify(arg)).join(',') + ')')
  const appear = (text) => waitFor(() => evaluateFn((text) => document.body?.innerText.toLowerCase().includes(text.toLowerCase()), text), text)
  const click = (text, selector = 'button, a') => waitFor(() => evaluateFn((text, selector) => {
    const node = [...document.querySelectorAll(selector)].find((item) =>
      (item.getAttribute('aria-label') === text || item.innerText.trim() === text) && item.getClientRects().length && !item.disabled)
    if (!node) return false
    node.click()
    return true
  }, text, selector), 'click ' + text)
  const fill = (selector, value) => waitFor(() => evaluateFn((selector, value) => {
    const node = document.querySelector(selector)
    if (!node) return false
    Object.getOwnPropertyDescriptor(node.constructor.prototype, 'value').set.call(node, value)
    node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
    return true
  }, selector, value), 'fill ' + selector)
  try {
    await call('Runtime.enable')
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await call('Page.navigate', { url: site })
    await appear('Welcome back')
    assert.equal(await evaluate("(async () => (await fetch('/api/pairing/interface', { method: 'POST', headers: { 'X-Habitline-Request': '1' } })).status)()"), 401)
    assert.deepEqual(await evaluate(`(async () => {
      const response = await fetch('/api/pairing', { headers: { 'X-Forwarded-Host': location.host } })
      return [response.status, (await response.json()).reason]
    })()`), [403, 'forwarded_header'])
    assert.deepEqual(await evaluate("(async () => { const r = await fetch('/api/goals'); return [r.status, r.headers.get('content-type').includes('application/json')] })()"), [401, true])
    await click('Create an account')
    await fill('input[autocomplete=name]', 'Browser Tester')
    await fill('input[type=email]', 'browser@example.invalid')
    await fill('input[type=password]', 'bad')
    await fill('label:nth-of-type(4) input', 'bad')
    await click('Continue to Setup')
    await appear('Enter a password of at least 6 characters')
    await fill('input[type=password]', 'browser password')
    await fill('label:nth-of-type(4) input', 'browser password')
    await click('Continue to Setup')
    await appear('Personalize your dashboard')
    await fill('input[type=text]', 'Computer Engineering Student')
    await click('Finish Setup')
    await appear("Nothing scheduled today")
    const create = async (name, category) => {
      await click('New habit')
      await fill('input[placeholder*="Meditation"]', name)
      await fill('input[list]', category)
      await fill('input[type=number]', '12')
      if (name === 'Make a Prototype') await fill('input[max="100"]', '100')
      await click('Create habit')
      await appear(name)
    }
    await create('Practice Algorithms', 'DSA')
    await appear('DSA Practice')
    await create('Make a Prototype', 'Studio Work')
    await appear('Studio Work')
    await evaluate(`(() => {
      const original = window.fetch
      window.completionWrites = 0
      window.fetch = (url, options) => {
        if (url === '/api/completions' && options?.method === 'PUT') window.completionWrites++
        return original(url, options)
      }
    })()`)
    await waitFor(() => evaluate(`(() => {
      const button = document.querySelector('[aria-label="Mark Practice Algorithms as done"]')
      if (!button || button.disabled) return false
      button.click()
      button.click()
      return true
    })()`), 'click completion twice')
    await appear('1/2')
    assert.equal(await evaluate('window.completionWrites'), 1)
    const completed = await evaluate(`(async () => {
      const { habits } = await (await fetch('/api/habits')).json()
      const { completions } = await (await fetch('/api/completions')).json()
      const habit = habits.find(({ name }) => name === 'Practice Algorithms')
      const date = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
      return { valid: completions.length === 1 && completions[0].habitId === habit.id && completions[0].date === date, points: completions[0]?.pointsEarned }
    })()`)
    assert.deepEqual(completed, { valid: true, points: 12 })
    await click('Manage relationships for Practice Algorithms')
    await appear('Connect to')
    const target = await evaluate("document.querySelector('select option:nth-child(2)').value")
    await fill('select', target)
    await click('Add relationship')

    await click('Remove relationship with Make a Prototype')
    await click('Close', 'button')
    await click('Edit Practice Algorithms')
    await fill('input[placeholder*="Meditation"]', 'Review Algorithms')
    await click('Save changes')
    await appear('Review Algorithms')
    await call('Page.reload')
    await appear('1/2')
    await click('Calendar', 'a')
    await appear('1 of 2 done')
    await click('Previous month')
    await click('Next month')
    await click('Analytics', 'a')
    await appear('Daily Completion & Focus')
    await appear('Monthly rate')
    await click('Previous week')
    await click('Next week')
    await fill('select', await evaluate("document.querySelector('select option:nth-child(2)').value"))
    await appear('Habit consistency')
    await fill('label:nth-of-type(2) select', 'month')
    await click('Previous month')
    await click('Next month')
    await click('Goals', 'a')
    await click('New goal')
    await fill('input[maxlength="120"]', 'Reach one practice')
    await fill('input[type=number]', '1')
    await waitFor(() => evaluate("document.querySelector('input[type=checkbox]')?.click(); !!document.querySelector('input[type=checkbox]')"), 'select linked habit')
    await click('Save goal')
    await appear('1 / 1 completions')
    await call('Page.reload')
    await appear('1 / 1 completions')
    await click('Edit goal')
    await fill('input[maxlength="120"]', 'Practice milestone')
    await click('Save goal')
    await appear('Practice milestone')
    await click('Archive goal')
    await appear('Archived')
    await click('Restore goal')
    await call('Page.enable')
    socket.addEventListener('message', (event) => {
      if (JSON.parse(event.data).method === 'Page.javascriptDialogOpening') call('Page.handleJavaScriptDialog', { accept: true })
    })
    await click('Delete goal')
    await appear('Create a goal to track')
    await click('Profile', 'a')
    await appear('Milestone history')
    await appear('Reached the goal target of 1 habit completion.')
    await fill('#custom-focus', 'Studio Work')
    await click('Add focus')
    await fill('#profile-name', 'Renamed Tester')
    await click('Save name')
    await appear('Profile saved.')
    await fill('input[placeholder*="Engineering"]', 'Medical Student')
    await click('Save personalization')
    await appear('Saved')
    await click('Settings', 'a')
    await click('Light')
    await click('Teal')
    await waitFor(() => evaluate("localStorage.getItem('habitline:theme') === 'light' && localStorage.getItem('habitline:accent') === 'teal'"), 'theme settings saved')
    await call('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 1, mobile: true })
    await call('Page.reload')
    await appear('Appearance & Theme')
    await waitFor(() => evaluate("document.documentElement.classList.contains('light')"), 'restored light theme')
    assert.equal(await evaluate("localStorage.getItem('habitline:accent')"), 'teal')
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'))
    await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
    await click('Dashboard', 'a')
    const sectionOrder = await waitFor(async () => {
      const headings = await evaluate("[...document.querySelectorAll('section > div > h3')].map((node) => node.textContent.trim())")
      return headings.length >= 2 ? headings : null
    }, 'dashboard section headings')
    assert.deepEqual(sectionOrder.slice(0, 2), ['Studio Work', 'DSA Practice'])
    await click('Mark Review Algorithms as not done')
    await appear('0/2')
    await call('Page.reload')
    await appear('0/2')
    assert.deepEqual(await evaluate("fetch('/api/completions').then((r) => r.json()).then(({ completions }) => completions)"), [])
    await click('Edit Review Algorithms')
    await click('Archive this habit')
    await appear('Archived')
    await click('Settings', 'a')
    await click('Delete')
    await appear('No archived habits.')
    await click('Log Out of Account')
    await appear('Welcome back')
    await fill('input[type=email]', 'browser@example.invalid')
    await fill('input[type=password]', 'browser password')
    await click('Log in to Habitline')
    await appear('Renamed')
    await click('Mark Make a Prototype as done')
    await appear('Achievement unlocked')
    await click('Progress', 'a')
    await appear('100 XP')
    await appear('Level 2')
    await click('Challenges')
    await click('New challenge')
    await fill('input[maxlength="120"]', 'Prototype practice')
    await fill('input[type=number]', '1')
    await waitFor(() => evaluate("(() => { const b = document.querySelector('form input[type=checkbox]'); if (!b) return false; b.click(); return true })()"), 'link prototype habit')
    await click('Save challenge')
    await appear('1 / 1 completions')
    await click('Archive challenge')
    await click('Restore challenge')
    await click('People')
    await appear('Social profile')
    await fill('input[pattern]', 'browser_stage4')
    await fill('select', 'friends')
    await click('Appear in username search', 'label')
    await click('Share XP and rankings', 'label')
    await click('Allow achievement sharing', 'label')
    await click('Save social profile')
    await appear('Find people')
    await click('Overview')
    await appear('1 tracked completion')
    await call('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: work })
    await click('Share card')
    await waitFor(() => readFileSync(join(work, 'habitline-achievement.png')).subarray(1, 4).toString() === 'PNG', 'achievement PNG download')
    await click('Post to friends')
    await appear('Achievement shared with friends')
    await click('Settings', 'a')
    await click('Log Out of Account')
    await appear('Welcome back')
    const secondAccount = await evaluate(`(async () => {
      const headers = { 'Content-Type':'application/json', 'X-Habitline-Request':'1' }
      const signup = await fetch('/api/auth/signup', { method:'POST',headers,body:JSON.stringify({ fullName:'Second Tester', email:'second@example.invalid', password:'browser password' }) })
      if (signup.status !== 201) return signup.status
      const profile = await fetch('/api/social/profile', { method:'PUT',headers,body:JSON.stringify({ username:'second_tester', bio:'', visibility:'friends', discoverable:true, showXp:true, showAwards:true }) })
      return profile.status
    })()`)
    assert.equal(secondAccount,200)
    await call('Page.navigate', { url: site + '/progress' })
    await appear('Progress')
    await click('People')
    await fill('input[aria-label="Find by username"]', 'browser_stage4')
    await click('Search people')
    await appear('@browser_stage4')
    await click('Send request')
    await appear('Sent')
    await click('Settings', 'a')
    await click('Log Out of Account')
    await appear('Welcome back')
    await fill('input[type=email]', 'browser@example.invalid')
    await fill('input[type=password]', 'browser password')
    await click('Log in to Habitline')
    await appear('Renamed')
    await click('Progress', 'a')
    await click('People')
    await click('Accept request')
    await appear('Remove friend')
    await click('Groups')
    await click('New group')
    await fill('input[maxlength="80"]', 'Browser private group')
    await click('Save group')
    await click('Open group')
    await appear('Browser private group · owner')
    const invitee = await evaluate("document.querySelector('[aria-label=\"Friend to invite\"] option:nth-child(2)').value")
    await fill('[aria-label="Friend to invite"]', invitee)
    await click('Invite to group')
    await appear('Cancel invitation')
    await click('Rankings')
    await appear('Leaderboards')
    await appear('100 XP')
    await click('Challenges')
    await click('New challenge')
    await fill('input[maxlength="120"]', 'Browser shared challenge')
    await fill('select', 'friends')
    await fill('input[type=number]', '1')
    await waitFor(() => evaluate("(() => { const b = document.querySelector('form input[type=checkbox]'); if (!b) return false; b.click(); return true })()"), 'link shared challenge habit')
    await click('Save challenge')
    await click('Invite participant')
    await fill('form select', invitee)
    await click('Send challenge invitation')
    await appear('Browser shared challenge')
    await click('Settings', 'a')
    await click('Log Out of Account')
    await appear('Welcome back')
    await fill('input[type=email]', 'second@example.invalid')
    await fill('input[type=password]', 'browser password')
    await click('Log in to Habitline')
    await appear('Nothing scheduled today')
    await create('Second practice', 'Study')
    await click('Progress', 'a')
    await click('Groups')
    await click('Accept group invite')
    await click('Open group')
    await appear('Browser private group · member')
    await click('Challenges')
    await click('Choose habits and join')
    await waitFor(() => evaluate("(() => { const b = document.querySelector('form input[type=checkbox]'); if (!b) return false; b.click(); return true })()"), 'link participant habit')
    await click('Accept challenge')
    await waitFor(() => evaluate("!!document.querySelector('[aria-label=\"Challenge leaderboard\"]')"), 'challenge leaderboard')
    await click('Dashboard', 'a')
    await click('Mark Second practice as done')
    await appear('1/1')
    await click('Progress', 'a')
    await click('Challenges')
    await appear('1 / 1 completions')
    await click('Activity')
    await click('🔥 0')
    await appear('🔥 1')
    await click('Settings', 'a')
    await appear('Export portable backup')
    await appear('Local Wi-Fi pairing')
    await appear('Wi-Fi pairing is off.')
    const pairingStatus = () => evaluate("fetch('/api/pairing').then(r => r.json())")
    const expectedIp = process.env.HABITLINE_TEST_WIFI_IP || '127.0.0.1'
    const initial = await pairingStatus()
    const address = initial.interfaces.find(row => row.ip === expectedIp)
    assert.ok(address, 'Expected Wi-Fi interface is listed')
    await fill('label select:has(option[value*="' + expectedIp + '"])', JSON.stringify([address.name, address.ip]))
    assert.equal(await evaluate(`fetch('/api/pairing/interface', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Habitline-Request': '1' },
      body: JSON.stringify({name: 'Invalid', ip: '0.0.0.0'}) }).then(r => r.status)`), 400)
    await click('Enable selected address')
    await appear('Listening on')
    const active = await pairingStatus()
    assert.equal(active.state, 'available')
    assert.equal(active.selected.ip, expectedIp)
    assert.ok(active.fingerprint)
    await click('Enable selected address')
    await waitFor(() => evaluate("Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Pair Android device' && !b.disabled)"), 'repeat activation')
    assert.deepEqual((await pairingStatus()).selected, active.selected)
    await click('Pair Android device')
    await appear('Manual pairing code')
    await waitFor(() => evaluateFn((ip, fingerprint) => {
      const value = document.querySelector('textarea[readonly]')?.value
      if (!value?.startsWith('habitline-pair:v1:')) return false
      const offer = JSON.parse(atob(value.split(':')[2].replace(/-/g, '+').replace(/_/g, '/')))
      return offer.ip === ip && offer.fingerprint === fingerprint && offer.expires > Date.now()
        && document.querySelector('img[alt="One-time Wi-Fi pairing QR code"]')?.naturalWidth > 0
    }, expectedIp, active.fingerprint), 'rendered pairing QR and matching manual offer')
    const qrSelector = 'img[alt="One-time Wi-Fi pairing QR code"]'
    const firstId = (await pairingStatus()).offers[0].id
    await evaluateFn(selector => document.querySelector(selector).dispatchEvent(new Event('error')), qrSelector)
    await appear('Enter the manual code on Android')
    assert.ok(await evaluate("document.querySelector('textarea[readonly]').value.startsWith('habitline-pair:v1:')"))
    await evaluate('window.beforePairingReload = true')
    await call('Page.reload', {})
    await waitFor(() => evaluate('!window.beforePairingReload'), 'new Settings document')
    await appear('Manual pairing code')
    await waitFor(() => evaluateFn(selector => document.querySelector(selector)?.naturalWidth > 0, qrSelector), 'QR after Settings reload')
    assert.equal((await pairingStatus()).offers[0].id, firstId)
    await click('Cancel pairing')
    await appear('Pair Android device')
    assert.ok(await evaluateFn(selector => !document.querySelector(selector), qrSelector))
    await click('Pair Android device')
    await appear('Manual pairing code')
    const nextOffer = (await pairingStatus()).offers[0]
    assert.notEqual(nextOffer.id, firstId)
    assert.ok(await evaluateFn(id => {
      const code = document.querySelector('textarea[readonly]').value
      return JSON.parse(atob(code.split(':')[2].replace(/-/g, '+').replace(/_/g, '/'))).offer === id
    }, nextOffer.id))
    await evaluateFn(expires => { window.originalNow = Date.now; Date.now = () => expires }, nextOffer.expires)
    await appear('Pairing offer expired.')
    assert.ok(await evaluateFn(selector => !document.querySelector(selector) && !document.querySelector('textarea[readonly]'), qrSelector))
    await evaluate('Date.now = window.originalNow; delete window.originalNow')
    await click('Turn off pairing')
    await appear('Wi-Fi pairing is off.')
    assert.equal((await pairingStatus()).offers.length, 0)
    await click('Enable selected address')
    await appear('Listening on')
    assert.equal((await pairingStatus()).fingerprint, active.fingerprint)
    await click('Turn off pairing')
    await appear('Wi-Fi pairing is off.')
    console.log('Pairing activation, QR/manual offer and reactivation passed on ' + expectedIp)
    assert.equal(await evaluate(`(async () => {
      const result = await fetch('/api/backup/export')
      if (!result.ok) throw Error('Export status ' + result.status)
      window.backupForTest = await result.blob()
      return window.backupForTest.size > 100
    })()`), true)
    const chooseBackup = async () => evaluate(`(() => {
      const input = document.querySelector('input[aria-label="Backup file"]')
      const files = new DataTransfer()
      files.items.add(new File([window.backupForTest], 'browser.habitline'))
      input.files = files.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    await chooseBackup()
    await appear('Backup preview')
    await click('Merge backup')
    await appear('Backup applied. 0 records added.')
    await chooseBackup()
    await appear('Backup preview')
    await click('Replace tracker')
    await click('Confirm replacement')
    await appear('Tracker replaced.')
    assert.equal(await evaluate("(async () => (await fetch('/api/backup/recovery')).status)()"), 200)
    await evaluateFn(encoded => {
      window.backupForTest = new Blob([Uint8Array.from(atob(encoded), byte => byte.charCodeAt(0))])
    }, targetHistory.archive().toString('base64'))
    await chooseBackup()
    await appear('Backup preview')
    await click('Merge backup')
    await appear('Backup applied.')
    await click('Dashboard', 'a')
    await click('View performance for Strength training', 'a')
    await appear('Recent Completions')
    const historyRows = () => evaluate("[...document.querySelectorAll('section[aria-label=\"Recent Completions\"] li')].map(row => row.textContent)")
    const historicalRows = [
      '2025-12-27 · 150 push-ups',
      '2025-12-25 · 100 push-ups',
      '2025-12-20 · Target unrecorded',
      '2025-12-18 · 100 push-ups',
      '2025-12-16 · 100 push-ups',
      '2025-12-15 · Target unrecorded',
    ]
    assert.deepEqual(await historyRows(), historicalRows)
    await click('Add target version')
    const evolutionForm = 'section[aria-label="Habit Evolution"] form'
    await fill(evolutionForm + ' input[maxlength="120"]', 'Timed strength training')
    await fill(evolutionForm + ' input[inputmode="decimal"]', '2.5')
    await fill(evolutionForm + ' input[maxlength="40"]', 'minutes')
    await click('Save target')
    await appear('Timed strength training · 2.5 minutes')
    await click('Dashboard', 'a')
    await click('Edit Timed strength training')
    await fill('input[placeholder*="Meditation"]', 'Renamed strength work')
    await click('Save changes')
    await click('Mark Renamed strength work as done')
    await waitFor(() => evaluate("!!document.querySelector('[aria-label=\"Mark Renamed strength work as not done\"]')"), 'new measured completion')
    await click('View performance for Renamed strength work', 'a')
    await waitFor(async () => (await historyRows())[0]?.endsWith(' · 2.5 minutes'), 'new recorded target in Recent Completions')
    assert.deepEqual((await historyRows()).slice(1), historicalRows)
    await evaluate('window.beforeHistoryReload = true')
    await call('Page.reload')
    await waitFor(() => evaluate('!window.beforeHistoryReload'), 'new Analytics document')
    const persisted = await waitFor(async () => {
      const rows = await historyRows()
      return rows.length === 7 ? rows : null
    }, 'seven persisted Recent Completions')
    assert.match(persisted[0], /^\d{4}-\d{2}-\d{2} · 2\.5 minutes$/)
    assert.deepEqual(persisted.slice(1), historicalRows)
    console.log('Historical completion values, units, rename and unrecorded fallback passed')
    await click('Settings', 'a')
    const trackerSnapshot = () => evaluate(`(async () => {
      const habits = (await (await fetch('/api/habits')).json()).habits
      const completions = (await (await fetch('/api/completions')).json()).completions
      const byId = (a, b) => a.id.localeCompare(b.id)
      return { habits: habits.sort(byId), completions: completions.sort(byId) }
    })()`)
    const beforeTargetRestore = await trackerSnapshot()
    assert.equal(await evaluate(`(async () => {
      const result = await fetch('/api/backup/export')
      if (!result.ok) throw Error('Export status ' + result.status)
      window.backupForTest = await result.blob()
      return window.backupForTest.size > 100
    })()`), true)
    await chooseBackup()
    await appear('Backup preview')
    await click('Replace tracker')
    await click('Confirm replacement')
    await appear('Tracker replaced.')
    assert.deepEqual(await trackerSnapshot(), beforeTargetRestore)
    await click('Dashboard', 'a')
    await click('View performance for Renamed strength work', 'a')
    await waitFor(async () => (await historyRows()).length === 7, 'restored Recent Completions')
    assert.deepEqual(await historyRows(), persisted)
    console.log('Export and restore preserved all habits, completions and historical targets')
    await click('Settings', 'a')
    await appear('Pair an Android phone to synchronize tracker data.')
    const account = await evaluate("(async () => (await (await fetch('/api/auth/session')).json()).user.id)()")
    const device = randomUUID()
    const db = new Database(join(work,'browser.db'))
    try {
      db.pragma('foreign_keys=ON')
      db.prepare("INSERT INTO pairing_devices VALUES (?,?,?,?,?,?,?,1,2,1,NULL,NULL)")
        .run(device,account,randomUUID(),randomUUID(),'browser-fixture-key','browser-test','Paired test phone')
      await click('Refresh sync status')
      await appear('Paired test phone')
      await click('Sync Now')
      await appear('Waiting for Android to connect.')
      assert.equal(await evaluate("document.body.innerText.includes('Last sync')"),false)
      await click('Refresh sync status')
      await appear('Waiting for Android to connect.')
      const store = syncStore(db,{ apply: () => null })
      const identity = { account,device }
      const state = db.transaction(() => store.openConfirmed(identity))()
      store.ack(identity,{ version: 1,generation: state.generation,session: state.session,cursor: state.cursor,final: true })
      await click('Refresh sync status')
      await appear('Last sync')
      assert.equal(await evaluate("document.body.innerText.includes('Waiting for Android to connect.')"),false)
    } finally {
      db.close()
    }
    if (mode.length) {
      await waitFor(() => evaluate('!!navigator.serviceWorker.controller'), 'production service worker')
      await call('Browser.setPermission', { permission: { name: 'notifications' }, setting: 'denied', origin: site })
      await evaluate("window.dispatchEvent(new Event('focus'))")
      await appear('Notifications are blocked')
      await call('Browser.setPermission', { permission: { name: 'notifications' }, setting: 'granted', origin: site })
      await evaluate("window.dispatchEvent(new Event('focus'))")
      await click('Enable browser reminders')
      await click('Dashboard', 'a')
      await create('Reminder test habit', 'General')
      await click('Edit Reminder test habit')
      await click('Add Reminder Time')
      await fill('input[type=time]', '00:00')
      await click('Save changes')
      const reminder = await evaluateFn(async (name) => {
        const tracker = await (await fetch('/api/tracker')).json()
        const habit = tracker.habits.find((row) => row.name === name)
        return { account: tracker.account, habitId: habit.id }
      }, 'Reminder test habit')
      const notifications = () => evaluateFn(async (habitId) => {
        const worker = await navigator.serviceWorker.getRegistration()
        return (await worker.getNotifications()).filter((entry) => entry.data?.habitId === habitId)
          .map((entry) => ({ tag: entry.tag, title: entry.title, data: entry.data }))
      }, reminder.habitId)
      const shown = await waitFor(async () => {
        await evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        const entries = await notifications()
        return entries.length ? entries : null
      }, 'reminder displayed')
      assert.equal(shown.length, 1)
      assert.equal(shown[0].title, 'Habitline')
      await evaluateFn(async (tag) => {
        const worker = await navigator.serviceWorker.getRegistration()
        for (const entry of await worker.getNotifications({ tag })) entry.close()
      }, shown[0].tag)
      await call('Page.reload')
      await appear('Reminder test habit')
      await evaluate("document.dispatchEvent(new Event('visibilitychange'))")
      assert.deepEqual(await notifications(), [])
      await click('Edit Reminder test habit')
      const minute = await evaluate("new Date().toTimeString().slice(0, 5)")
      await fill('input[type=time]', minute === '00:00' ? '00:01' : minute)
      await click('Save changes')
      if (minute !== '00:00') await waitFor(async () => (await notifications()).length === 1, 'rescheduled reminder')
      // A notification click creates a private, one-use action in IndexedDB.
      // Inject that handoff because CDP cannot click a Windows OS notification.
      const token = randomUUID()
      await evaluateFn((ticket) => new Promise((resolve, reject) => {
        const open = indexedDB.open('habitline-web-device')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const transaction = db.transaction('reminderActions', 'readwrite')
          transaction.objectStore('reminderActions').add(ticket)
          transaction.oncomplete = () => { db.close(); resolve() }
          transaction.onerror = () => { db.close(); reject(transaction.error) }
        }
      }), { token, ...reminder, date: shown[0].data.date })
      const action = new URLSearchParams({ reminder: token })
      await call('Page.navigate', { url: site + '/?' + action })
      await waitFor(() => evaluate("!!document.querySelector('[aria-label=\"Mark Reminder test habit as not done\"]')"), 'notification action completion')
      await waitFor(async () => (await notifications()).length === 0, 'notifications cancelled after completion')
      await call('Page.navigate', { url: site + '/?' + action })
      await appear('This reminder has expired or the habit is unavailable.')
      const countMarks = (name) => evaluateFn(async (habitName) => {
        const data = await (await fetch('/api/tracker')).json()
        const habit = data.habits.find(row => row.name === habitName)
        return data.completions.filter(row => row.habitId === habit.id).length
      }, name)
      assert.equal(await countMarks('Reminder test habit'), 1)
      console.log('PWA permission, notification deduplication, cancellation and action routing passed')
      await click('Settings', 'a')
      await appear('Turn off browser reminders')
      await evaluateFn(() => [...document.querySelectorAll('h3')].find((heading) => heading.textContent === 'Browser reminders')
        .scrollIntoView({ behavior: 'instant', block: 'center' }))
      await screenshot('browser-reminders')
      await click('Dashboard', 'a')

      await create('Offline recovery habit', 'General')
      await call('Network.enable')
      const network = (offline) => call('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
      await network(true)
      await call('Page.reload')
      await appear('Offline mode')
      await click('Mark Offline recovery habit as done')
      await appear('1 completion change awaiting confirmation')
      await call('Page.reload')
      await appear('1 completion change awaiting confirmation')
      await screenshot('offline-completion')
      await click('Progress', 'a')
      await appear('View personal challenges')
      await click('View personal challenges')
      await appear('Personal challenges')
      await click('Dashboard', 'a')
      await network(false)
      await waitFor(() => evaluate("!!document.querySelector('[aria-label=\"Mark Offline recovery habit as not done\"]')"), 'replayed offline completion')
      assert.equal(await countMarks('Offline recovery habit'), 1)
      console.log('Offline shell, tracker snapshot, persistent outbox and recovery passed')
    }
    assert.deepEqual(exceptions, [])
    console.log('Browser workflows passed')
  } catch (error) {
    const page = await evaluate('document.body?.innerText').catch(() => 'Page unavailable')
    console.error(page?.replace(/habitline-pair:v1:[A-Za-z0-9_-]+/g, '[pairing code redacted]'))
    throw error
  } finally {
    socket.close()
  }
}

async function stopChild({ child, processGroup }) {
  if (!child.pid) return
  const running = () => child.exitCode === null && child.signalCode === null
  const signal = (name) => {
    if (!processGroup) {
      if (running()) child.kill(name)
      return
    }
    try {
      process.kill(-child.pid, name)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  const stopped = async () => {
    for (let attempt = 0; running() && attempt < 30; attempt++) await delay(100)
    return !running()
  }
  signal('SIGTERM')
  await stopped()
  // A Linux browser worker can survive the browser process, so signal the whole group.
  signal('SIGKILL')
  if (!await stopped()) throw new Error(`Process ${child.pid} did not exit after SIGKILL`)
}

async function cleanup() {
  for (const entry of [...children].reverse()) {
    try {
      await stopChild(entry)
    } catch (error) {
      console.error('Could not stop browser test process:', error)
      process.exitCode = 1
    } finally {
      entry.child.stdout.destroy()
      entry.child.stderr.destroy()
    }
  }
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
  } catch (error) {
    console.error('Could not remove browser test directory:', error)
    process.exitCode = 1
  }
}

let cleaningUp
const finish = () => cleaningUp ??= cleanup()
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, async () => {
    await finish()
    process.exit(code)
  })
}

main().catch((error) => {
  console.error(error, error.linuxEdgeStartup ? '' : errors.join('\n'))
  process.exitCode = 1
}).finally(finish)
