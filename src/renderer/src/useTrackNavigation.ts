import { useLayoutEffect, useState } from 'react'
import type { Track } from '@shared/ipc'

export type RecordSection = 'info' | 'lyrics' | 'file'
export interface TrackNavigation {
  index: number
  total: number
  section: RecordSection | null
  step(delta: -1 | 1, section: RecordSection | null): void
}

interface Visit {
  tracks: Track[]
  index: number
  section: RecordSection | null
  scroll: number
  origin: number
}

/** Keep the order of the opened list while editing. A correction can remove a song
 * from the active filter, but the next button should still visit its neighbour. */
export default function useTrackNavigation(current: string | undefined, open: (track: Track) => void,
  rows: Track[], scrollSelector: string) {
  const [visit, setVisit] = useState<Visit | null>(null)
  function show(track: Track): void {
    const index = rows.findIndex(t => t.id === track.id)
    const scroll = document.querySelector(scrollSelector)?.scrollTop ?? 0
    if (index >= 0) setVisit({ tracks: rows, index, origin: index, scroll, section: null })
    open(track)
  }
  useLayoutEffect(() => {
    if (!visit) return
    if (current && visit.tracks[visit.index]?.id === current) {
      document.querySelector(scrollSelector)?.scrollTo({ top: 0 })
      return
    }
    setVisit(null)
    if (current) return
    const container = document.querySelector(scrollSelector)
    if (!container) return
    const origin = visit.tracks[visit.index]
    const controls = [...container.querySelectorAll<HTMLButtonElement>('[data-info-track]')]
    const target = controls.find(item => item.dataset.infoTrack === origin.id)
      ?? controls[Math.min(visit.index, controls.length - 1)]
    container.scrollTop = visit.scroll
    if (!target) return
    target.focus({ preventScroll: true })
    if (visit.index !== visit.origin) target.scrollIntoView({ block: 'nearest' })
  }, [current, visit, scrollSelector])
  const navigation: TrackNavigation | undefined = visit && visit.tracks[visit.index]?.id === current && visit.tracks.length > 1
    ? {
        index: visit.index,
        total: visit.tracks.length,
        section: visit.section,
        step(delta, section) {
          const index = visit.index + delta
          const next = visit.tracks[index]
          if (!next) return
          setVisit({ ...visit, index, section })
          open(rows.find(row => row.id === next.id) ?? next)
        }
      }
    : undefined
  return { show, navigation }
}
