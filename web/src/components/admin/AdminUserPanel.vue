<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import { useToastStore } from '@/stores/toast'

interface AdminUser {
  username: string
  role: string
  status?: 'active' | 'pending' | 'rejected' | 'disabled'
  expiresAt?: number | null
  createdAt?: number | null
  inviteCode?: string | null
  accountLimit?: number
}

interface InviteCode {
  code: string
  description?: string
  maxUses: number
  usedCount: number
  usedBy?: string[]
  expiresAt?: number | null
  createdAt?: number
}

const toast = useToastStore()
const users = ref<AdminUser[]>([])
const invites = ref<InviteCode[]>([])
const loading = ref(false)
const inviteDescription = ref('')
const inviteMaxUses = ref(1)
const inviteExpiresInDays = ref(7)

const expiryOptions = [
  { value: '30d', label: '30天' },
  { value: '60d', label: '60天' },
  { value: '90d', label: '90天' },
  { value: 'half-year', label: '半年' },
  { value: '1y', label: '一年' },
  { value: 'permanent', label: '永久' },
]

const pendingUsers = computed(() => users.value.filter(user => user.status === 'pending'))
const memberUsers = computed(() => users.value.filter(user => user.role === 'user' && user.status !== 'pending'))

function formatDate(timestamp: number | null | undefined) {
  if (!timestamp)
    return '永久'
  return new Date(timestamp).toLocaleString('zh-CN')
}

function statusLabel(user: AdminUser) {
  if (user.role === 'admin' || user.role === 'super_admin')
    return '管理员'
  if (user.status === 'pending')
    return '待审核'
  if (user.status === 'rejected')
    return '已驳回'
  if (user.status === 'disabled')
    return '已禁用'
  if (user.expiresAt && user.expiresAt <= Date.now())
    return '已过期'
  return '正常'
}

async function fetchUsers() {
  loading.value = true
  try {
    const res = await api.get('/api/admin/users')
    if (res.data.ok)
      users.value = res.data.data || []
    else
      toast.error(res.data.error || '读取用户列表失败')
  }
  catch (error: any) {
    toast.error(error.response?.data?.error || '读取用户列表失败')
  }
  finally {
    loading.value = false
  }
}

async function fetchInvites() {
  try {
    const res = await api.get('/api/admin/invite-codes')
    if (res.data.ok)
      invites.value = res.data.data || []
  }
  catch (error: any) {
    toast.error(error.response?.data?.error || '读取邀请码失败')
  }
}

async function refresh() {
  await Promise.all([fetchUsers(), fetchInvites()])
}

async function approveUser(user: AdminUser) {
  try {
    const res = await api.post(`/api/admin/users/${encodeURIComponent(user.username)}/approve`)
    if (res.data.ok) {
      toast.success(`已通过 ${user.username} 的注册申请`)
      await fetchUsers()
    }
    else {
      toast.error(res.data.error || '审核失败')
    }
  }
  catch (error: any) {
    toast.error(error.response?.data?.error || '审核失败')
  }
}

async function rejectUser(user: AdminUser) {
  try {
    const res = await api.post(`/api/admin/users/${encodeURIComponent(user.username)}/reject`)
    if (res.data.ok) {
      toast.success(`已驳回 ${user.username} 的注册申请`)
      await fetchUsers()
    }
    else {
      toast.error(res.data.error || '驳回失败')
    }
  }
  catch (error: any) {
    toast.error(error.response?.data?.error || '驳回失败')
  }
}

async function setExpiry(user: AdminUser, option: string) {
  try {
    const res = await api.post(`/api/admin/users/${encodeURIComponent(user.username)}/expiry`, { option })
    if (res.data.ok) {
      toast.success(`已设置 ${user.username} 的到期时间`)
      await fetchUsers()
    }
    else {
      toast.error(res.data.error || '设置到期时间失败')
    }
  }
  catch (error: any) {
    toast.error(error.response?.data?.error || '设置到期时间失败')
  }
}

async function createInvite() {
  try {
    const res = await api.post('/api/admin/invite-codes', {
      description: inviteDescription.value,
      maxUses: inviteMaxUses.value,
      expiresInDays: inviteExpiresInDays.value,
    })
    if (res.data.ok) {
      toast.success(`已生成邀请码 ${res.data.data?.code || ''}`)
      inviteDescription.value = ''
      await fetchInvites()
    }
    else {
      toast.error(res.data.error || '生成邀请码失败')
    }
  }
  catch (error: any) {
    toast.error(error.response?.data?.error || '生成邀请码失败')
  }
}

async function copyInvite(code: string) {
  try {
    await navigator.clipboard.writeText(code)
    toast.success('邀请码已复制')
  }
  catch {
    toast.error('复制失败，请手动选择邀请码')
  }
}

async function deleteInvite(code: string) {
  try {
    const res = await api.delete(`/api/admin/invite-codes/${encodeURIComponent(code)}`)
    if (res.data.ok) {
      toast.success('已删除邀请码')
      await fetchInvites()
    }
    else {
      toast.error(res.data.error || '删除邀请码失败')
    }
  }
  catch (error: any) {
    toast.error(error.response?.data?.error || '删除邀请码失败')
  }
}

onMounted(() => {
  refresh()
})
</script>

<template>
  <div class="space-y-4">
    <div class="flex items-center justify-between">
      <h3 class="text-lg text-gray-900 font-bold dark:text-gray-100">
        用户管理与注册审核
      </h3>
      <BaseButton variant="primary" size="sm" :loading="loading" @click="refresh">
        刷新
      </BaseButton>
    </div>

    <div class="grid gap-3 sm:grid-cols-3">
      <div class="rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
        <div class="text-xs text-gray-500 dark:text-gray-400">
          用户总数
        </div>
        <div class="mt-1 font-semibold">
          {{ users.length }} 人
        </div>
      </div>
      <div class="rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
        <div class="text-xs">
          待审核
        </div>
        <div class="mt-1 font-semibold">
          {{ pendingUsers.length }} 人
        </div>
      </div>
      <div class="rounded-2xl bg-gray-50 px-4 py-3 text-sm text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
        <div class="text-xs text-gray-500 dark:text-gray-400">
          普通用户
        </div>
        <div class="mt-1 font-semibold">
          {{ memberUsers.length }} 人
        </div>
      </div>
    </div>

    <section class="border border-amber-200 rounded-2xl bg-amber-50 p-4 dark:border-amber-900/50 dark:bg-amber-900/20">
      <h4 class="mb-2 text-amber-900 font-semibold dark:text-amber-200">
        待审核注册申请（{{ pendingUsers.length }}）
      </h4>
      <div v-if="pendingUsers.length === 0" class="text-sm text-amber-800 dark:text-amber-300">
        暂无待审核申请。用户未填邀请码注册后，会出现在这里。
      </div>
      <div v-else class="space-y-2">
        <div v-for="user in pendingUsers" :key="user.username" class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white px-3 py-2 text-sm dark:bg-gray-800">
          <div>
            <span class="font-medium">{{ user.username }}</span>
            <span class="ml-2 text-xs text-gray-500">注册于 {{ formatDate(user.createdAt) }}</span>
          </div>
          <div class="flex gap-2">
            <BaseButton variant="success" size="sm" @click="approveUser(user)">
              通过
            </BaseButton>
            <BaseButton variant="danger" size="sm" @click="rejectUser(user)">
              驳回
            </BaseButton>
          </div>
        </div>
      </div>
    </section>

    <section class="border border-gray-200 rounded-2xl bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
      <h4 class="mb-2 text-gray-900 font-semibold dark:text-gray-100">
        全部用户
      </h4>
      <div v-if="loading" class="py-6 text-center text-sm text-gray-500">
        加载中...
      </div>
      <div v-else class="overflow-x-auto">
        <table class="min-w-full text-sm divide-y divide-gray-200 dark:divide-gray-700">
          <thead>
            <tr class="text-left text-xs text-gray-500 dark:text-gray-400">
              <th class="px-2 py-2 font-medium">
                用户名
              </th>
              <th class="px-2 py-2 font-medium">
                角色
              </th>
              <th class="px-2 py-2 font-medium">
                状态
              </th>
              <th class="px-2 py-2 font-medium">
                到期时间
              </th>
              <th class="px-2 py-2 font-medium">
                设置到期时间
              </th>
            </tr>
          </thead>
          <tbody class="divide-y divide-gray-200 dark:divide-gray-700">
            <tr v-for="user in users" :key="user.username">
              <td class="px-2 py-2 font-medium">
                {{ user.username }}
              </td>
              <td class="px-2 py-2">
                {{ user.role === 'admin' || user.role === 'super_admin' ? '管理员' : '用户' }}
              </td>
              <td class="px-2 py-2">
                {{ statusLabel(user) }}
              </td>
              <td class="px-2 py-2">
                {{ formatDate(user.expiresAt) }}
              </td>
              <td class="px-2 py-2">
                <div v-if="user.role === 'user' && user.status !== 'pending'" class="flex flex-wrap gap-1">
                  <button
                    v-for="option in expiryOptions"
                    :key="option.value"
                    type="button"
                    class="border border-gray-200 rounded-lg px-2 py-1 text-xs dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700"
                    @click="setExpiry(user, option.value)"
                  >
                    {{ option.label }}
                  </button>
                </div>
                <span v-else class="text-xs text-gray-400">—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="border border-gray-200 rounded-2xl bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
      <h4 class="mb-3 text-gray-900 font-semibold dark:text-gray-100">
        注册邀请码
      </h4>
      <div class="mb-4 flex flex-wrap items-end gap-2">
        <div class="w-48">
          <BaseInput v-model="inviteDescription" label="备注" placeholder="例如：给朋友的邀请" />
        </div>
        <div class="w-28">
          <BaseInput v-model.number="inviteMaxUses" label="可用次数" type="number" min="1" max="1000" />
        </div>
        <div class="w-32">
          <BaseInput v-model.number="inviteExpiresInDays" label="有效天数" type="number" min="0" max="3650" />
        </div>
        <BaseButton variant="primary" size="sm" @click="createInvite">
          生成邀请码
        </BaseButton>
      </div>
      <div v-if="invites.length === 0" class="text-sm text-gray-500">
        暂无邀请码。填写有效邀请码的用户无需管理员审核，直接获得 7 天试用。
      </div>
      <div v-else class="space-y-2">
        <div v-for="invite in invites" :key="invite.code" class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-gray-50 px-3 py-2 text-sm dark:bg-gray-900/40">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-medium font-mono">{{ invite.code }}</span>
            <span class="text-xs text-gray-500">{{ invite.description || '无备注' }}</span>
            <span class="text-xs text-gray-500">已用 {{ invite.usedCount }} / {{ invite.maxUses }}</span>
            <span class="text-xs text-gray-500">到期 {{ formatDate(invite.expiresAt) }}</span>
          </div>
          <div class="flex gap-2">
            <BaseButton variant="outline" size="sm" @click="copyInvite(invite.code)">
              复制
            </BaseButton>
            <BaseButton variant="danger" size="sm" @click="deleteInvite(invite.code)">
              删除
            </BaseButton>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
