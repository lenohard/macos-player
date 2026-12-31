import { execFile } from 'node:child_process'
import type { IncomingMessage } from 'node:http'
import { promisify } from 'node:util'

const command = promisify(execFile)
type Run = (path: string, args: string[]) => Promise<string>
const run: Run = async (path, args) => (await command(path, args, { timeout: 3000, maxBuffer: 2097152 })).stdout

// The Mac host's path router replaces x-corner-source-port. Prove both loopback hops
// before trusting the Serve identity, including for connections from this Mac.
async function ownsSocket(pid: string | undefined, source: string | undefined, port: number, exec: Run): Promise<boolean> {
  if (!pid || !source || !/^[1-9]\d{0,4}$/.test(source) || Number(source) > 65535) return false
  const output = await exec('/usr/bin/nettop', ['-x', '-n', '-m', 'tcp', '-p', pid, '-L', '1', '-J', 'state'])
  const lines = output.trimEnd().split('\n')
  return lines[1]?.endsWith('.' + pid + ',,') &&
    lines.includes('tcp4 127.0.0.1:' + source + '<->127.0.0.1:' + port + ',Established,')
}

export async function verifyCatalogOwner(req: IncomingMessage, exec: Run = run): Promise<boolean> {
  const { socket, headers } = req
  const source = headers['x-corner-source-port']
  if (socket.remoteAddress !== '127.0.0.1' || !socket.localPort || !socket.remotePort ||
      typeof source !== 'string' || typeof headers['tailscale-user-login'] !== 'string') return false
  try {
    const status = JSON.parse(await exec('/usr/local/bin/tailscale', ['status', '--json']))
    const self = status.Self
    const login = status.User?.[self?.UserID]?.LoginName
    if (status.BackendState !== 'Running' || !Number.isSafeInteger(self.UserID) || !login || self.Tags?.length ||
        headers['tailscale-user-login'] !== login || self.DNSName !== headers.host + '.') return false
    const [jobs, processes] = await Promise.all([
      exec('/bin/launchctl', ['list']), exec('/bin/ps', ['-axww', '-o', 'uid=,pid=,comm='])
    ])
    const router = jobs.match(/^(\d+)\s+\S+\s+com\.user\.path-router$/m)?.[1]
    const serve = processes.match(/^\s*0\s+(\d+)\s+\/Library\/SystemExtensions\/[\da-f-]+\/io\.tailscale\.ipn\.macsys\.network-extension\.systemextension\/Contents\/MacOS\/io\.tailscale\.ipn\.macsys\.network-extension$/im)?.[1]
    const ok = await Promise.all([
      ownsSocket(router, String(socket.remotePort), socket.localPort, exec),
      ownsSocket(serve, source, 8990, exec)
    ])
    return ok.every(Boolean)
  } catch { return false }
}
