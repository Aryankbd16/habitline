const net = require('node:net')
const tls = require('node:tls')

const HOST_LOOPBACK = '127.0.0.1'
const EMULATOR_HOST_ALIAS = '10.0.2.2'

async function bridgeEmulatorPort(fixtureAddress, port) {
  const connections = new Set()
  const relay = net.createServer(inbound => {
    const outbound = net.connect({ host: fixtureAddress, port, localAddress: HOST_LOOPBACK })
    connections.add(inbound)
    connections.add(outbound)
    inbound.on('error', () => outbound.destroy())
    outbound.on('error', () => inbound.destroy())
    inbound.once('close', () => {
      connections.delete(inbound)
      outbound.destroy()
    })
    outbound.once('close', () => {
      connections.delete(outbound)
      // Drain any response already written to the guest before closing.
      inbound.end()
    })
    inbound.pipe(outbound).pipe(inbound)
  })
  await new Promise((resolve, reject) => {
    relay.once('error', reject)
    // Guest 10.0.2.2 is translated to host 127.0.0.1. The fixture itself
    // owns the host alias at this same port and presents its matching IP SAN.
    relay.listen(port, HOST_LOOPBACK, () => {
      relay.removeListener('error', reject)
      resolve()
    })
  })
  return () => new Promise(resolve => {
    relay.close(resolve)
    for (const socket of connections) socket.destroy()
  })
}

async function bridgeEmulatorPorts(ports, fixtureAddress = EMULATOR_HOST_ALIAS) {
  const close = []
  let closing
  const closeAll = () => closing ??= Promise.all(close.map(stop => stop()))
  try {
    for (const port of ports) close.push(await bridgeEmulatorPort(fixtureAddress, port))
  } catch (error) {
    await closeAll()
    throw error
  }
  return closeAll
}

function verifyEnrollmentRelay(port, advertisedIp, ca) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: HOST_LOOPBACK, port, ca, rejectUnauthorized: true, minVersion: 'TLSv1.2',
      checkServerIdentity: (_, certificate) => tls.checkServerIdentity(advertisedIp, certificate),
    })
    socket.setTimeout(5000, () => socket.destroy(new Error('Pairing enrollment TLS check timed out')))
    socket.once('error', reject)
    socket.once('close', () => reject(new Error('Pairing enrollment closed before TLS verification')))
    socket.once('secureConnect', () => {
      socket.destroy()
      resolve()
    })
  })
}

module.exports = { HOST_LOOPBACK, EMULATOR_HOST_ALIAS, bridgeEmulatorPorts, verifyEnrollmentRelay }
