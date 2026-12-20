<script setup lang="ts">
import { computed } from 'vue'
import { formatCouponAmount, formatGoldAmount, formatGoldBeanAmount } from '@/utils/number-format'

interface Balances {
  gold?: number
  coupon?: number
  diamond?: number | null
  goldBean?: number
}
interface InventoryItem { id: number | string, count?: number, hoursText?: string }

const props = defineProps<{
  balances?: Balances
  goldGained?: number
  couponGained?: number
  items: InventoryItem[]
  ready: boolean
  inventoryError?: string
}>()

function resource(label: string, icon: string, tone: string, value: number | null | undefined, format: (n: number) => string, gain = 0) {
  const known = value != null && Number.isFinite(Number(value))
  return {
    label,
    icon,
    tone,
    value: known ? format(value) : '—',
    full: known ? String(value) : '',
    change: known && gain ? (gain > 0 ? '+' : '') + format(gain) : '',
    negative: gain < 0,
  }
}

const wallet = computed(() => [
  resource('金币', 'i-fas-coins', 'gold', props.balances?.gold, formatGoldAmount, props.goldGained),
  resource('点券', 'i-carbon-ticket', 'ticket', props.balances?.coupon, formatCouponAmount, props.couponGained),
  resource('钻石', 'i-fas-gem', 'diamond', props.balances?.diamond, formatCouponAmount),
  resource('金豆', 'i-fas-seedling', 'bean', props.balances?.goldBean, formatGoldBeanAmount),
])

const supplies = computed(() => {
  const items = new Map(props.items.map(row => [Number(row.id), row]))
  function amount(id: number) {
    if (!props.ready)
      return '—'
    const item = items.get(id)
    if (id === 1011 || id === 1012)
      return item?.hoursText?.replace('小时', 'h') || `${(Number(item?.count || 0) / 3600).toFixed(1)}h`
    return Number(item?.count || 0).toLocaleString('zh-CN')
  }
  return [
    { label: '普通化肥', value: amount(1011) },
    { label: '有机化肥', value: amount(1012) },
    { label: '普通收藏点', value: amount(3001) },
    { label: '典藏收藏点', value: amount(3002) },
  ]
})
</script>

<template>
  <section class="balances ui-card" aria-label="资产与库存">
    <dl class="wallet">
      <div v-for="item in wallet" :key="item.label" class="balance">
        <dt><span class="asset-icon" :class="item.tone"><span :class="item.icon" /></span>{{ item.label }}</dt>
        <dd>
          <strong :title="item.full">{{ item.value }}</strong>
          <span v-if="item.change" class="delta" :class="{ negative: item.negative }" title="本次运行变化">{{ item.change }}</span>
        </dd>
      </div>
    </dl>
    <dl class="supplies">
      <div v-for="item in supplies" :key="item.label">
        <dt>{{ item.label }}</dt>
        <dd>{{ item.value }}</dd>
      </div>
    </dl>
    <p v-if="inventoryError" class="mt-2 text-xs text-amber-700 dark:text-amber-300" role="status">
      {{ inventoryError }}
    </p>
  </section>
</template>

<style scoped>
.balances {
  container-type: inline-size;
  padding: 1.15rem 1.25rem 0.95rem;
  border-radius: 1.1rem;
  font-variant-numeric: tabular-nums;
}
.wallet,
.supplies {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.8rem 1rem;
  overflow-wrap: anywhere;
}
.balance {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  flex-wrap: wrap;
  min-width: 0;
}
dt,
dd {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.25rem 0.5rem;
}
dt {
  font-size: 0.8rem;
  color: var(--muted-text);
  font-weight: 500;
}
dd {
  min-width: 0;
}
.asset-icon {
  width: 2rem;
  height: 2rem;
  border-radius: 0.72rem;
  display: grid;
  place-items: center;
  font-size: 1.1rem;
}
.gold {
  color: #a4640c;
  background: #fff2cf;
}
.ticket {
  color: #157251;
  background: #dbf6eb;
}
.diamond {
  color: #1a73ab;
  background: #dbf2fc;
}
.bean {
  color: #946122;
  background: #ffedd8;
}
.dark .asset-icon {
  background: var(--surface-3);
}
.dark .gold,
.dark .bean {
  color: #ffd68a;
}
.dark .ticket {
  color: #91e8c7;
}
.dark .diamond {
  color: #8fd7ff;
}
strong {
  font-size: clamp(1.1rem, 2cqi, 1.4rem);
  font-weight: 700;
  letter-spacing: -0.03em;
  line-height: 1.25;
}
.delta {
  font-size: 0.75rem;
  color: #157251;
}
.delta.negative {
  color: #b14238;
}
.dark .delta {
  color: #91e8c7;
}
.dark .delta.negative {
  color: #ffada1;
}
.supplies {
  padding-top: 0.85rem;
  margin-top: 0.9rem;
  border-top: 1px solid var(--surface-border);
}
.supplies div {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 0.25rem 0.65rem;
}
.supplies dd {
  font-size: 0.86rem;
  font-weight: 650;
}
@container (max-width: 72rem) {
  .balance {
    display: grid;
    align-content: start;
    gap: 0.25rem;
  }
  .asset-icon {
    width: 1.6rem;
    height: 1.6rem;
    font-size: 0.9rem;
    border-radius: 0.55rem;
  }
}
@container (max-width: 36rem) {
  .wallet,
  .supplies {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.7rem 1rem;
  }
  .wallet dd {
    align-items: baseline;
    gap: 0.15rem 0.4rem;
  }
  .supplies {
    gap: 0.45rem 1rem;
  }
  .supplies dt {
    font-size: 0.75rem;
  }
}
</style>
