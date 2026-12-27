const { setTimeout: delay } = require('node:timers/promises')

class EdgeStartupTimeout extends Error {}

async function waitForEdgePage({ readPort, checkProcess, onPort = () => {},
  portTimeout = 20000, pageTimeout = 10000, requestTimeout = 1000, interval = 150 }) {
  const started = performance.now()
  let port
  while (performance.now() - started < portTimeout) {
    checkProcess()
    const value = readPort()
    if (/^\d{1,5}$/.test(value) && Number(value) > 0 && Number(value) <= 65535) {
      port = Number(value)
      break
    }
    await delay(Math.min(interval, Math.max(0, portTimeout - (performance.now() - started))))
  }
  checkProcess()
  if (!port) throw new EdgeStartupTimeout(`no DevTools port published within ${portTimeout} ms`)
  onPort(port, Math.round(performance.now() - started))

  const endpoint = `http://127.0.0.1:${port}/json/list`
  const deadline = performance.now() + pageTimeout
  let lastResult = 'no request completed'
  while (performance.now() < deadline) {
    checkProcess()
    try {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(Math.min(requestTimeout, remaining)) })
      if (!response.ok) {
        lastResult = `HTTP ${response.status}`
        await response.body?.cancel()
      } else {
        const tabs = await response.json()
        const page = Array.isArray(tabs) && tabs.find(tab => tab?.type === 'page' &&
          typeof tab.webSocketDebuggerUrl === 'string' &&
          tab.webSocketDebuggerUrl.startsWith(`ws://127.0.0.1:${port}/devtools/page/`))
        if (page) return page.webSocketDebuggerUrl
        lastResult = 'response did not list a loopback page target'
      }
    } catch (error) {
      lastResult = error.cause?.code ?? error.name
    }
    await delay(Math.min(interval, Math.max(0, deadline - performance.now())))
  }
  checkProcess()
  throw new EdgeStartupTimeout(`no debuggable page within ${pageTimeout} ms of port publication; ${endpoint}: ${lastResult}`)
}

module.exports = { EdgeStartupTimeout, waitForEdgePage }
