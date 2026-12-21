import { defineStore } from 'pinia'
import { computed, ref, toRaw, watch } from 'vue'
import api from '@/api'

const mallGiftLabels: Record<string, string> = {
  ready: '今日可领取',
  claimed: '今日已领取',
  unavailable: '今日暂无可领礼包',
  unknown: '正在核对限购记录，今天不会重复领取',
  unconfirmed: '商城暂未返回完整的领取条件',
}

export const useRanchStore = defineStore('ranch', () => {
  const accountId = ref('')
  const view = ref('animals')
  const shopId = ref('5')
  const state = ref<any>(null)
  const readError = ref(false)
  const retryBoundary = ref(false)
  const loading = ref(false)
  const preparing = ref(false)
  const operating = ref(false)
  const acknowledging = ref(false)
  const closingQuotes = ref(0)
  const error = ref('')
  const errorCode = ref('')
  const quote = ref<any>(null)
  const reviewNotice = ref('')
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  function clearQuote() {
    clearTimeout(expiryTimer)
    quote.value = null
    reviewNotice.value = ''
  }
  const expiryNotice = '本次确认已到期，请重新核对数量和费用。'
  function showQuote(selected: any) {
    clearQuote()
    quote.value = selected
    if (selected.deadline !== null) {
      const remaining = selected.deadline - performance.now()
      if (remaining <= 0) {
        reviewNotice.value = expiryNotice
      }
      else {
        expiryTimer = setTimeout(() => {
          reviewNotice.value = expiryNotice
        }, remaining)
      }
    }
  }
  const result = ref<any>(null)
  const automation = ref<any>(null)
  const savingAutomation = ref(false)
  const optionState = ref<any>(null)
  const optionShops = ref<Record<string, any>>({})
  const optionError = ref('')
  const loadingOptions = ref(false)
  const readingCleanOperation = ref(false)
  const cleanReadFailure = ref<{ id: string, message: string } | null>(null)
  const cleanOperationError = computed(() => cleanReadFailure.value?.id === result.value?.id ? cleanReadFailure.value?.message : '')
  const reads = new Map<string, Promise<any>>()
  let optionsSequence = 0
  const uncertain = computed(() => ['pending', 'unknown', 'partial'].includes(result.value?.outcome || '')
    && !(result.value?.action === 'claimMallGift' && result.value?.automatic)
    && result.value?.stealReview !== 'checking'
    && !(result.value?.action === 'cleanFriend' && result.value?.cleanReview === 'deferred'))
  const mallGiftLabel = computed(() => {
    if (loading.value)
      return '查询中…'
    if (readError.value)
      return '重新查询'
    return mallGiftLabels[state.value?.mallGift?.status] || '查看今日礼包'
  })
  const busy = computed(() => !state.value || loading.value || preparing.value || operating.value || acknowledging.value || uncertain.value || !!state.value?.sceneRecoveryRequired)
  const blocked = computed(() => readError.value || busy.value)
  // A refused timer read belongs only to that page, snapshot and error.
  watch([state, view, shopId, error], () => {
    retryBoundary.value = false
  }, { flush: 'sync' })
  const canRefreshBoundary = computed(() => retryBoundary.value ? !busy.value : !blocked.value && !error.value)
  let generation = 0
  let readSequence = 0
  let confirmationSequence = 0
  let friendReadSequence = 0
  let friendDetailFlight: Promise<any> | undefined
  const controllers = new Set<AbortController>()
  const outcomes = new Map<string, any>()
  function cancel() {
    retryBoundary.value = false
    void closeQuote()
    generation++
    closingQuotes.value = 0
    friendDetailFlight = undefined
    optionsSequence++
    reads.clear()
    loadingOptions.value = false
    for (const controller of controllers) controller.abort()
    controllers.clear()
    loading.value = false
    preparing.value = false
    operating.value = false
    acknowledging.value = false
    readingCleanOperation.value = false
    cleanReadFailure.value = null
    savingAutomation.value = false
  }
  function bind(id: string) {
    cancel()
    accountId.value = String(id || '')
    state.value = null
    optionState.value = null
    optionShops.value = {}
    optionError.value = ''
    automation.value = null
    readError.value = false
    error.value = ''
    errorCode.value = ''
    result.value = outcomes.get(accountId.value) || null
  }
  function sessionKey() {
    try {
      return typeof localStorage === 'undefined' ? '' : localStorage.getItem('admin_token') || ''
    }
    catch {
      return ''
    }
  }
  function accountHeaders(id: string, beforeSend?: () => void) {
    return {
      errorFeedback: 'consumer' as const,
      headers: { 'x-account-id': id },
      transformRequest: [(body: any, headers: any) => {
        beforeSend?.()
        // The shared request interceptor may have selected a different account.
        headers['x-account-id'] = id
        if (body === undefined)
          return body
        headers['Content-Type'] = 'application/json'
        return JSON.stringify(body)
      }],
    }
  }
  function requestConfig(id: string, token: number) {
    const controller = new AbortController()
    controllers.add(controller)
    return {
      controller,
      config: {
        timeout: 30000,
        signal: controller.signal,
        ...accountHeaders(id, () => {
          if (generation !== token || accountId.value !== id || controller.signal.aborted)
            throw Object.assign(new Error('已取消'), { code: 'ERR_CANCELED' })
        }),
      },
    }
  }
  function failure(e: any) {
    retryBoundary.value = false
    const body = e?.response?.data
    error.value = body?.error || e?.message || '牧场请求暂时失败，请稍后重试'
    errorCode.value = body?.code || ''
  }
  async function readFriend(gid?: string, lookupSignal?: AbortSignal) {
    const id = accountId.value
    if (!id || lookupSignal?.aborted || (gid && !lookupSignal && acknowledging.value))
      return null
    const token = generation
    const manual = gid && !lookupSignal
    const sequence = manual ? ++friendReadSequence : friendReadSequence
    if (!gid) return requestFriend()
    // Manual selection and the roster reader share one friend scene per account.
    const prior = friendDetailFlight
    const flight = (prior || Promise.resolve()).catch(() => {}).then(() => {
      if (generation !== token || lookupSignal?.aborted || (manual && sequence !== friendReadSequence)) return null
      return requestFriend()
    })
    friendDetailFlight = flight
    try { return await flight }
    finally { if (friendDetailFlight === flight) friendDetailFlight = undefined }

    async function requestFriend() {
      const request = requestConfig(id, token)
      const abort = () => request.controller.abort()
      lookupSignal?.addEventListener('abort', abort, { once: true })
      try {
        const { data } = await api.get(gid ? '/api/ranch/friend' : '/api/ranch/friends', {
          ...request.config,
          ...(gid ? { params: { gid, ...(lookupSignal && { lookup: '1' }) } } : { timeout: 65000 }),
        })
        if (generation !== token || lookupSignal?.aborted || (manual && sequence !== friendReadSequence))
          return null
        if (data?.ok !== true || data.data?.sceneRecoveryRequired)
          throw Object.assign(new Error(data?.error || '好友牧场暂不可用，请稍后刷新'), {
            response: { data: data?.data?.sceneRecoveryRequired ? { code: 'RANCH_SCENE_RECOVERING', error: '正在恢复农场场景' } : data },
          })
        const receipt = data.data?.cleanOperation
        const steal = data.data?.stealOperation
        if (steal?.outcome === 'reconciled' && steal.id === result.value?.id && data.data?.host === gid
          && steal.friendGid === gid && result.value?.friendGid === gid && steal.action === 'stealFriend') {
          result.value = steal
          outcomes.set(id, steal)
        }
        if (manual && data.data?.host === gid && result.value?.outcome === 'unknown' && result.value?.friendGid === gid
          && receipt?.id === result.value?.id && receipt?.action === 'cleanFriend' && receipt.friendGid === gid && receipt.outcome === 'acknowledged') {
          result.value = receipt
          outcomes.set(id, receipt)
        }
        return data.data
      }
      finally {
        lookupSignal?.removeEventListener('abort', abort)
        controllers.delete(request.controller)
      }
    }
  }
  async function refreshAutomaticReceipt() {
    const id = accountId.value
    const operation = result.value
    if (!id || !operation?.id || operation.action === 'cleanFriend' || operating.value || acknowledging.value
      || !['pending', 'unknown', 'partial'].includes(operation.outcome)) {
      return
    }
    const token = generation
    const request = requestConfig(id, token)
    try {
      const { data } = await api.get('/api/ranch/operation', { ...request.config, params: { operationId: operation.id } })
      if (token !== generation || result.value !== operation || !data?.ok || data.data?.id !== operation.id
        || data.data.action !== operation.action || data.data.friendGid !== operation.friendGid) return
      result.value = data.data
      outcomes.set(id, data.data)
      if (!uncertain.value && !data.data.stealReview && data.data.outcome !== 'unknown') {
        error.value = ''
        errorCode.value = ''
      }
    }
    catch { /* The worker continues the readback after a panel disconnect. */ }
    finally { controllers.delete(request.controller) }
  }
  async function reportFriendPanel() {
    const id = accountId.value
    if (!id)
      return false
    const token = generation
    const request = requestConfig(id, token)
    try {
      const { data } = await api.post('/api/ranch/friend-panel/open', {}, request.config)
      return generation === token && data?.ok === true && data.data?.completed === true
    }
    finally {
      controllers.delete(request.controller)
    }
  }
  async function refreshCleanOperation(manual = false) {
    const id = accountId.value
    const operation = result.value
    if (!id || operation?.action !== 'cleanFriend' || (!uncertain.value && !(manual && operation.cleanReview === 'deferred'))
      || readingCleanOperation.value || operating.value || acknowledging.value)
      return false
    const token = generation
    const request = requestConfig(id, token)
    readingCleanOperation.value = true
    const ownsResult = () => generation === token && result.value === operation
    try {
      const { data } = await api.get('/api/ranch/clean-operation', { ...request.config, params: { operationId: operation.id } })
      if (!ownsResult())
        return false
      if (data?.ok !== true || data.data?.id !== operation.id || data.data?.action !== 'cleanFriend')
        throw Object.assign(new Error(data?.error || '清理记录暂不可用，请稍后再查'), { response: { data } })
      result.value = data.data
      outcomes.set(id, data.data)
      cleanReadFailure.value = null
      return true
    }
    catch (e: any) {
      if (manual && ownsResult() && e?.code !== 'ERR_CANCELED') {
        cleanReadFailure.value = { id: operation.id, message: e?.response?.data?.error || e?.message || '清理记录暂不可用，请稍后再查' }
      }
      return false
    }
    finally {
      controllers.delete(request.controller)
      if (generation === token)
        readingCleanOperation.value = false
    }
  }
  async function automationRequest(policy?: Record<string, any>) {
    const id = accountId.value
    if (!id || savingAutomation.value)
      return false
    const token = generation
    const request = requestConfig(id, token)
    savingAutomation.value = true
    try {
      const { data } = policy
        ? await api.post('/api/ranch/automation', policy, request.config)
        : await api.get('/api/ranch/automation', request.config)
      if (generation !== token)
        return false
      if (data?.ok !== true)
        throw Object.assign(new Error(data?.error || '自动化设置未保存'), { response: { data } })
      automation.value = data.data
      return true
    }
    catch (e: any) {
      if (generation === token && e?.code !== 'ERR_CANCELED')
        failure(e)
      return false
    }
    finally {
      controllers.delete(request.controller)
      if (generation === token)
        savingAutomation.value = false
    }
  }
  function rememberOptions(snapshot: any) {
    if (!snapshot || snapshot.sceneRecoveryRequired)
      return
    if (!optionState.value || Number(snapshot.serverTime ?? 0) >= Number(optionState.value.serverTime ?? 0))
      optionState.value = snapshot
    const shop = snapshot.market ? { ...snapshot.market, shopId: '7' } : snapshot.shop
    if (shop && Array.isArray(shop.goods))
      optionShops.value = { ...optionShops.value, [shop.shopId]: { ...shop, fetchedAt: Date.now() } }
  }
  function readSnapshot(id: string, token: number, view: string, shopId: string) {
    const key = `${view}:${shopId}`
    const pending = reads.get(key)
    if (pending)
      return pending
    const request = requestConfig(id, token)
    const task = api.get('/api/ranch/state', { ...request.config, params: { view, shopId } })
      .then(({ data }) => {
        if (data?.ok !== true || !data.data)
          throw Object.assign(new Error(data?.error || '牧场数据未能读取'), { response: { data } })
        if (generation === token)
          rememberOptions(data.data)
        return data.data
      })
      .finally(() => {
        controllers.delete(request.controller)
        if (reads.get(key) === task)
          reads.delete(key)
      })
    reads.set(key, task)
    return task
  }
  async function loadOptions(selectedShop: string, force = false) {
    if (!accountId.value || !['5', '6', '7'].includes(selectedShop))
      return
    const id = accountId.value
    const token = generation
    const sequence = ++optionsSequence
    const current = () => token === generation && sequence === optionsSequence
    loadingOptions.value = true
    optionError.value = ''
    try {
      // Finish the active scene read before asking for another shop.
      await Promise.allSettled([...reads.values()])
      for (const shop of new Set(selectedShop === '7' ? ['7'] : [selectedShop, '5'])) {
        if (!current())
          return
        const market = shop === '7'
        const cached = optionShops.value[shop]
        const now = Date.now()
        if (!force && cached && now - cached.fetchedAt < 60000 && (!market || !cached.endsAt || now < cached.endsAt))
          continue
        // A new market round can change both prices and limits. Keep policy selections separate.
        if (market)
          delete optionShops.value[shop]
        const state = market ? await readSnapshot(id, token, 'market', '5') : await readSnapshot(id, token, 'shop', shop)
        if (state.sceneRecoveryRequired || (market ? !Array.isArray(state.market?.goods) : String(state.shop?.shopId) !== shop))
          throw new Error('商店暂时不可用，请刷新选项')
      }
    }
    catch (e: any) {
      if (current() && e?.code !== 'ERR_CANCELED')
        optionError.value = e?.response?.data?.error || e?.message || '选项暂时无法读取'
    }
    finally {
      if (current())
        loadingOptions.value = false
    }
  }
  function clearMallGift() {
    if (state.value?.mallGift)
      state.value = { ...state.value, mallGift: undefined }
  }
  async function refresh(nextView = view.value, nextShop = shopId.value, source?: 'boundary') {
    const id = accountId.value
    if (!id || operating.value || acknowledging.value)
      return false
    const token = generation
    retryBoundary.value = false
    const sequence = ++readSequence
    confirmationSequence++
    preparing.value = false
    view.value = nextView
    shopId.value = nextShop
    if (nextView === 'mallGift' || nextView === 'animals')
      clearMallGift()
    loading.value = true
    error.value = ''
    errorCode.value = ''
    void closeQuote()
    const previousState = state.value
    try {
      const snapshot = await readSnapshot(id, token, nextView === 'animals' ? 'overview' : nextView, nextShop)
      if (generation !== token || sequence !== readSequence)
        return false
      state.value = snapshot
      readError.value = false
      const previous = outcomes.get(id)
      const observed = snapshot.lastOperation
      // A lost HTTP response may refer to a still-unconsumed feed quote, rather than the latest operation.
      if (previous?.outcome === 'unknown' && previous.feedOperation && observed?.id !== previous.id) {
        const request = requestConfig(id, token)
        try {
          const { data } = await api.post('/api/ranch/reconcile-feed', { operationId: previous.id }, request.config)
          if (generation !== token || sequence !== readSequence || outcomes.get(id) !== previous)
            return false
          result.value = data?.ok === true && data.data?.id === previous.id
            ? (['unknown', 'partial', 'pending'].includes(observed?.outcome) ? observed : data.data)
            : previous
        }
        finally {
          controllers.delete(request.controller)
        }
      }
      else if (!(previous?.id && (['confirmed', 'reconciled', 'replanned', 'acknowledged', 'not_sent', 'connection_closed'].includes(previous.outcome)
        || (previous.action === 'cleanFriend' && previous.cleanReview === 'deferred'))
        && observed?.id === previous.id && ['pending', 'unknown', 'partial'].includes(observed.outcome))) {
        result.value = previous?.outcome === 'unknown' && !previous.automatic && !previous.stealReview
          && previous.cleanReview !== 'deferred' && observed?.id !== previous.id ? previous : observed || null
      }
      outcomes.set(id, result.value)
      return true
    }
    catch (e: any) {
      if (generation === token && sequence === readSequence && e?.code !== 'ERR_CANCELED') {
        failure(e)
        readError.value = true
        retryBoundary.value = source === 'boundary' && state.value === previousState && view.value === nextView && shopId.value === nextShop
          && ['RANCH_BUDGET_BUSY', 'RANCH_FARM_PRIORITY', 'RANCH_BUSY', 'RANCH_FARM_BUSY', 'RANCH_SCENE_RECOVERING'].includes(errorCode.value)
      }
      return false
    }
    finally {
      if (generation === token && sequence === readSequence)
        loading.value = false
    }
  }
  async function prepare(action: string, input: Record<string, any> = {}, renewing = false, withGifts = false) {
    const id = accountId.value
    if (!id || blocked.value)
      return false
    if (!renewing)
      void closeQuote()
    const token = generation
    const sequence = ++confirmationSequence
    preparing.value = true
    error.value = ''
    errorCode.value = ''
    const request = requestConfig(id, token)
    try {
      const intent = { action, input: JSON.parse(JSON.stringify(input)) }
      const followingGifts = withGifts && ((action === 'harvest' && input.all === true) || action === 'claimShineGift')
        ? (state.value?.giftSlots || []).filter((row: any) => row.slot !== input.slot).map((row: any) => ({ ...row }))
        : []
      const { data } = await api.post('/api/ranch/prepare', intent, request.config)
      // An abandoned prepare can finish despite aborting the request. Its quote expires on the worker.
      if (generation !== token || sequence !== confirmationSequence)
        return false
      if (data?.ok !== true)
        throw Object.assign(new Error(data?.error || '未能准备操作'), { response: { data } })
      if (data.data?.sceneRecoveryRequired)
        throw new Error('正在恢复农场，请稍后重新准备操作')
      if (!data.data?.id)
        throw new Error('未取得牧场确认记录，请重新准备')
      const ttl = data.data.validForMs
      // A legacy server only supplies an absolute game time; let it validate that quote.
      const deadline = Number.isFinite(ttl) ? performance.now() + Math.max(0, ttl) : null
      const previous = quote.value
      if (renewing && previous?.id && previous.id !== data.data.id
        && (previous.deadline === null || performance.now() < previous.deadline)) {
        // A fresh review replaces the earlier one. If cancellation fails, its worker TTL still applies.
        void cancelPreparedQuote(id, previous.id).catch(() => {})
      }
      showQuote({ ...data.data, intent, deadline, renewed: renewing, followingGifts, withGifts })
      return true
    }
    catch (e: any) {
      if (generation === token && sequence === confirmationSequence && e?.code !== 'ERR_CANCELED') {
        failure(e)
        if (renewing)
          reviewNotice.value = error.value
      }
      return false
    }
    finally {
      controllers.delete(request.controller)
      if (generation === token && sequence === confirmationSequence)
        preparing.value = false
    }
  }
  async function execute() {
    const selected = quote.value
    const id = accountId.value
    if (!selected || !id || preparing.value || operating.value || acknowledging.value)
      return false
    if (reviewNotice.value || (selected.deadline !== null && performance.now() >= selected.deadline)) {
      await prepare(selected.intent.action, selected.intent.input, true, selected.withGifts)
      return false
    }
    const token = generation
    const sequence = confirmationSequence
    clearQuote()
    operating.value = true
    try {
      return await executeHarvest(selected, id, token, sequence)
    }
    finally {
      if (generation === token)
        operating.value = false
    }
  }
  // Each slot has its own receipt. An all-harvest confirmation covers only
  // the shown, free gifts and expires even while earlier actions are running.
  async function executeHarvest(selected: any, id: string, token: number, sequence: number) {
    const session = sessionKey()
    const current = () => token === generation && id === accountId.value && sequence === confirmationSequence && sessionKey() === session
    let step = selected
    const remaining = [...(selected.followingGifts || [])]
    for (;;) {
      if (!await dispatch(step, id, token, sequence))
        return false
      if (!remaining.length)
        return true
      if (!current() || result.value?.id !== step.id || result.value?.action !== step.intent.action
        || result.value?.outcome !== 'confirmed' || result.value?.sceneRecoveryRequired || result.value?.replayed) {
        return false
      }
      if (selected.deadline === null || performance.now() >= selected.deadline) {
        error.value = '确认时间已到，剩余展示位未领取。'
        return false
      }
      const gift = remaining.shift()
      const intent = { action: 'claimShineGift', input: { slot: gift.slot } }
      const request = requestConfig(id, token)
      try {
        const { data } = await api.post('/api/ranch/prepare', intent, request.config)
        const q = data?.data
        if (!current())
          return false
        if (!data?.ok || !q?.id)
          throw Object.assign(new Error('其余礼包未领取，请刷新牧场。'), { response: { data } })
        if (performance.now() >= selected.deadline || q.sceneRecoveryRequired || q.action !== intent.action
          || q.gift?.identity !== gift.identity || q.gift?.slot !== gift.slot || q.gift?.count !== gift.count
          || q.gift?.nextAt !== gift.nextAt || q.count !== 1 || q.costItems?.length !== 0
          || q.expectedRewards?.length !== 1 || q.expectedRewards[0].id !== '300001'
          || q.expectedRewards[0].count !== String(gift.count)) {
          error.value = '确认时间或展示位状态已变化，已停止领取其余礼包。'
          await cancelPreparedQuote(id, q.id).catch(() => {})
          return false
        }
        step = { ...q, intent, deadline: selected.deadline }
      }
      catch (e: any) {
        if (current())
          failure(e)
        return false
      }
      finally {
        controllers.delete(request.controller)
      }
    }
  }
  async function dispatch(selected: any, id: string, token: number, sequence: number) {
    error.value = ''
    if (selected.intent.action === 'claimMallGift')
      clearMallGift()
    // A re-entered panel can observe a newer result before this HTTP request settles.
    const lastOutcome = outcomes.get(id)
    const pendingOutcome = { id: selected.id, action: selected.intent.action, outcome: 'unknown', label: selected.label, message: '请求结果正在确认；不会自动重试' }
    outcomes.set(id, pendingOutcome)
    const ownsOutcome = () => toRaw(outcomes.get(id)) === pendingOutcome
    const request = requestConfig(id, token)
    try {
      const { data } = await api.post('/api/ranch/operate', { quoteId: selected.id }, request.config)
      if (data?.ok !== true)
        throw Object.assign(new Error(data?.error || '操作未完成'), { response: { data } })
      if (!data.data || typeof data.data !== 'object')
        throw new Error('操作回执不完整，请刷新核对')
      if (!ownsOutcome())
        return false
      outcomes.set(id, data.data)
      if (generation !== token)
        return false
      result.value = data.data
      if (data.data.snapshot) {
        state.value = { ...data.data.snapshot, dailyEarnings: data.data.dailyEarnings ?? data.data.snapshot.dailyEarnings, lastOperation: data.data, sceneRecoveryRequired: data.data.sceneRecoveryRequired }
        rememberOptions(state.value)
      }
      else {
        if (state.value && data.data.dailyEarnings)
          state.value = { ...state.value, dailyEarnings: data.data.dailyEarnings }
        if (data.data.refreshRequired)
          readError.value = true
      }
      return ['confirmed', 'reconciled'].includes(data.data.outcome)
    }
    catch (e: any) {
      if (!ownsOutcome())
        return false
      const body = e?.response?.data
      if (body?.ok === false && body.operationNotSent === true && body.quoteId === selected.id && !body.sceneRecoveryRequired) {
        const unsent = { id: selected.id, outcome: 'not_sent', label: selected.label, message: body.error || '本次请求未发出' }
        outcomes.set(id, unsent)
        if (generation === token && sequence === confirmationSequence) {
          failure(e)
          result.value = unsent
          showQuote({ ...selected, notSentMessage: error.value })
        }
        return false
      }
      if (body?.ok === false && ['RANCH_QUOTE_EXPIRED', 'RANCH_STATE_CHANGED', 'RANCH_CONFIRMATION_MISSING', 'RANCH_SESSION_CHANGED'].includes(body.code)) {
        if (lastOutcome)
          outcomes.set(id, lastOutcome)
        else
          outcomes.delete(id)
        if (generation === token && sequence === confirmationSequence) {
          failure(e)
          if (!body.sceneRecoveryRequired && ['RANCH_QUOTE_EXPIRED', 'RANCH_STATE_CHANGED'].includes(body.code)) {
            quote.value = selected
            reviewNotice.value = error.value
          }
          else {
            readError.value = true
          }
        }
        return false
      }
      const action = selected.intent?.action
      const feedOperation = action === 'addGrass' || (action === 'buy' && String(selected.intent?.input?.goodsId) === '10001' && String(selected.intent?.input?.shopId) === '6')
      const message = action === 'cleanFriend' ? '程序将自动核对清理结果'
        : action === 'stealFriend' ? '程序将自动核验好友货架'
          : feedOperation ? '牧草操作状态暂未确认，程序会自动读取库存，不会重发原单' : '正在自动核对操作记录，原单不会重发'
      const uncertain = { id: selected.id, action, feedOperation, ...(action === 'stealFriend' && { stealReview: 'checking' }),
        friendGid: selected.intent?.input?.hostGid, outcome: 'unknown', label: selected.label, message }
      outcomes.set(id, uncertain)
      if (generation === token) {
        if (e?.code !== 'ERR_CANCELED')
          failure(e)
        result.value = uncertain
      }
      return false
    }
    finally {
      controllers.delete(request.controller)
    }
  }
  async function acknowledge() {
    const selected = result.value
    const operationId = selected?.id
    const id = accountId.value
    if (!selected || typeof operationId !== 'string' || !operationId || !uncertain.value || operating.value || loading.value || acknowledging.value)
      return false
    if (selected.automatic || selected.stealReview || (selected.action === 'cleanFriend' && (selected.cleanReview !== 'not_admitted' || readingCleanOperation.value)))
      return false
    const token = generation
    const request = requestConfig(id, token)
    acknowledging.value = true
    const ownsResult = () => generation === token && accountId.value === id && result.value === selected
      && result.value?.id === operationId && uncertain.value
    try {
      const { data } = await api.post('/api/ranch/acknowledge', { operationId }, request.config)
      if (!ownsResult())
        return false
      if (data?.ok !== true)
        throw Object.assign(new Error(data?.error || '请先刷新核对'), { response: { data } })
      if (data.data?.id !== operationId || !['acknowledged', 'not_sent'].includes(data.data?.outcome))
        throw new Error('核对回执未匹配当前操作，请刷新核对')
      result.value = data.data
      outcomes.set(id, data.data)
      error.value = ''
      return true
    }
    catch (e: any) {
      if (ownsResult() && e?.code !== 'ERR_CANCELED') {
        failure(e)
      }
      return false
    }
    finally {
      controllers.delete(request.controller)
      if (generation === token)
        acknowledging.value = false
    }
  }
  async function cancelPreparedQuote(id: string, quoteId: string) {
    const session = sessionKey()
    // The request stays bound to this account even if the panel changes or unmounts.
    const { data } = await api.post('/api/ranch/cancel', { quoteId }, {
      ...accountHeaders(id, () => {
        if (sessionKey() !== session)
          throw Object.assign(new Error('已取消'), { code: 'ERR_CANCELED' })
      }),
      timeout: 5000,
      // Consume auth failures here before the shared interceptor can clear a new login.
      validateStatus: (status: number) => (status >= 200 && status < 300) || status === 401 || status === 403,
    })
    if (data?.ok !== true || data.data?.cancelled !== true)
      throw Object.assign(new Error('无法取消这条牧场确认记录'), { response: { data } })
  }
  async function closeQuote() {
    const quoteId = quote.value?.id
    const id = accountId.value
    if (operating.value) {
      confirmationSequence++
      return false
    }
    if (!quoteId || !id) {
      if (preparing.value) {
        confirmationSequence++
        preparing.value = false
      }
      return false
    }
    const token = generation
    const session = sessionKey()
    const sequence = ++confirmationSequence
    const previousResult = result.value
    closingQuotes.value++
    clearQuote()
    preparing.value = false
    try {
      await cancelPreparedQuote(id, quoteId)
      return true
    }
    catch (e: any) {
      if (generation === token && sessionKey() === session && accountId.value === id && sequence === confirmationSequence
        && result.value === previousResult && !uncertain.value) {
        error.value = `牧场取消未确认：${e?.response?.data?.error || e?.message || '请求失败'}`
        errorCode.value = ''
      }
      return false
    }
    finally {
      if (generation === token)
        closingQuotes.value--
    }
  }
  return { accountId, view, shopId, state, mallGiftLabel, loading, preparing, operating, acknowledging, closingQuotes, readingCleanOperation, cleanOperationError, error, errorCode, quote, reviewNotice, result, uncertain, blocked, canRefreshBoundary, retryBoundary, automation, savingAutomation, optionState, optionShops, optionError, loadingOptions, loadOptions, loadAutomation: () => automationRequest(), saveAutomation: automationRequest, bind, cancel, refresh, refreshCleanOperation, refreshAutomaticReceipt, readFriend, reportFriendPanel, prepare, execute, acknowledge, closeQuote }
})
