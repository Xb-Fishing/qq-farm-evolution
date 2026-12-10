import { computed, ref } from 'vue'

interface FriendRow {
  gid: string
  name: string
  canSteal: boolean | null
  canHelp: boolean | null
  error?: string
}

const needsDetail = (row: FriendRow) => row.canSteal === null || row.canHelp === null
const busyCodes = new Set(['RANCH_FARM_PRIORITY', 'RANCH_FARM_BUSY', 'RANCH_BUDGET_BUSY', 'RANCH_BUSY', 'RANCH_SCENE_RECOVERING'])

function waitForRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

export function useRanchFriendRoster(read: (gid?: string, signal?: AbortSignal) => Promise<any>) {
  const rows = ref<FriendRow[]>([])
  const loaded = ref(false)
  const knownOnly = ref(false)
  const listing = ref(false)
  const listError = ref('')
  const progress = ref('')
  const pause = ref('')
  let scan: AbortController | undefined
  const friends = computed(() => [...rows.value].sort((a, b) =>
    Number(b.canSteal || b.canHelp) - Number(a.canSteal || a.canHelp) || a.name.localeCompare(b.name, 'zh-CN')))
  const errors = computed(() => {
    const counts = new Map<string, number>()
    for (const row of rows.value) {
      if (needsDetail(row) && row.error)
        counts.set(row.error, (counts.get(row.error) || 0) + 1)
    }
    return [...counts].map(([reason, count]) => `${count} 位好友（${reason}）`).join('、')
  })

  function stop() {
    scan?.abort()
    scan = undefined
    listing.value = false
    pause.value = progress.value = ''
  }
  function reset() {
    stop()
    rows.value = []
    loaded.value = knownOnly.value = false
    listError.value = ''
  }
  async function readWhenAvailable(signal: AbortSignal, gid?: string) {
    let backoff = 5000
    while (!signal.aborted) {
      try {
        const data = await read(gid, signal)
        if (!signal.aborted) pause.value = ''
        return data
      }
      catch (cause: any) {
        if (signal.aborted) return
        const body = cause?.response?.data
        if (!body?.deferred && !busyCodes.has(body?.code)) throw cause
        pause.value = '当前场景或请求额度暂忙，将自动继续。'
        await waitForRetry(Math.max(backoff, Number(body.retryAfterMs) || 0), signal)
        backoff = Math.min(backoff * 2, 30000)
      }
    }
  }

  async function fillMissing(signal: AbortSignal) {
    const missing = rows.value.filter(needsDetail)
    for (const [i, row] of missing.entries()) {
      if (signal.aborted) return
      if (!needsDetail(row)) continue
      progress.value = `正在自动读取好友牧场 ${i}/${missing.length}`
      try {
        const detail = await readWhenAvailable(signal, row.gid)
        if (signal.aborted) return
        if (detail?.host !== row.gid || !Number.isSafeInteger(detail.stealCount) || detail.stealCount < 0
          || !Number.isSafeInteger(detail.cleanCount) || detail.cleanCount < 0)
          throw new Error('游戏返回的好友牧场详情不完整')
        row.canSteal = detail.stealCount > 0
        row.canHelp = detail.cleanCount > 0
        row.error = undefined
      }
      catch (cause: any) {
        if (signal.aborted) return
        const body = cause?.response?.data
        const message = body?.error || cause?.message || '好友牧场读取失败'
        // Failures in a particular friend's scene do not hide the rest.
        if (['RANCH_FRIEND_EXCLUDED', 'RANCH_FRIEND_UNAVAILABLE', 'RANCH_RESPONSE_MISMATCH'].includes(body?.code)
          || ['enterFriend', 'friendDetail'].includes(body?.failureStage) || !cause?.response && !cause?.code) {
          row.error = message
          continue
        }
        for (const remaining of missing.slice(i)) remaining.error = message
        break
      }
    }
    if (!signal.aborted) progress.value = pause.value = ''
  }
  async function load(reload = true) {
    stop()
    scan = new AbortController()
    const { signal } = scan
    listError.value = ''
    if (reload || !loaded.value) {
      listing.value = true
      try {
        const snapshot = await readWhenAvailable(signal)
        if (signal.aborted) return
        const list = Array.isArray(snapshot) ? snapshot : snapshot?.friends
        if (!Array.isArray(list)) throw new Error('游戏返回的好友名单不完整')
        knownOnly.value = snapshot.knownOnly === true
        rows.value = list.flatMap((row): FriendRow[] => {
          const gid = String(row?.gid || '')
          if (!/^[1-9]\d*$/.test(gid) || (typeof row.gid === 'number' && !Number.isSafeInteger(row.gid))) return []
          const summary = row.ranchSummary ?? row.scannedRanchSummary
          return [{ gid, name: String(row.remark || row.name || gid),
            canSteal: summary?.canSteal ?? null, canHelp: summary?.canHelp ?? null }]
        })
        loaded.value = true
      }
      catch (cause: any) {
        if (!signal.aborted) listError.value = cause?.response?.data?.error || cause?.message || '好友名单读取失败'
        return
      }
      finally {
        if (!signal.aborted) {
          listing.value = false
          pause.value = ''
        }
      }
    }
    for (const row of rows.value) row.error = undefined
    void fillMissing(signal)
  }
  const hasGaps = computed(() => rows.value.some(needsDetail))
  return { friends, loaded, knownOnly, listing, listError, progress, pause, errors, hasGaps, load, reset, stop }
}
