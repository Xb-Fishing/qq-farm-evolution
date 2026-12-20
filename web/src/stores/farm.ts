import { defineStore } from 'pinia'
import { ref } from 'vue'
import api, { getPanelReadDeferral } from '@/api'
import { useAccountStore } from '@/stores/account'

export interface Land {
  batchFertilize?: boolean
  id: number
  plantName?: string
  phaseName?: string
  phase?: number
  imagePhase?: number
  seedImage?: string
  plantImage?: string
  status: string
  matureInSec: number
  matureAtSec?: number
  localMaturityMs?: number
  phaseStartTime?: number
  phaseEndTime?: number
  needWater?: boolean
  needWeed?: boolean
  needBug?: boolean
  [key: string]: any
}

export const useFarmStore = defineStore('farm', () => {
  const lands = ref<Land[]>([])
  const seeds = ref<any[]>([])
  const summary = ref<any>({})
  const loading = ref(false)
  const harvestUpdatedAt = ref(0)
  let landsReadSequence = 0
  let seedsReadSequence = 0
  const dogSkillGiftPendingCount = ref(0)
  const dogSkillGiftLoading = ref(false)
  const dogSkillGiftError = ref('')

  function clearFarmData() {
    ++landsReadSequence
    ++seedsReadSequence
    loading.value = false
    lands.value = []
    seeds.value = []
    summary.value = {}
    harvestUpdatedAt.value = 0
    dogSkillGiftPendingCount.value = 0
    dogSkillGiftError.value = ''
  }

  function isCurrentAccount(accountId: string) {
    const accountStore = useAccountStore()
    const currentId = String((accountStore.currentAccountId as { value?: string })?.value ?? accountStore.currentAccountId ?? '')
    return currentId === String(accountId)
  }

  async function fetchLands(accountId: string, errorFeedback: 'global' | 'consumer' = 'global', cachedOnly = false) {
    if (!accountId || (cachedOnly && loading.value))
      return false
    const requestedId = String(accountId)
    const sequence = ++landsReadSequence
    loading.value = true
    try {
      const { data } = await api.get('/api/lands', {
        ...(cachedOnly ? { params: { cachedOnly: '1' } } : {}),
        errorFeedback,
        headers: { 'x-account-id': accountId },
      })
      if (sequence !== landsReadSequence || !isCurrentAccount(requestedId))
        return false
      if (data?.ok && Array.isArray(data.data?.lands)) {
        // Pair the absolute game deadline with the clock on this response,
        // even if the underlying land snapshot is almost a minute old.
        const server = data.data.serverTimeSec
        const received = Date.now()
        lands.value = data.data.lands.map((land: Land) => {
          const due = Number(land.matureAtSec)
          if (land.status !== 'growing' || !Number.isSafeInteger(server) || server <= 0 || !Number.isSafeInteger(due) || due <= 0)
            return land
          return { ...land, matureInSec: Math.max(0, due - server), localMaturityMs: received + (due - server) * 1000 }
        })
        summary.value = data.data.summary || {}
        const at = data.data.harvestUpdatedAt
        if (Number.isSafeInteger(at) && at > harvestUpdatedAt.value)
          harvestUpdatedAt.value = at
        return true
      }
      return false
    }
    catch (error) {
      if (getPanelReadDeferral(error))
        return false
      throw error
    }
    finally {
      if (sequence === landsReadSequence && isCurrentAccount(requestedId))
        loading.value = false
    }
  }

  async function fetchSeeds(accountId: string) {
    if (!accountId)
      return
    const requestedId = String(accountId)
    const sequence = ++seedsReadSequence
    const { data } = await api.get('/api/seeds', {
      headers: { 'x-account-id': accountId },
    })
    if (sequence !== seedsReadSequence || !isCurrentAccount(requestedId))
      return
    if (data?.ok && Array.isArray(data.data))
      seeds.value = data.data
  }

  async function fetchDogSkillGiftStatus(accountId: string) {
    if (!accountId)
      return
    dogSkillGiftLoading.value = true
    dogSkillGiftError.value = ''
    try {
      const { data } = await api.get('/api/dog/skill-gifts', {
        headers: { 'x-account-id': accountId },
      })
      if (isCurrentAccount(accountId) && data?.ok)
        dogSkillGiftPendingCount.value = Math.max(0, Number(data.data?.pendingCount) || 0)
    }
    catch (error: any) {
      if (isCurrentAccount(accountId))
        dogSkillGiftError.value = String(error?.response?.data?.error || error?.message || '礼包状态读取失败')
    }
    finally {
      dogSkillGiftLoading.value = false
    }
  }

  async function claimDogSkillGifts(accountId: string) {
    if (!accountId)
      return null
    dogSkillGiftLoading.value = true
    dogSkillGiftError.value = ''
    try {
      const { data } = await api.post('/api/dog/skill-gifts/claim', {}, {
        headers: { 'x-account-id': accountId },
      })
      if (!data?.ok)
        throw new Error(data?.error || '礼包拾取失败')
      if (isCurrentAccount(accountId))
        dogSkillGiftPendingCount.value = Math.max(0, Number(data.data?.pending) || 0)
      return data.data
    }
    catch (error: any) {
      if (isCurrentAccount(accountId))
        dogSkillGiftError.value = String(error?.response?.data?.error || error?.message || '礼包拾取失败')
      return null
    }
    finally {
      dogSkillGiftLoading.value = false
    }
  }

  async function operate(accountId: string, opType: string) {
    if (!accountId)
      return
    await api.post('/api/farm/operate', { opType }, {
      headers: { 'x-account-id': accountId },
    })
    await fetchLands(accountId)
  }

  async function fertilizeLand(accountId: string, landId: number) {
    if (!accountId)
      return
    const { data } = await api.post('/api/land/fertilize', { landId }, {
      headers: { 'x-account-id': accountId },
    })
    await fetchLands(accountId)
    return data
  }

  async function removePlant(accountId: string, landId: number) {
    if (!accountId)
      return
    const { data } = await api.post('/api/land/remove', { landId }, {
      headers: { 'x-account-id': accountId },
    })
    await fetchLands(accountId)
    return data
  }

  async function removeAllPlants(accountId: string) {
    if (!accountId)
      return
    const { data } = await api.post('/api/land/remove-all', {}, {
      headers: { 'x-account-id': accountId },
    })
    await fetchLands(accountId)
    return data
  }

  return {
    lands,
    summary,
    seeds,
    harvestUpdatedAt,
    loading,
    dogSkillGiftPendingCount,
    dogSkillGiftLoading,
    dogSkillGiftError,
    clearFarmData,
    fetchLands,
    fetchSeeds,
    fetchDogSkillGiftStatus,
    claimDogSkillGifts,
    operate,
    fertilizeLand,
    removePlant,
    removeAllPlants,
  }
})
