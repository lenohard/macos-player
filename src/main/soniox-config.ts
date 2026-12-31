import { safeStorage } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SonioxConfig } from './soniox-jobs'

/** Web main process only. Never put the key or an encrypted copy in renderer state. */
export function webLyricsConfig(directory: string): SonioxConfig {
  const folder = join(directory, 'credentials')
  const path = join(folder, 'soniox-key.bin')
  function check(): void {
    if (!safeStorage.isEncryptionAvailable() || realpathSync(folder) !== folder) throw new Error('storage')
  }
  return {
    read() {
      if (!existsSync(path)) return undefined
      check()
      const stat = lstatSync(path)
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 8192) throw new Error('storage')
      return JSON.parse(safeStorage.decryptString(readFileSync(path)))
    },
    write(config) {
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      check()
      const temp = join(folder, randomUUID() + '.tmp')
      try {
        const encrypted = safeStorage.encryptString(JSON.stringify(config))
        writeFileSync(temp, encrypted, { flag: 'wx', mode: 0o600 })
        renameSync(temp, path)
      } finally {
        rmSync(temp, { force: true })
      }
    }
  }
}
