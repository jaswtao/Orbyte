/** Author: jaswtao · Date: 2026-12-15 */

export type PinnedEdge = 'top' | 'bottom' | 'detached' | null

export interface RectLike {
  top: number
  bottom: number
  height: number
}

export interface ListMetrics {
  top: number
  clientTop: number
  clientHeight: number
  offsetWidth?: number
  clientWidth?: number
}

export const PIN_EDGE_TOLERANCE = 1

/**
 * Resolves where the active row should be pinned relative to the scroll viewport.
 * Returns null when no active item exists, the list is collapsed/hidden, or the
 * active row is already completely visible within the viewport.
 */
export function resolvePinnedEdge(
  list: ListMetrics | null,
  row: RectLike | null,
  hasActive: boolean,
  tolerance = PIN_EDGE_TOLERANCE,
): PinnedEdge {
  if (!hasActive || !list || list.clientHeight <= 0) return null
  if (!row || row.height <= 0) return 'detached'
  const top = list.top + list.clientTop
  const bottom = top + list.clientHeight
  if (row.height > list.clientHeight) {
    if (row.top < top - tolerance) return 'top'
    if (row.top > bottom - tolerance) return 'bottom'
    return null
  }
  if (row.top < top - tolerance) return 'top'
  if (row.bottom > bottom + tolerance) return 'bottom'
  return null
}

/**
 * Returns the vertical scrollbar width of a scroll container so edge overlays
 * never cover the scrollbar track.
 */
export function listScrollbarWidth(
  list: Pick<ListMetrics, 'offsetWidth' | 'clientWidth'> | null,
): number {
  if (!list || typeof list.offsetWidth !== 'number' || typeof list.clientWidth !== 'number') return 0
  return Math.max(0, list.offsetWidth - list.clientWidth)
}
