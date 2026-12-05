import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { AiService } from './ai'
import { startCliServer } from './cli-server'
import { openLibraryDatabase } from './library-db'
import { getDataDir } from './data-path'
import { LibraryService } from './library'
import { scanLocalLibrary, type LocalLibraryScanResult } from './local-library-scan'
import { SongInfoService } from './song-info'
import { TrackDurationService } from './track-duration'
import { webSongInfoSettings } from './web-song-info-settings'
import { AutoIdentificationService } from './auto-identification'
import { identifyTrack } from './track-identification'
import { SharedIdentificationStore } from './shared-identification-store'
import { SharedIdentification, SharedIdentificationWeb } from './shared-identification'

app.setName('Corner Web')

// Use the existing web library and discovery files, not the desktop library.
const legacyProfile = join(app.getPath('appData'), 'corner')
process.env.CORNER_ENDPOINT_DIR ||= legacyProfile
process.env.CORNER_DATA_DIR ||= join(legacyProfile, 'server-library')
mkdirSync(process.env.CORNER_ENDPOINT_DIR, { recursive: true })
const runtime = join(process.env.CORNER_ENDPOINT_DIR, 'service-runtime')
mkdirSync(runtime, { recursive: true })
app.setPath('userData', runtime)

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  void app.whenReady().then(() => {
    const library = new LibraryService(openLibraryDatabase())
    const ai = new AiService()
    const trackDurations = new TrackDurationService(library)
    const sharedStore = new SharedIdentificationStore(join(getDataDir(), 'name-size-identification.sqlite'))
    const sharedWeb = new SharedIdentificationWeb(sharedStore, library)
    const sharedIdentification = new SharedIdentification(library, { web: sharedWeb })
    app.once('before-quit', () => {
      sharedIdentification.close()
      sharedStore.close()
    })
    const autoIdentification = new AutoIdentificationService(library, {
      identify: (track, method) => identifyTrack(track, method),
      lookupShared: track => sharedIdentification.lookup(track),
      onSaved: (track, input, manual) => sharedIdentification.saved(track, input, manual),
      dataDir: getDataDir()
    })

    let scanInFlight: Promise<LocalLibraryScanResult> | null = null
    // 定时器与手动请求共用同一条扫描链路：进行中时手动请求直接复用当前 Promise。
    const runScan = (): Promise<LocalLibraryScanResult> => {
      if (scanInFlight) return scanInFlight
      scanInFlight = scanLocalLibrary(library, process.env.CORNER_MUSIC_DIR || '/Volumes/Mote/music')
        .then(result => {
          console.log(`[Local library] indexed ${result.tracksUpserted} files; ${result.issues.length} issues`)
          for (const issue of result.issues) {
            console.error(`[Local library] issue (${issue.operation}) ${issue.path}: ${issue.message}`)
          }
          // 扫描成功后后台补缺时长：不阻塞扫描结果；失败只记日志，下一轮扫描可重试。
          void trackDurations.backfillMissingDurations()
            .then(stats => console.log(
              `[Track duration] backfill: filled ${stats.filled}/${stats.candidates}; ` +
              `${stats.unresolved} unresolved (retryable); ${stats.unsupported} unsupported`
            ))
            .catch(error => console.error('[Track duration] backfill failed:', error))
          return result
        })
        .finally(() => { scanInFlight = null })
      return scanInFlight
    }
    const logScanFailure = (error: unknown): void => {
      console.error('[Local library] scan failed:', error)
    }
    void runScan().catch(logScanFailure)
    const scanTimer = setInterval(() => {
      void runScan().catch(logScanFailure)
    }, 60 * 60 * 1000)
    scanTimer.unref()

    app.once('before-quit', startCliServer({
      library,
      songInfo: new SongInfoService(library, () => ai.getConfig(),
        trackId => trackDurations.ensureTrackDuration(trackId)),
      songInfoSettings: webSongInfoSettings(ai),
      autoIdentification,
      sharedIdentification,
      sharedWeb,
      endpointDir: process.env.CORNER_ENDPOINT_DIR || legacyProfile,
      rescanLocalLibrary: runScan,
      ensureTrackDuration: trackId => trackDurations.ensureTrackDuration(trackId)
    }))
  }).catch(error => {
    console.error('[Corner Web] startup failed:', error)
    app.exit(1)
  })
}
