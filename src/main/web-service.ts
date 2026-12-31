import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { LibraryWatch } from './library-watch'
import { EnrichmentService } from './enrichment'
import { webLyricsConfig } from './soniox-config'
import { fingerprintTool } from './acoustid'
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

// This process is supervised by launchd. Electron's default uncaught exception
// dialog runs a modal event loop and would block every client until dismissed.
process.on('uncaughtException', (error, origin) => {
  console.error('[Corner Web] fatal', origin, error)
  process.exit(1)
})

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
    const music = process.env.CORNER_MUSIC_DIR || '/Volumes/Mote/music'
    const enrichment = new EnrichmentService(library, {
      directory: process.env.CORNER_ENRICH_DIR || join(getDataDir(), '..', 'enrichment'),
      script: join(app.isPackaged ? process.resourcesPath : join(process.cwd(), 'scripts'), 'enrich', 'worker.py'),
      music,
      config: webLyricsConfig(getDataDir()),
      key: () => fingerprintTool().key
    })
    app.once('before-quit', () => enrichment.close())
    const ai = new AiService()
    const trackDurations = new TrackDurationService(library)
    const sharedStore = new SharedIdentificationStore(join(getDataDir(), 'name-size-identification.sqlite'))
    const sharedWeb = new SharedIdentificationWeb(sharedStore, library, (id, version) => enrichment.thumbnail(id, version))
    const sharedIdentification = new SharedIdentification(library, { web: sharedWeb })
    app.once('before-quit', () => {
      sharedIdentification.close()
      sharedStore.close()
    })
    const autoIdentification = new AutoIdentificationService(library, {
      applySingle: true,
      identify: (track, method) => identifyTrack(track, method),
      lookupShared: track => sharedIdentification.lookup(track),
      onSaved: (track, input, manual) => sharedIdentification.saved(track, input, manual),
      dataDir: getDataDir()
    })

    let scanInFlight: Promise<LocalLibraryScanResult> | null = null
    // 定时器与手动请求共用同一条扫描链路：进行中时手动请求直接复用当前 Promise。
    const runScan = (): Promise<LocalLibraryScanResult> => {
      if (scanInFlight) return scanInFlight
      scanInFlight = scanLocalLibrary(library, music)
        .then(result => {
          console.log(`[Local library] indexed ${result.tracksUpserted} files; ${result.issues.length} issues`)
          for (const issue of result.issues) {
            console.error(`[Local library] issue (${issue.operation}) ${issue.path}: ${issue.message}`)
          }
          // 扫描成功后后台补缺时长：不阻塞扫描结果；失败只记日志，下一轮扫描可重试。
          if (!result.issues.length) changes.attach()
          void trackDurations.backfillMissingDurations()
            .then(stats => console.log(
              `[Track duration] backfill: filled ${stats.filled}/${stats.candidates}; ` +
              `${stats.unresolved} unresolved (retryable); ${stats.unsupported} unsupported`
            ))
            .catch(error => console.error('[Track duration] backfill failed:', error))
            .then(() => {
              if (!stopping && !result.issues.length) {
                enrichment.lyrics.scan()
                if (autoIdentification.isEnabled) enrichment.afterScan()
              }
            }).catch(error => console.error('[Local library] enrichment unavailable:', error))
          return result
        })
        .finally(() => { scanInFlight = null })
      return scanInFlight
    }
    const logScanFailure = (error: unknown): void => {
      console.error('[Local library] scan failed:', error)
    }
    let stopping = false
    const changes = new LibraryWatch(music, () => {
      if (!autoIdentification.isEnabled && !enrichment.lyrics.automatic) return
      // A preceding scan may already have passed the changed directory.
      void Promise.resolve(scanInFlight).catch(logScanFailure).then(() => {
        if (!stopping && (autoIdentification.isEnabled || enrichment.lyrics.automatic)) return runScan()
        return undefined
      }).catch(logScanFailure)
    })
    changes.attach()
    void runScan().catch(logScanFailure)
    const scanTimer = setInterval(() => {
      void runScan().catch(logScanFailure)
    }, 60 * 60 * 1000)
    scanTimer.unref()
    app.once('before-quit', () => {
      stopping = true
      clearInterval(scanTimer)
      changes.close()
    })

    app.once('before-quit', startCliServer({
      library,
      songInfo: new SongInfoService(library, () => ai.getConfig(),
        trackId => trackDurations.ensureTrackDuration(trackId)),
      songInfoSettings: webSongInfoSettings(ai),
      autoIdentification,
      enrichment,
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
