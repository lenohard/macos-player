/** Keep the same occurrence of a repeated track, or select the next survivor without starting it. */
export function survivingQueuePositions(positions: number[], current: number, order: unknown) {
  const active = new Map(positions.map((position, index) => [position, index]))
  const next = positions.findIndex(position => position >= current)
  const currentIndex = next < 0 ? positions.length - 1 : next
  const playOrder = new Set<number>()
  if (Array.isArray(order)) {
    for (const position of order) {
      const index = active.get(position)
      if (index !== undefined) playOrder.add(index)
    }
  }
  for (let i = 0; i < positions.length; i++) playOrder.add(i)
  return { currentIndex, playOrder: [...playOrder] }
}
