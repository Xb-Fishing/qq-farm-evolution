<script setup lang="ts">
import type { MysteryShopOffer } from '@/stores/shop'
import { storeToRefs } from 'pinia'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import api from '@/api'
import ConfirmModal from '@/components/ConfirmModal.vue'
import MallGoodsCard from '@/components/shop/MallGoodsCard.vue'
import MysteryGoodsCard from '@/components/shop/MysteryGoodsCard.vue'
import PurchaseQuantityModal from '@/components/shop/PurchaseQuantityModal.vue'
import RareSeedPanel from '@/components/shop/RareSeedPanel.vue'
import ShopAccountHeader from '@/components/shop/ShopAccountHeader.vue'
import ShopTabToolbar from '@/components/shop/ShopTabToolbar.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { useAccountStore } from '@/stores/account'
import { mysteryQuote, useShopStore } from '@/stores/shop'
import { useStatusStore } from '@/stores/status'
import { useToastStore } from '@/stores/toast'
import { exactDecimal, exactText, newOperationId, purchaseMaximum } from '@/utils/commerce-quantity'

const accountStore = useAccountStore()
const shop = useShopStore()
const statusStore = useStatusStore()
const toast = useToastStore()
const route = useRoute()
const router = useRouter()
const { currentAccountId, currentAccount } = storeToRefs(accountStore)
const { status } = storeToRefs(statusStore)
const { readyAccountId, seeds, pets, decorations, mallGoods, mysteryOffer, monthCard, recharge } = storeToRefs(shop)
const rarePanel = ref<InstanceType<typeof RareSeedPanel> | null>(null)
const tab = ref<'seed' | 'rare' | 'pet' | 'decoration' | 'mall' | 'mystery'>('seed')
const zone = ref('packages')
const stockFilter = ref<'all' | 'free' | 'available'>('all')
const ascending = ref(true)
const busy = ref(false)
const mysteryPurchase = ref<{ enabled: boolean, currencies: string[] } | null>(null)
const mysteryReading = ref(false)
let settingsRead = 0
const nowSeconds = ref(Math.floor(Date.now() / 1000))
let expiryTimer: ReturnType<typeof setInterval> | undefined
const selection = ref<any>(null)
const mysteryAction = ref<{ action: 'buy' | 'abandon', account: string, offer: MysteryShopOffer } | null>(null)
let mounted = true
let generation = 0
const level = computed(() => status.value?.status?.level || 0)
const gold = computed(() => status.value?.status?.gold ?? null)
const coupon = computed(() => status.value?.status?.coupon ?? null)
const bean = computed(() => status.value?.status?.goldBean ?? shop.userGoldBean)
const diamond = computed(() => status.value?.status?.diamond ?? shop.userDiamond)
const loading = computed(() => tab.value === 'rare' ? !!rarePanel.value?.busy : shop.loading || shop.petLoading || shop.decorationLoading || shop.mallLoading || shop.mysteryLoading || shop.extraLoading)
const rows = computed<any[]>(() => tab.value === 'seed' ? [...seeds.value].sort((a, b) => ascending.value ? a.seedLevel - b.seedLevel : b.seedLevel - a.seedLevel) : tab.value === 'pet' ? pets.value : decorations.value)
const liveMall = computed(() => mallGoods.value.filter(item =>
  item.activity !== 'blackPlum' && (!item.endTime || nowSeconds.value < item.endTime)))
const inZone = computed(() => liveMall.value.filter(item => (item.zone || 'unknown') === zone.value))
const available = computed(() => inZone.value.filter(item => item.canBuy))
const free = computed(() => inZone.value.filter(item => item.isFree && item.price?.free !== false))
const filters = computed(() => [
  { key: 'all', name: '全部', count: inZone.value.length },
  { key: 'available', name: '可买可领', count: available.value.length },
  { key: 'free', name: '免费', count: free.value.length },
] as const)
const mallRows = computed(() => {
  const list = stockFilter.value === 'free' ? free.value : stockFilter.value === 'available' ? available.value : inZone.value
  const order = (row: any) => row.canBuy ? row.isFree ? 0 : 1 : row.isFree ? 2 : 3
  return [...list].sort((a, b) => order(a) - order(b))
})
const error = computed(() => tab.value === 'rare' ? '' : tab.value === 'seed' ? shop.error : tab.value === 'pet' ? shop.petError : tab.value === 'decoration' ? shop.decorationError : tab.value === 'mall' ? ['monthcard', 'recharge'].includes(zone.value) ? shop.extraError : shop.mallError : shop.mysteryError)
const zones = computed(() => [
  ...(liveMall.value.some(row => row.zone === 'featured') ? [{ key: 'featured', title: '特惠（限时）' }] : []),
  ...(liveMall.value.some(row => row.zone === 'packages') ? [{ key: 'packages', title: '礼包' }] : []),
  ...(liveMall.value.some(row => !row.zone) ? [{ key: 'unknown', title: '其他商品' }] : []),
  { key: 'monthcard', title: '月卡' },
  { key: 'recharge', title: '充值' },
])
watch(zones, (entries) => {
  if (!entries.some(entry => entry.key === zone.value))
    zone.value = entries.find(entry => !['monthcard', 'recharge'].includes(entry.key))?.key || 'packages'
}, { immediate: true })
function unavailable(item: any) {
  if (item.isSoldOut || (item.limitCount > 0 && item.boughtNum >= item.limitCount))
    return '本期已售罄'
  if (item.requiredLevel > level.value)
    return `达到 ${item.requiredLevel} 级后解锁`
  if (item.unlocked === false)
    return '尚未解锁'
  if (!item.quoteKnown)
    return '报价不完整，请刷新商品'
  const unit = exactDecimal(item.priceDec ?? item.price)
  const funds = exactDecimal(balanceFor(item))
  if (!unit || !funds)
    return '请刷新当前余额和报价'
  if (BigInt(unit) > BigInt(funds))
    return `还差 ${exactText(BigInt(unit) - BigInt(funds))} ${item.currencyId === 1005 ? '金豆豆' : '金币'}`
  return '本期已无剩余额度'
}
function invalidate() {
  generation++
  selection.value = null
  mysteryAction.value = null
}
function balanceFor(item: any, mall = false) {
  if (mall)
    return item.balanceKnown ? item.currencyBalance : null
  return item.currencyId === 1005 ? bean.value : gold.value
}
function maximum(item: any, mall = false) {
  if (!mall && (item.requiredLevel || 0) > level.value)
    return '0'
  return purchaseMaximum(item, balanceFor(item, mall), mall)
}
function choose(item: any, mall = false) {
  if (!readyAccountId.value || busy.value || (mall && (shop.mallLoading || shop.mallError)) || maximum(item, mall) === '0')
    return
  selection.value = { item: JSON.parse(JSON.stringify(item)), mall, account: String(currentAccountId.value), generation, operationId: newOperationId(), max: maximum(item, mall), balance: balanceFor(item, mall) }
}
let catalogLoaded = false
function loadCatalog() {
  if (readyAccountId.value && tab.value !== 'rare' && !catalogLoaded) {
    catalogLoaded = true
    void shop.refreshAll(readyAccountId.value, { initial: true })
  }
}
async function refresh() {
  invalidate()
  const account = String(currentAccountId.value || '')
  if (!account)
    return
  if (!readyAccountId.value && !(tab.value === 'mall' && zone.value === 'recharge')) {
    await statusStore.fetchStatus(account)
    return
  }
  if (tab.value === 'rare') {
    await rarePanel.value?.refresh()
    return
  }
  if (tab.value === 'mall' && ['monthcard', 'recharge'].includes(zone.value))
    await shop.fetchMallExtra(account, zone.value as 'monthcard' | 'recharge')
  else
    await Promise.all([shop.refreshAll(account), statusStore.fetchStatus(account)])
}
async function refreshSettings() {
  const request = ++settingsRead
  const account = String(currentAccountId.value || '')
  const active = () => mounted && request === settingsRead && account === String(currentAccountId.value)
  mysteryPurchase.value = null
  mysteryReading.value = !!account && tab.value === 'mystery'
  if (!mysteryReading.value)
    return
  try {
    const { data } = await api.get('/api/settings', { headers: { 'x-account-id': account }, errorFeedback: 'consumer' })
    const rules = data?.data?.automation
    if (active() && data?.ok === true && typeof rules?.mystery_shop_auto_buy === 'boolean') {
      const currencies: string[] = []
      if (rules.mystery_shop_allow_gold === true)
        currencies.push('金币')
      if (rules.mystery_shop_allow_coupon === true)
        currencies.push('点券')
      if (rules.mystery_shop_allow_gold_bean === true)
        currencies.push('金豆豆')
      mysteryPurchase.value = { enabled: rules.mystery_shop_auto_buy, currencies }
    }
  }
  catch {
    // 读取失败时保留重新读取入口，不能把其他账号的授权显示到这里。
  }
  finally {
    if (active())
      mysteryReading.value = false
  }
}

function refreshCurrentTab() {
  void refreshSettings()
  void refresh()
}

async function confirmQuantity(count: string) {
  const saved = selection.value
  if (!saved || busy.value || !mounted || saved.generation !== generation || saved.account !== String(currentAccountId.value))
    return
  busy.value = true
  try {
    const item = saved.item
    const request = { goodsId: saved.mall ? item.goodsId : item.goodsIdDec || item.id, count, quoteFingerprint: item.quoteFingerprint, operationId: saved.operationId, shopKind: item.shopKind }
    const result = saved.mall ? await shop.buyMallGoods(saved.account, request) : await shop.buyGoods(saved.account, request)
    if (!mounted || saved.account !== String(currentAccountId.value) || saved.generation !== generation)
      return
    selection.value = null
    if (result?.ok === true) {
      toast.success(result.data?.replayed ? '该操作已确认完成' : `${item.isFree ? '已领取' : '已购买'} ${item.name} × ${count} 份`)
      // A refresh failure cannot undo a confirmed write or repeat it.
      await Promise.allSettled([saved.mall ? shop.fetchMall(saved.account) : shop.refreshAll(saved.account), statusStore.fetchStatus(saved.account)])
    }
    else {
      toast.error(result?.error || '交易未确认，请刷新后核对，不会自动重试')
      if (saved.mall)
        await shop.fetchMall(saved.account)
    }
  }
  catch (error: any) {
    if (mounted && saved.account === String(currentAccountId.value) && saved.generation === generation) {
      selection.value = null
      toast.error(error.response?.data?.error || error.message || '交易结果未确认，请在游戏内核对')
      if (saved.mall)
        await shop.fetchMall(saved.account)
    }
  }
  finally {
    busy.value = false
  }
}
function currentMysteryOffer(now: number) {
  const offer = mysteryOffer.value
  if (!mounted || tab.value !== 'mystery' || !readyAccountId.value || readyAccountId.value !== shop.mysteryOfferAccountId
    || shop.mysteryLoading || shop.mysteryError || offer?.active !== true || offer.purchased !== false
    || ![offer.npcId, offer.itemId, offer.itemCount, offer.currencyId].every(n => Number.isSafeInteger(n) && n > 0)
    || !Object.values(mysteryQuote(offer)).every(n => Number.isSafeInteger(n) && n >= 0)
    || !offer.itemName || !offer.currencyName || offer.startTime > now || (offer.endTime && offer.endTime <= now)) {
    return null
  }
  return offer
}
const availableMysteryOffer = computed(() => currentMysteryOffer(nowSeconds.value))
watch(availableMysteryOffer, () => {
  // 提交前撤销旧确认。已发出的操作按原报价核对回执，断线及切号由 invalidate 取消。
  if (!busy.value)
    mysteryAction.value = null
}, { deep: true, flush: 'sync' })

function chooseMystery(action: 'buy' | 'abandon', offer: MysteryShopOffer) {
  if (busy.value || mysteryAction.value || offer !== currentMysteryOffer(Date.now() / 1000))
    return
  mysteryAction.value = { action, account: readyAccountId.value, offer: { ...offer } }
}

async function confirmMystery() {
  const saved = mysteryAction.value
  if (!saved || busy.value)
    return
  const { action, account, offer } = saved
  const current = currentMysteryOffer(Date.now() / 1000)
  if (!current || account !== readyAccountId.value || JSON.stringify(mysteryQuote(current)) !== JSON.stringify(mysteryQuote(offer))) {
    mysteryAction.value = null
    return
  }
  const seq = generation
  const active = () => mounted && seq === generation && account === readyAccountId.value && saved === mysteryAction.value
  busy.value = true
  try {
    const result = await shop.submitMysteryAction(account, action, offer)
    if (!active())
      return
    mysteryAction.value = null
    const receipt = result?.data
    const confirmed = action === 'buy'
      ? receipt?.purchased === true && receipt.reward?.itemId === offer.itemId && receipt.reward?.count === offer.itemCount
      : receipt?.abandoned === true
    if (result?.ok === true && confirmed) {
      toast.success(action === 'buy' ? `已确认购买 ${offer.itemName} × ${offer.itemCount}，${exactText(offer.price)} ${offer.currencyName}` : `已请离出售${offer.itemName}的神秘商人`)
      await shop.fetchMysteryShop(account)
    }
    else {
      const message = result?.error || '操作回执未确认，请在游戏内核对后刷新'
      if (current === mysteryOffer.value && !shop.mysteryLoading)
        shop.mysteryError = message
      toast.error(`${offer.itemName}：${message}`)
    }
  }
  catch (error: any) {
    if (active()) {
      mysteryAction.value = null
      const message = error.response?.data?.error || '操作未确认，请在游戏内核对后刷新'
      if (current === mysteryOffer.value && !shop.mysteryLoading)
        shop.mysteryError = message
      toast.error(`${offer.itemName}：${message}`)
    }
  }
  finally {
    busy.value = false
  }
}
watch([currentAccountId, tab], refreshSettings)
watch([tab, zone], () => {
  invalidate()
  stockFilter.value = 'all'
  loadCatalog()
  if (tab.value === 'mall' && currentAccountId.value && (zone.value === 'recharge' || (zone.value === 'monthcard' && readyAccountId.value)))
    void shop.fetchMallExtra(String(currentAccountId.value), zone.value)
})
watch(() => [shop.seeds, shop.pets, shop.decorations, shop.mallGoods], () => {
  if (!busy.value)
    selection.value = null
})
watch(currentAccountId, () => {
  invalidate()
  stockFilter.value = 'all'
  zone.value = 'packages'
}, { flush: 'sync' })
watch(readyAccountId, (account) => {
  invalidate()
  catalogLoaded = false
  loadCatalog()
  if (account && tab.value === 'mall' && ['monthcard', 'recharge'].includes(zone.value))
    void shop.fetchMallExtra(account, zone.value as 'monthcard' | 'recharge')
}, { flush: 'sync' })
watch(() => route.query.tab, (value) => {
  if (['seed', 'rare', 'pet', 'decoration', 'mall', 'mystery'].includes(String(value)))
    tab.value = value as typeof tab.value
})
onMounted(() => {
  expiryTimer = setInterval(() => {
    nowSeconds.value = Math.floor(Date.now() / 1000)
    if (selection.value?.item.endTime && nowSeconds.value >= selection.value.item.endTime)
      invalidate()
  }, 1000)
  if (['seed', 'rare', 'pet', 'decoration', 'mall', 'mystery'].includes(String(route.query.tab)))
    tab.value = route.query.tab as typeof tab.value
  loadCatalog()
})
onBeforeUnmount(() => {
  if (expiryTimer)
    clearInterval(expiryTimer)
  mounted = false
  invalidate()
  // 仅取消页面目录读取，神秘商人报价仍由全局横幅使用。
  shop.clearCatalog()
})
</script>

<template>
  <section aria-label="商城" class="space-y-4">
    <div class="rounded-xl bg-white p-4 text-gray-900 shadow-sm space-y-5 dark:bg-gray-800 dark:text-gray-100">
      <ShopAccountHeader v-if="readyAccountId" :account-name="currentAccount?.name" :level="level" :gold="Number(gold || 0)" :coupon="Number(coupon || 0)" :diamond="diamond == null ? null : Number(diamond)" :gold-bean="Number(bean || 0)" />
      <ShopTabToolbar v-model:tab="tab" :ascending="ascending" :loading="loading" :disabled="!currentAccountId || busy" @toggle-ascending="ascending = !ascending" @refresh="refreshCurrentTab" />
      <p v-if="!currentAccountId" class="py-6 text-center">
        请先选择账号。
      </p>
      <template v-else>
        <p v-if="!readyAccountId" role="status" class="py-4 text-center">
          {{ currentAccount?.running ? '等待当前账号连接，连上后自动读取商品。' : '请先启动当前账号，连接后自动读取商品。' }}
        </p>
        <p v-if="error" role="alert" class="break-words rounded-lg bg-red-50 p-3 text-red-700 dark:bg-red-900/30 dark:text-red-200">
          {{ error }}<span v-if="tab !== 'mall'">；可刷新，保留上次可用数据。</span>
        </p>
        <p v-if="loading && tab !== 'rare'" role="status" class="text-sm text-gray-500 dark:text-gray-300">
          正在读取商品状态…
        </p>
        <RareSeedPanel v-if="tab === 'rare'" :key="String(currentAccountId)" ref="rarePanel" :account-id="String(currentAccountId)" />
        <template v-else-if="tab === 'mall'">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <nav aria-label="商城分类" class="flex flex-wrap gap-2">
              <BaseButton v-for="entry in zones" :key="entry.key" :variant="zone === entry.key ? 'primary' : 'outline'" :aria-pressed="zone === entry.key" @click="zone = entry.key">
                {{ entry.title }}
              </BaseButton>
            </nav>
            <div v-if="inZone.length" role="group" aria-label="筛选商品" class="min-w-0 w-full flex flex-wrap gap-1 rounded-xl bg-gray-100 p-1 sm:w-auto dark:bg-gray-900">
              <button
                v-for="filter in filters" :key="filter.key" type="button" :aria-pressed="stockFilter === filter.key"
                class="min-h-10 flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-sm"
                :class="stockFilter === filter.key ? 'bg-white text-emerald-800 font-semibold shadow-sm dark:bg-gray-700 dark:text-emerald-300' : 'text-gray-600 dark:text-gray-300'"
                @click="stockFilter = filter.key"
              >
                {{ filter.name }} <span class="text-xs tabular-nums">{{ filter.count }}</span>
              </button>
            </div>
          </div>
          <template v-if="zone === 'monthcard'">
            <p class="text-sm">
              月卡购买需在游戏内打开「月卡商店」完成支付；此处只读取现有月卡信息。
            </p>
            <p v-if="monthCard && !monthCard.cards.length">
              当前未取得月卡条目；持有与到期状态以游戏内展示为准。
            </p>
            <article v-for="card in monthCard?.cards || []" :key="card.goodsId" class="border border-gray-200 rounded-lg p-4 space-y-2 dark:border-gray-600">
              <h3 class="font-semibold">
                月卡条目 {{ card.goodsId }}
              </h3>
              <p>{{ card.canClaim ? '上次读取时奖励可领取' : '上次读取时奖励不可领取' }}</p>
              <p>奖励：{{ card.reward.summary }}；持有期限以游戏内为准。</p>
            </article>
          </template>
          <template v-else-if="zone === 'recharge'">
            <p class="text-sm">
              请在 QQ 农场内打开「充值商店」，选择档位后按官方页面支付。首充资格以游戏内状态为准。
            </p>
            <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <article v-for="tier in recharge?.tiers || []" :key="tier.id" class="border border-gray-200 rounded-lg p-4 space-y-2 dark:border-gray-600">
                <h3 class="font-semibold">
                  ¥{{ tier.priceYuan }}
                </h3><p>{{ exactText(tier.gainDiamond) }} 钻石</p>
                <p class="text-sm text-gray-500 dark:text-gray-300">
                  符合首充条件时另赠 {{ exactText(tier.firstChargeBonusDiamond) }} 钻石，资格以游戏内为准
                </p>
              </article>
            </div>
            <p v-for="note in recharge?.notes || []" :key="String(note)" class="break-words text-sm">
              {{ note }}
            </p>
          </template>
          <template v-else-if="readyAccountId">
            <p v-if="!loading && !error && !mallRows.length" role="status" class="py-5 text-center text-sm text-gray-600 dark:text-gray-300">
              {{ inZone.length ? '没有符合筛选条件的商品' : '当前暂无上架商品' }}
            </p>
            <div class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,238px),1fr))] gap-3">
              <MallGoodsCard v-for="item in mallRows" :key="item.goodsId" :item="item" :disabled="busy || shop.mallLoading || !!shop.mallError" @buy="choose($event, true)" />
            </div>
          </template>
        </template>
        <template v-else-if="tab === 'mystery'">
          <div class="auto-surface">
            <div class="auto-block auto-row">
              <div role="status">
                <h3 class="auto-title">
                  神秘商人自动购买
                </h3>
                <p v-if="mysteryReading" class="auto-muted">
                  正在读取购买设置…
                </p>
                <template v-else-if="mysteryPurchase">
                  <p v-if="!mysteryPurchase.enabled" class="auto-muted">
                    未开启
                  </p>
                  <p v-else-if="mysteryPurchase.currencies.length" class="auto-muted">
                    已开启 · 允许使用{{ mysteryPurchase.currencies.join('、') }}
                  </p>
                  <p v-else class="auto-muted">
                    已开启 · 未选货币，不会自动购买
                  </p>
                </template>
                <p v-else-if="!currentAccountId" class="auto-muted">
                  请先选择账号
                </p>
                <button v-else class="auto-button mt-2" type="button" @click="refreshSettings">
                  读取失败，点击重试
                </button>
              </div>
              <button class="auto-button" type="button" :disabled="!currentAccountId" @click="router.push({ path: '/settings', query: { tab: 'automation', section: 'supply' } })">
                前往设置
                <span aria-hidden="true" class="i-carbon-arrow-right" />
              </button>
            </div>
          </div>
          <p v-if="readyAccountId && !shop.mysteryLoading && !shop.mysteryError && !availableMysteryOffer">
            神秘商人暂未出现。
          </p>
          <MysteryGoodsCard v-else-if="availableMysteryOffer" :offer="availableMysteryOffer" :balance="Number(availableMysteryOffer.currencyId === 1002 ? coupon || 0 : availableMysteryOffer.currencyId === 1005 ? bean : gold || 0)" :loading="busy" @buy="chooseMystery('buy', $event)" @abandon="chooseMystery('abandon', $event)" />
        </template>
        <template v-else-if="readyAccountId">
          <p v-if="!loading && !rows.length">
            当前没有商品，请刷新后查看。
          </p>
          <div class="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3 max-[360px]:grid-cols-1">
            <article v-for="item in rows" :key="item.id" class="min-w-0 flex flex-col gap-3 border border-gray-200 rounded-xl p-4 dark:border-gray-600">
              <img v-if="item.image" :src="item.image" :alt="item.name" class="mx-auto h-14 w-14 object-contain">
              <h3 class="break-words font-semibold">
                {{ item.name }}
              </h3>
              <p class="text-sm">
                {{ exactText(item.priceDec ?? item.price) }} {{ item.currencyId === 1005 ? '金豆豆' : '金币' }} / 份
              </p>
              <p class="text-sm">
                每份 {{ exactText(item.itemCountDec ?? item.itemCount) }} 件 · 剩余可买 {{ exactText(maximum(item)) }} 份
              </p>
              <p v-if="item.requiredLevel" class="text-sm">
                需要 {{ item.requiredLevel }} 级
              </p>
              <p v-if="item.seasons" class="text-sm">
                {{ item.seasons }} 季 · 每季收益 {{ exactText(item.incomePerSeason) }} 金币 · 经验 {{ exactText(item.expPerSeason) }}
              </p>
              <p v-if="item.desc || item.effectDesc" class="break-words text-sm text-gray-500 dark:text-gray-300">
                {{ item.desc || item.effectDesc }}
              </p>
              <p v-if="maximum(item) === '0'" class="text-sm text-red-600 dark:text-red-300">
                {{ unavailable(item) }}
              </p>
              <BaseButton class="mt-auto min-h-11" variant="primary" :disabled="busy || maximum(item) === '0'" @click="choose(item)">
                选择购买数量
              </BaseButton>
            </article>
          </div>
        </template>
      </template>
    </div>
    <PurchaseQuantityModal :contents="selection?.mall ? selection.item.items : undefined" :ad-gift="selection?.item.channel === 'ad'" :show="!!selection" :item-name="selection?.item.name || ''" :unit-price="(selection?.item.isFree ? 0 : selection?.mall ? selection?.item.price.amountDec : selection?.item.priceDec) ?? null" :currency-label="selection?.mall ? selection?.item.currencyName || '' : selection?.item.currencyId === 1005 ? '金豆豆' : '金币'" :balance="selection?.balance" :max-quantity="selection?.max || '0'" :item-count="selection?.mall ? selection?.item.items.reduce((sum: bigint, item: any) => sum + BigInt(item.countDec), 0n).toString() : selection?.item.itemCountDec || '1'" :loading="busy" :is-free="!!selection?.item.isFree" @confirm="confirmQuantity" @close="!busy && (selection = null)" @cancel="!busy && (selection = null)" />
    <ConfirmModal :show="!!mysteryAction" :title="mysteryAction?.action === 'buy' ? '确认购买神秘商品' : '请离神秘商人'" :message="mysteryAction?.action === 'buy' ? `购买 ${mysteryAction.offer.itemName} × ${mysteryAction.offer.itemCount}，总消耗 ${exactText(mysteryAction.offer.price)} ${mysteryAction.offer.currencyName}，完成后商人离开。` : `确定请离出售${mysteryAction?.offer.itemName}的神秘商人？`" :loading="busy" @confirm="confirmMystery" @close="!busy && (mysteryAction = null)" @cancel="!busy && (mysteryAction = null)" />
  </section>
</template>
