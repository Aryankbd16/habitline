require('reflect-metadata')
const {
  BasicConstraintsExtension, ExtendedKeyUsage, ExtendedKeyUsageExtension, IP, KeyUsageFlags,
  KeyUsagesExtension, Pkcs10CertificateRequest, SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} = require('@peculiar/x509')
const {
  createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID, timingSafeEqual,
  verify, webcrypto, X509Certificate,
} = require('node:crypto')
const fs = require('node:fs/promises')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const path = require('node:path')

const ec = { name: 'ECDSA', namedCurve: 'P-256' }
const signingAlgorithm = { name: 'ECDSA', hash: 'SHA-256' }
const DAY = 86_400_000
const CLIENT_LIFETIME = 7 * DAY
const JWS_HEADER = Buffer.from('{"alg":"ES256","typ":"habitline-pairing+jws"}').toString('base64url')
const fingerprint = bytes => createHash('sha256').update(bytes).digest('hex')
const token = () => randomBytes(32).toString('base64url')
const bounds = (now, duration) => ({ notBefore: new Date(now - 60_000), notAfter: new Date(now + duration) })

function decode(value, maximum) {
  if (typeof value !== 'string' || value.length > Math.ceil(maximum * 4 / 3) || !/^[\w-]+$/.test(value)) throw new Error('Invalid encoded data')
  const bytes = Buffer.from(value, 'base64url')
  if (!bytes.length || bytes.length > maximum || bytes.toString('base64url') !== value) throw new Error('Invalid encoded data')
  return bytes
}

function matchesSecret(value, expected) {
  try {
    return timingSafeEqual(Buffer.from(fingerprint(decode(value, 32)), 'hex'), Buffer.from(expected, 'hex'))
  } catch { return false }
}

function proofValid(proof, publicKey, fields) {
  try {
    if (typeof proof !== 'string' || proof.length > 2048) return false
    const parts = proof.split('.')
    const payload = Buffer.from(JSON.stringify(fields)).toString('base64url')
    if (parts.length !== 3 || parts[0] !== JWS_HEADER || parts[1] !== payload) return false
    const signature = decode(parts[2], 64)
    return signature.length === 64 && verify('sha256', Buffer.from(JWS_HEADER + '.' + payload),
      { key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)
  } catch { return false }
}

function canonicalDeviceKey(publicKey) {
  if (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('Unsupported device key')
  }
  const key = createPublicKey({ key: publicKey.export({ format: 'jwk' }), format: 'jwk' })
  const der = key.export({ format: 'der', type: 'spki' })
  return { publicKey: key, identity: fingerprint(der) }
}

async function readCsr(encoded) {
  const bytes = decode(encoded, 2048)
  const csr = new Pkcs10CertificateRequest(bytes)
  if (csr.signatureAlgorithm.name !== 'ECDSA' || csr.signatureAlgorithm.hash?.name !== 'SHA-256' ||
      csr.extensions.length !== 0 || csr.attributes.length !== 0) throw new Error('Unsupported request')
  const key = canonicalDeviceKey(createPublicKey({ key: Buffer.from(csr.publicKey.rawData), type: 'spki', format: 'der' }))
  if (!await csr.verify(webcrypto)) throw new Error('Invalid certificate request')
  return { ...key, digest: fingerprint(bytes) }
}

async function createAuthority(name, now) {
  const keys = await webcrypto.subtle.generateKey(ec, true, ['sign', 'verify'])
  const certificate = await X509CertificateGenerator.createSelfSigned({
    name, ...bounds(now, 3650 * DAY), keys, signingAlgorithm,
    extensions: [new BasicConstraintsExtension(true, 0, true),
      new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true)],
  }, webcrypto)
  return { pem: certificate.toString('pem'), key: Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64') }
}

async function openAuthority(record, now) {
  const cert = new X509Certificate(record.pem)
  const key = createPrivateKey({ key: Buffer.from(record.key, 'base64'), type: 'pkcs8', format: 'der' })
  if (!cert.ca || !cert.verify(cert.publicKey) || !cert.checkPrivateKey(key) ||
      Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) <= now + 30 * DAY) {
    throw new Error('The saved pairing authority needs administrator review')
  }
  return { cert, pem: record.pem, signingKey: await webcrypto.subtle.importKey('pkcs8', key.export({ type: 'pkcs8', format: 'der' }), ec, false, ['sign']) }
}

async function serverCertificate(authority, ip, now) {
  const keys = await webcrypto.subtle.generateKey(ec, true, ['sign', 'verify'])
  const cert = await X509CertificateGenerator.create({
    subject: 'CN=Habitline laptop', issuer: authority.cert.subject, publicKey: keys.publicKey,
    signingKey: authority.signingKey, signingAlgorithm, ...bounds(now, 30 * DAY),
    extensions: [new BasicConstraintsExtension(false, undefined, true),
      new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
      new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth], true),
      new SubjectAlternativeNameExtension([{ type: IP, value: ip }])],
  }, webcrypto)
  const key = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey))
  return { cert: cert.toString('pem'), key: createPrivateKey({ key, type: 'pkcs8', format: 'der' }).export({ type: 'pkcs8', format: 'pem' }) }
}

async function clientCertificate(authority, publicKey, now) {
  const publicDer = publicKey.export({ type: 'spki', format: 'der' })
  const certificate = await X509CertificateGenerator.create({
    subject: 'CN=Habitline device', issuer: authority.cert.subject, publicKey: publicDer,
    signingKey: authority.signingKey, signingAlgorithm, ...bounds(now, CLIENT_LIFETIME),
    extensions: [new BasicConstraintsExtension(false, undefined, true),
      new KeyUsagesExtension(KeyUsageFlags.digitalSignature, true),
      new ExtendedKeyUsageExtension([ExtendedKeyUsage.clientAuth], true)],
  }, webcrypto)
  const raw = Buffer.from(certificate.rawData)
  return { certificate: raw.toString('base64url'), fingerprint: fingerprint(raw),
    expires: Date.parse(new X509Certificate(raw).validTo) }
}

// The dedicated directory inherits no access rules from the laptop data folder.
// Windows administrator and OS access remains governed by the host.
const protectWindows = promisify(execFile)
async function protectedDirectory(directory) {
  await fs.mkdir(directory, { mode: 0o700 })
    .catch(error => { if (error.code !== 'EEXIST') throw error })
  const info = await fs.lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Pairing identity directory must be a real directory')
  if (process.platform === 'win32') {
    const script = [
      '$ErrorActionPreference="Stop"',
      '$directory=$env:HABITLINE_PAIRING_IDENTITY_DIR',
      '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User',
      '$info=[IO.DirectoryInfo]::new($directory)',
      '$owner=$info.GetAccessControl([Security.AccessControl.AccessControlSections]::Owner)',
      'if ($owner.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { throw "Unexpected pairing directory owner" }',
      '$acl=$info.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)',
      '$acl.SetAccessRuleProtection($true,$false)',
      'foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($rule) }',
      '$rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,"FullControl","ContainerInherit,ObjectInherit","None","Allow")',
      '$acl.AddAccessRule($rule)',
      '$info.SetAccessControl($acl)',
      '$identity=Join-Path $directory "authority.json"',
      'if (Test-Path -LiteralPath $identity) {',
      ' $existing=[IO.FileInfo]::new($identity).GetAccessControl([Security.AccessControl.AccessControlSections]"Access,Owner")',
      ' if ($existing.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { throw "Unexpected identity owner" }',
      ' foreach ($rule in $existing.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {',
      '   if ($rule.IdentityReference -ne $sid) { throw "Pairing identity ACL is too broad" }',
      ' }',
      '}',
    ].join('\n')
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    await protectWindows(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, PSModulePath: path.join(path.dirname(shell), 'Modules'), HABITLINE_PAIRING_IDENTITY_DIR: directory },
      timeout: 10_000, windowsHide: true,
    })
  } else if (info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Pairing identity directory is accessible to other users')
}

async function loadAuthorities(directory, now = Date.now()) {
  await protectedDirectory(directory)
  const target = path.join(directory, 'authority.json')
  let record
  try {
    const info = await fs.lstat(target)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024 ||
        (process.platform !== 'win32' && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      throw new Error('Pairing identity file permissions are invalid')
    }
    record = JSON.parse(await fs.readFile(target, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    record = { v: 1, server: await createAuthority('CN=Habitline server authority', now),
      client: await createAuthority('CN=Habitline client authority', now) }
    const temp = path.join(directory, randomUUID() + '.tmp')
    const file = await fs.open(temp, 'wx', 0o600)
    try { await file.writeFile(JSON.stringify(record)); await file.sync() } finally { await file.close() }
    try { await fs.link(temp, target) } finally { await fs.unlink(temp) }
    if (process.platform !== 'win32') {
      const parent = await fs.open(directory, 'r')
      try { await parent.sync() } finally { await parent.close() }
    }
  }
  if (record.v !== 1) throw new Error('Unsupported pairing identity format')
  return { server: await openAuthority(record.server, now), client: await openAuthority(record.client, now) }
}

module.exports = {
  CLIENT_LIFETIME, JWS_HEADER, fingerprint, token, decode, matchesSecret, proofValid, readCsr, canonicalDeviceKey,
  loadAuthorities, serverCertificate, clientCertificate,
}
