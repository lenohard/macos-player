const glyphs = {
  select: 'm3 6 2 2 4-4m3 2h9M3 13l2 2 4-4m3 2h9M3 20h5m4 0h9',
  trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  back: 'M10 5l-7 7 7 7M3 12h18',
  next: 'M9 5l7 7-7 7',
  outside: 'M7 17 18 6M7 6h11v11',
  check: 'm4 12 5 5L20 6',
  play: 'M6 4v16l13-8z',
  pause: 'M6 5h3v14H6zM15 5h3v14h-3z',
  edit: 'M15 5l4 4m2-2-4-4L4 16l-1 5 5-1z',
  audio: 'M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4',
  search: 'M16 16l5 5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0',
  words: 'M4 5h16M4 10h11M4 15h15M4 20h8',
  file: 'M5 2h9l5 5v15H5zM14 2v6h5M9 12h6m-6 5h4',
  disc: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0M6 12a6 6 0 0 1 6-6',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-5v6l4 2',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l4 2',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 11v5m0-9v.5',
  plus: 'M12 4v16M4 12h16',
  shield: 'M12 2 3 6v6c0 5 5 8 9 10 4-2 9-5 9-10V6zM12 7v5m0 3v1',
  image: 'M3 4h18v16H3zM3 17l5-5 3 3 4-5 6 7M9 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0'
} as const

export default function MusicGlyph({ name, size = 17 }: { name: keyof typeof glyphs; size?: number }) {
  return <svg className="music-glyph" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"
    fill={name === 'play' || name === 'pause' ? 'currentColor' : 'none'}
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={glyphs[name]} />
  </svg>
}
