export const wishStart = Date.parse('2026-12-24T10:00:00+08:00')
export const wishMainEnd = Date.parse('2027-01-11T00:00:00+08:00')
export const wishEnd = Date.parse('2027-01-14T00:00:00+08:00')
export type WishPhase = 'main' | 'exchange'

export function wishPhase(now: number): WishPhase | '' {
  if (now < wishStart || now >= wishEnd)
    return ''
  return now < wishMainEnd ? 'main' : 'exchange'
}
