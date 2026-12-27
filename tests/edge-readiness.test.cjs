const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:http')
const test = require('node:test')
const { EdgeStartupTimeout, waitForEdgePage } = require('./fixtures/edge-readiness.cjs')

async function listen(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return server.address().port
}

test('a late DevTools port gets a separate page-readiness budget', async t => {
  let requests = 0
  const port = await listen(t, (req, res) => {
    assert.equal(req.url, '/json/list')
    // First request stalls, the next has no page, then a real target appears.
    requests++
    if (requests === 1) return
    res.end(JSON.stringify(requests === 2 ? [] : [{ type: 'page', webSocketDebuggerUrl: target }]))
  })
  const target = `ws://127.0.0.1:${port}/devtools/page/test`
  let reads = 0
  const observed = await waitForEdgePage({
    readPort: () => ++reads < 3 ? undefined : String(port),
    checkProcess() {},
    portTimeout: 450, pageTimeout: 2000, requestTimeout: 550, interval: 10,
  })
  assert.equal(observed, target)
  assert.equal(requests, 3)
})

test('missing port and missing page report distinct startup timeouts', async t => {
  const port = await listen(t, (_, res) => res.end(JSON.stringify([
    { type: 'page', webSocketDebuggerUrl: 'ws://example.invalid/devtools/page/test' },
  ])))
  const checkProcess = () => {}
  await assert.rejects(waitForEdgePage({ readPort: () => '0', checkProcess, portTimeout: 25, interval: 5 }),
    error => error instanceof EdgeStartupTimeout && /no DevTools port published/.test(error.message))
  await assert.rejects(waitForEdgePage({
    readPort: () => String(port), checkProcess, pageTimeout: 150, interval: 10,
  }), error => error instanceof EdgeStartupTimeout && /no debuggable page.*\/json\/list/.test(error.message))
})

test('browser process exit aborts readiness without a timeout classification', async () => {
  const exit = new Error('browser exited')
  await assert.rejects(waitForEdgePage({
    readPort: () => assert.fail('must inspect process first'),
    checkProcess() { throw exit },
  }), error => error === exit)
})
