const net = require('node:net')
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')

const run = promisify(execFile)
const numeric = ip => ip.split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0)

function privateIp(ip) {
  if (typeof ip !== 'string' || net.isIP(ip) !== 4) return false
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

function sameSubnet(local, remote, prefix) {
  if (net.isIP(local) !== 4 || net.isIP(remote) !== 4 || !Number.isInteger(prefix) || prefix < 8 || prefix > 30) return false
  const mask = (0xffffffff << (32 - prefix)) >>> 0
  return (numeric(local) & mask) === (numeric(remote) & mask)
}

async function wifiAdapters() {
  if (process.platform === 'linux') {
    return fs.readdirSync('/sys/class/net').filter(name =>
      fs.existsSync(path.join('/sys/class/net', name, 'phy80211')) || fs.existsSync(path.join('/sys/class/net', name, 'wireless'))
    )
  }
  if (process.platform === 'win32') {
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = [
      '$ErrorActionPreference="Stop"',
      '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
      '$names=@(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetAdapter |',
      'Where-Object { $_.NdisPhysicalMedium -in 1,9 -and $_.MediaConnectState -eq 1 } | ForEach-Object Name)',
      'ConvertTo-Json -InputObject $names -Compress',
    ].join('\n')
    const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, PSModulePath: path.join(path.dirname(shell), 'Modules') },
      timeout: 7000, maxBuffer: 16 * 1024, windowsHide: true,
    })
    return JSON.parse(stdout)
  }
  if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/sbin/networksetup', ['-listallhardwareports'], { timeout: 7000, maxBuffer: 16 * 1024 })
    return stdout.split(/\r?\n\r?\n/).flatMap(part => {
      const match = /^Hardware Port: (?:Wi-Fi|AirPort)\r?\nDevice: ([a-z0-9]+)\r?$/im.exec(part)
      return match ? [match[1]] : []
    })
  }
  return []
}

function currentAddresses() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, entries]) => (entries || [])
    .filter(entry => !entry.internal && privateIp(entry.address))
    .map(entry => ({ name, ip: entry.address, prefix: Number(entry.cidr?.split('/')[1]) }))
    .filter(entry => Number.isSafeInteger(entry.prefix) && entry.prefix >= 8 && entry.prefix <= 30))
}

const network = {
  async list() {
    const names = new Set(await wifiAdapters())
    return currentAddresses().filter(entry => names.has(entry.name))
  },
  present(selected) {
    return currentAddresses().some(row => row.name === selected.name && row.ip === selected.ip && row.prefix === selected.prefix)
  },
  permits(selected, remote) {
    return privateIp(remote) && sameSubnet(selected.ip, remote, selected.prefix)
  },
}

function loopback(host) {
  return host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1'
}

function localAuthority(authority) {
  return typeof authority === 'string' && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(authority)
}

function browserBoundary(req) {
  if (!loopback(req.socket.remoteAddress) || !localAuthority(req.headers.host)) return false
  // Vite preserves the original Host. Forwarded identities never grant access.
  if (req.headers.forwarded || Object.keys(req.headers).some(name => name.startsWith('x-forwarded-'))) return false
  const origin = req.headers.origin
  if (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])) return false
  if (origin !== undefined) {
    try {
      const address = new URL(origin)
      if (!['http:', 'https:'].includes(address.protocol) || address.origin !== origin ||
          address.host.toLowerCase() !== req.headers.host.toLowerCase()) return false
    } catch { return false }
  } else if (!['GET','HEAD'].includes(req.method)) return false
  return true
}

module.exports = { network, privateIp, sameSubnet, browserBoundary, localAuthority, loopback }
