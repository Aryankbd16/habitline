const { spawnSync } = require('node:child_process')
const { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, statfsSync } = require('node:fs')
const { availableParallelism, freemem, loadavg, totalmem } = require('node:os')
const { basename, dirname, join } = require('node:path')

function inspect(read) {
  try {
    return read()
  } catch (error) {
    return '(unavailable: ' + (error.code || 'inspection failed') + ')'
  }
}

const profileEntries = new Set([
  'Default', 'Local State', 'First Run', 'Last Version', 'DevToolsActivePort', 'Crashpad',
  'SingletonLock', 'SingletonSocket', 'SingletonCookie', 'Variations',
])

function describeFile(stat) {
  const type = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'symlink' : 'other'
  return [type, 'mode=' + (stat.mode & 0o7777).toString(8), 'uid=' + stat.uid, 'gid=' + stat.gid,
    'bytes=' + stat.size, 'mtime=' + stat.mtime.toISOString()].join(' ')
}

function describePortFile(path) {
  const stat = lstatSync(path)
  const metadata = describeFile(stat)
  if (!stat.isFile() || stat.size > 256) return metadata + ' (contents withheld)'
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) return metadata + ' (contents withheld)'
    const buffer = Buffer.alloc(256)
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    const port = buffer.toString('utf8', 0, bytes).split('\n')[0].trim()
    // The second line can contain the browser's DevTools WebSocket target identifier.
    return metadata + (/^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535
      ? ' (port=' + Number(port) + ')' : ' (no valid port; contents withheld)')
  } finally {
    closeSync(fd)
  }
}

function listenSockets() {
  for (const [tool, args] of [['ss', ['-H', '-ltnp']], ['netstat', ['-lntp']]]) {
    const result = spawnSync(tool, args, { encoding: 'utf8', timeout: 750, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 })
    if (result.status !== 0) continue
    const listeners = []
    for (const line of result.stdout.split('\n')) {
      const address = line.match(/^(?:LISTEN|tcp6?)\s+\d+\s+\d+\s+(\S+)/)?.[1]
      if (!address || !/^[\da-fA-F:.*\[\]]+:\d+$/.test(address)) continue
      const pids = [...line.matchAll(/\bpid=(\d+)\b|(?:^|\s)(\d+)\/\S+\s*$/g)].map((match) => match[1] || match[2])
      listeners.push(address + ' pid=' + (pids.join(',') || '(unavailable)'))
    }
    return tool + ': ' + (listeners.slice(0, 64).join('; ') || '(no parsed listeners)') +
      (listeners.length > 64 ? '; (additional listeners omitted)' : '')
  }
  return '(ss and netstat unavailable or failed)'
}

function describeEnvironment(env) {
  return ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE', 'XDG_RUNTIME_DIR', 'XAUTHORITY',
    'DBUS_SESSION_BUS_ADDRESS', 'DBUS_SYSTEM_BUS_ADDRESS'].map((key) => {
    const value = env[key]
    let label = value === undefined ? 'unset' : value === '' ? 'empty' : 'set (value withheld)'
    if (key === 'DISPLAY' && /^:\d+(?:\.\d+)?$/.test(value)) label = value
    if (key === 'WAYLAND_DISPLAY' && /^wayland-\d+$/.test(value)) label = value
    if (key === 'XDG_SESSION_TYPE' && /^(x11|wayland|tty|unspecified)$/.test(value)) label = value
    if (key.startsWith('DBUS_') && /^(unix|tcp|nonce-tcp|autolaunch|disabled):/.test(value)) {
      label = value.split(':', 1)[0] + ' transport (address withheld)'
    }
    return key + '=' + label
  }).join('; ')
}

function describeCommand(args, launchArgs, profile) {
  if (!args[0]) return '(empty)'
  const exe = basename(args[0])
  const knownExe = /^(?:microsoft-edge(?:-stable)?|msedge|bash|dash|sh)$/.test(exe)
  return [knownExe ? exe : '(executable withheld)', ...args.slice(1).slice(0, 32).map((arg) => {
    if (arg === '--user-data-dir=' + profile) return '--user-data-dir=<temporary profile>'
    return launchArgs.includes(arg) ? arg : '<argument withheld>'
  })].join(' ')
}

function describeBrowserOutput(output) {
  const safeMessages = [
    [/Could not parse server address: Unknown address type/i, 'D-Bus address type rejected'],
    [/Failed to connect to the bus/i, 'D-Bus connection failed'],
    [/No usable sandbox|SUID sandbox|setuid sandbox/i, 'sandbox initialization error'],
    [/No space left on device/i, 'no space left on device'],
    [/Out of memory|Cannot allocate memory/i, 'memory allocation failed'],
    [/Permission denied|access denied/i, 'permission denied'],
    [/Read-only file system/i, 'read-only file system'],
    [/Address already in use|bind\(\)|failed to bind/i, 'socket bind error'],
    [/DevToolsActivePort/i, 'DevToolsActivePort message'],
    [/ProcessSingleton|user data directory|profile directory/i, 'profile initialization message'],
  ]
  const messages = []
  let withheld = 0
  for (const line of output.trim().split('\n')) {
    if (!line) continue
    const port = line.match(/DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/devtools\/browser\//)?.[1]
    const message = port ? 'DevTools listening on loopback port ' + Number(port)
      : safeMessages.find(([pattern]) => pattern.test(line))?.[1]
    const prefix = line.match(/^\[(\d+:\d+:\d{4}\/\d{6}\.\d+:(?:ERROR|WARNING|INFO|FATAL)):/)?.[1]
    if (message || prefix) messages.push((prefix ? '[' + prefix + '] ' : '') + (message || '(message withheld)'))
    else withheld++
  }
  if (withheld) messages.push('(' + withheld + ' unrecognized lines withheld)')
  return messages.slice(-64).join('\n') || '(empty)'
}

function linuxEdgeSnapshot(edge, profile, args, env, parentEnv) {
  const timestamp = new Date().toISOString()
  const proc = edge.pid && '/proc/' + edge.pid
  const procFile = (name, format = (value) => value.trim()) => proc
    ? inspect(() => format(readFileSync(join(proc, name), 'utf8'))) : '(PID unavailable)'
  const disk = (path) => inspect(() => {
    const { bavail, blocks, bsize, ffree } = statfsSync(path)
    return 'available=' + bavail * bsize + ' bytes; total=' + blocks * bsize + ' bytes; free inodes=' + ffree
  })
  const listing = inspect(() => {
    if (!lstatSync(profile).isDirectory()) return '(profile is not a directory)'
    const names = readdirSync(profile)
    const shown = names.filter((name) => profileEntries.has(name))
    return (shown.join(', ') || '(no recognized entries)') + '; other entries=' + (names.length - shown.length)
  })
  const memAvailable = inspect(() => readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+\d+\s+kB$/m)?.[0] || '(unavailable)')
  return [
    'Linux Edge startup snapshot at ' + timestamp,
    'Profile parent: ' + inspect(() => describeFile(lstatSync(dirname(profile)))),
    'Profile: ' + inspect(() => describeFile(lstatSync(profile))),
    'Profile entries: ' + listing,
    'DevToolsActivePort: ' + inspect(() => {
      if (!lstatSync(profile).isDirectory()) return '(profile is not a directory)'
      return describePortFile(join(profile, 'DevToolsActivePort'))
    }),
    'Process command line: ' + procFile('cmdline', (value) => describeCommand(value.split('\0').filter(Boolean), args, profile)),
    'Process /proc status:\n' + procFile('status', (value) => value.split('\n').filter((line) =>
      /^(State|Tgid|Pid|PPid|Threads|VmPeak|VmSize|VmRSS|VmSwap|FDSize|NoNewPrivs|Seccomp|Cpus_allowed_list|voluntary_ctxt_switches|nonvoluntary_ctxt_switches):/.test(line)).join('\n')),
    'Process wait channel: ' + procFile('wchan', (value) => /^[\w.]+$/.test(value.trim()) ? value.trim() : '(unexpected value withheld)'),
    'Listening TCP sockets: ' + inspect(listenSockets),
    'Memory: free=' + freemem() + ' bytes; total=' + totalmem() + ' bytes; ' + memAvailable,
    'CPU: available=' + availableParallelism() + '; load averages=' + loadavg().join(', '),
    'Profile filesystem: ' + disk(dirname(profile)),
    '/dev/shm filesystem: ' + disk('/dev/shm'),
    'Process limits:\n' + procFile('limits'),
    'Runner environment: ' + describeEnvironment(parentEnv),
    'Edge launch environment: ' + describeEnvironment(env),
  ].join('\n')
}

module.exports = { describeBrowserOutput, describeCommand, linuxEdgeSnapshot }
