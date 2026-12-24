const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { once } = require('node:events')
const fs = require('node:fs/promises')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const tls = require('node:tls')
const { promisify } = require('node:util')
const { loadAuthorities, serverCertificate } = require('../../server/pairing-certificates.cjs')
const { HOST_LOOPBACK, EMULATOR_HOST_ALIAS, bridgeEmulatorPorts, verifyEnrollmentRelay } = require('./pairing-relay.cjs')

// Hosted CI owns the actual alias. The local test uses another loopback
// address so it does not need to reconfigure the developer's computer.
const fixtureAddress = process.env.HABITLINE_TEST_EMULATOR_ALIAS || '127.0.0.2'
const run = promisify(execFile)

async function listen(t, address, port = 0, credentials = null) {
  const sockets = new Set()
  const server = credentials ? tls.createServer(credentials) : net.createServer()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    if (!credentials) socket.pipe(socket)
  })
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy()
    server.close(resolve)
  }))
  server.listen(port, address)
  await once(server, 'listening')
  return server
}

async function acceptConnection(fixture) {
  let addresses
  function captureAddresses(socket) {
    // The socket may have closed by the time the guest finishes reading.
    addresses = { localAddress: socket.localAddress, remoteAddress: socket.remoteAddress }
  }
  fixture.once('connection', captureAddresses)
  try {
    const [socket] = await once(fixture, 'connection')
    return { socket, addresses }
  } finally {
    fixture.off('connection', captureAddresses)
  }
}

async function readBytes(socket, length) {
  let bytes = Buffer.alloc(0)
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    bytes = Buffer.concat([bytes, chunk])
    if (bytes.length >= length) break
  }
  return bytes
}

test('emulator gateway forwards opaque bytes and retains accepted addresses after closing sockets', { timeout: 5000 }, async t => {
  assert.equal(EMULATOR_HOST_ALIAS, '10.0.2.2')
  const fixture = await listen(t, fixtureAddress)
  const { port } = fixture.address()
  const stop = await bridgeEmulatorPorts([port], fixtureAddress)
  t.after(stop)

  const accepted = acceptConnection(fixture)
  const guest = net.connect({ port, host: HOST_LOOPBACK })
  t.after(() => guest.destroy())
  await once(guest, 'connect')
  const { socket: upstream, addresses } = await accepted
  const message = Buffer.from([0x16, 0x03, 0x03, 0x00, 0xff])
  guest.write(message)
  assert.deepEqual(await readBytes(guest, message.length), message)

  const gone = Promise.all([once(guest, 'close'), once(upstream, 'close')])
  await stop()
  await gone
  assert.deepEqual(addresses, { localAddress: fixtureAddress, remoteAddress: HOST_LOOPBACK })
  await listen(t, HOST_LOOPBACK, port)
})

test('a later bind failure releases the earlier relay port', { timeout: 5000 }, async t => {
  const fixture = await listen(t, fixtureAddress)
  const blockedFixture = await listen(t, fixtureAddress)
  const blocker = await listen(t, HOST_LOOPBACK, blockedFixture.address().port)
  const { port } = fixture.address()
  await assert.rejects(bridgeEmulatorPorts([port, blocker.address().port], fixtureAddress), { code: 'EADDRINUSE' })
  await listen(t, HOST_LOOPBACK, port)
})

test('release-upgrade relay verifies the advertised IP SAN and rejects a loopback leaf', { timeout: 15000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'habitline-relay-san-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const now = Date.now()
  const { server: authority } = await loadAuthorities(directory, now)
  const fixture = await listen(t, fixtureAddress, 0, await serverCertificate(authority, EMULATOR_HOST_ALIAS, now))
  const { port } = fixture.address()
  t.after(await bridgeEmulatorPorts([port], fixtureAddress))
  await verifyEnrollmentRelay(port, EMULATOR_HOST_ALIAS, authority.pem)

  fixture.setSecureContext(await serverCertificate(authority, HOST_LOOPBACK, now))
  await assert.rejects(verifyEnrollmentRelay(port, EMULATOR_HOST_ALIAS, authority.pem), {
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
  })
})

test('Android guest reaches the fixture through 10.0.2.2', {
  skip: fixtureAddress !== EMULATOR_HOST_ALIAS && 'requires the disposable Android emulator and host alias',
  timeout: 12000,
}, async t => {
  const help = await run('adb', ['shell', '-T', 'toybox', 'nc', '--help'], { timeout: 3000 })
  t.diagnostic(`API 34 guest Toybox nc help:\n${(help.stdout + help.stderr).trimEnd()}`)
  const fixture = await listen(t, EMULATOR_HOST_ALIAS)
  const { port } = fixture.address()
  t.after(await bridgeEmulatorPorts([port]))
  const accepted = acceptConnection(fixture)
  const challenge = randomBytes(16)
  const guest = run('adb', ['shell', '-T', 'toybox', 'nc', '-w', '5', '-q', '2', EMULATOR_HOST_ALIAS, String(port)], {
    encoding: 'buffer',
    timeout: 8000,
  })
  const { stdin, stdout } = guest.child
  t.after(() => guest.child.kill())
  // Keep stdin open until the echo arrives so a FIN cannot close the relay first.
  const echoed = readBytes(stdout, challenge.length).finally(() => stdin.end())
  const sent = new Promise((resolve, reject) => {
    stdin.once('error', reject)
    stdin.write(challenge, error => error ? reject(error) : resolve())
  })
  const [{ stdout: response }, { addresses }] = await Promise.all([
    guest, accepted, sent, echoed,
  ])
  assert.deepEqual(addresses, { localAddress: EMULATOR_HOST_ALIAS, remoteAddress: HOST_LOOPBACK })
  assert.deepEqual(response, challenge, 'Android guest must receive the exact bytes echoed by the fixture')
})
