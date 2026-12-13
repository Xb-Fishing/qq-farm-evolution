import { useIntervalFn } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useAccountStore } from '@/stores/account'
import { useUserStore } from '@/stores/user'
import { canStopAccount } from '@/utils/accountRecovery'

type AlertType = 'primary' | 'danger'

export function useAccountSettings(showAlert: (message: string, type?: AlertType) => void) {
  const router = useRouter()
  const accountStore = useAccountStore()
  const userStore = useUserStore()
  const { accounts, loading: accountsLoading, currentAccountId } = storeToRefs(accountStore)

  const showModal = ref(false)
  const showDeleteConfirm = ref(false)
  const deleteLoading = ref(false)
  const editingAccount = ref<any>(null)
  const accountToDelete = ref<any>(null)
  const showClearStoppedConfirm = ref(false)
  const clearStoppedLoading = ref(false)
  const refreshWxCodesLoading = ref(false)

  const userIsAdmin = computed(() => userStore.isAdmin)
  const stoppedAccounts = computed(() => accounts.value.filter(acc => acc.running === false && !acc.connected && !acc.recovery))
  const clearTargets = ref<string[]>([])
  const stoppedAccountsCount = computed(() => showClearStoppedConfirm.value ? clearTargets.value.length : stoppedAccounts.value.length)
  let cleanupGeneration = 0
  let disposed = false

  function cancelCleanup() {
    cleanupGeneration++
    clearTargets.value = []
    showClearStoppedConfirm.value = false
  }

  watch([currentAccountId, userIsAdmin, () => userStore.username], cancelCleanup, { flush: 'sync' })
  watch(showClearStoppedConfirm, (shown) => {
    if (!shown && !clearStoppedLoading.value)
      clearTargets.value = []
  }, { flush: 'sync' })
  watch(stoppedAccounts, (stopped) => {
    if (clearTargets.value.length) {
      const eligible = new Set(stopped.map(acc => String(acc.id)))
      clearTargets.value = clearTargets.value.filter(id => eligible.has(id))
    }
  }, { flush: 'sync' })
  onScopeDispose(() => {
    disposed = true
    cancelCleanup()
  })
  const currentAccountName = computed(() => {
    const acc = accounts.value.find((item: any) => item.id === currentAccountId.value)
    return acc ? (acc.name || acc.nick || acc.id) : null
  })

  useIntervalFn(() => {
    accountStore.fetchAccounts()
  }, 3000)

  async function fetchAccounts() {
    await accountStore.fetchAccounts()
  }

  function selectFirstAccountIfNeeded() {
    if (!currentAccountId.value && accounts.value.length > 0 && accounts.value[0]) {
      accountStore.selectAccount(String(accounts.value[0].id))
    }
  }

  function openSettings(account: any) {
    accountStore.selectAccount(account.id)
    router.push('/settings')
  }

  function openAddModal() {
    editingAccount.value = null
    showModal.value = true
  }

  function openEditModal(account: any) {
    editingAccount.value = { ...account }
    showModal.value = true
  }

  function handleDelete(account: any) {
    accountToDelete.value = account
    showDeleteConfirm.value = true
  }

  async function confirmDelete() {
    if (accountToDelete.value) {
      try {
        deleteLoading.value = true
        await accountStore.deleteAccount(accountToDelete.value.id)
        accountToDelete.value = null
        showDeleteConfirm.value = false
      }
      finally {
        deleteLoading.value = false
      }
    }
  }

  async function toggleAccount(account: any) {
    if (canStopAccount(account)) {
      await accountStore.stopAccount(account.id)
      return
    }
    // 微信账号优先恢复原连接；不确定或需要扫码时停止，不回退旧 Code。
    if (account.platform === 'wx') {
      try {
        const result = account.autoLogin === false
          ? await accountStore.reloginAccount(account.id, { resumeLogin: true })
          : await accountStore.reloginAccount(account.id)
        if (result.ok) {
          await accountStore.fetchAccounts()
          showAlert(result.mode === 'existing_connection'
            ? `已恢复现有连接：${account.name || account.nick || account.id}`
            : `已提交登录：${account.name || account.nick || account.id}`, 'primary')
          return
        }
        if (result.needScan) {
          showAlert('账号刷新凭证已失效，请到「账号管理 → 添加账号 → 微信扫码」重新扫码授权', 'danger')
          return
        }
        showAlert(result.error || '连接恢复尚未完成，请稍后重试', 'danger')
        return
      }
      catch (e: any) {
        if (e?.response?.data?.needScan === true)
          showAlert('账号刷新凭证已失效，请到「账号管理 → 添加账号 → 微信扫码」重新扫码授权', 'danger')
        else
          showAlert(e?.response?.data?.error || '暂时无法恢复连接，请稍后重试', 'danger')
        if (account.autoLogin === false)
          await accountStore.fetchAccounts()
        return
      }
    }
    await accountStore.startAccount(account.id)
  }

  async function holdAccountOffline(account: any) {
    if (!account?.id)
      return
    await accountStore.holdAccountOffline(account.id)
    showAlert(`已设为不登录：${account.name || account.nick || account.id}（重启也不会自动上号）`, 'primary')
  }

  async function refreshWxCodesNow() {
    if (refreshWxCodesLoading.value)
      return

    refreshWxCodesLoading.value = true
    try {
      const result = await accountStore.refreshWxCodes()
      const data = result.data
      if (!result.ok) {
        if (data && data.total > 0) {
          showAlert(`微信 Code 刷新完成：成功 ${data.success} 个，失败 ${data.failed} 个`, 'danger')
        }
        else {
          showAlert(result.error || '没有可刷新的微信账号', 'danger')
        }
        return
      }

      const skippedText = data && data.skipped > 0 ? `，跳过 ${data.skipped} 个非微信账号` : ''
      showAlert(`微信 Code 刷新完成：成功 ${data?.success || 0} 个${skippedText}`, 'primary')
    }
    catch (error: any) {
      showAlert(error.response?.data?.error || error.message || '刷新微信 Code 失败', 'danger')
    }
    finally {
      refreshWxCodesLoading.value = false
    }
  }

  function handleSaved() {
    accountStore.fetchAccounts()
  }

  function selectAccount(account: any) {
    if (!account || !account.id)
      return
    accountStore.selectAccount(String(account.id))
  }

  function openClearStoppedConfirm() {
    if (disposed || !userIsAdmin.value || clearStoppedLoading.value || showClearStoppedConfirm.value)
      return
    if (!stoppedAccounts.value.length) {
      showAlert('没有已停止的账号需要清理', 'primary')
      return
    }
    clearTargets.value = stoppedAccounts.value.map(acc => String(acc.id))
    showClearStoppedConfirm.value = true
  }

  async function confirmClearStopped() {
    if (disposed || !userIsAdmin.value || !showClearStoppedConfirm.value || clearStoppedLoading.value)
      return
    clearStoppedLoading.value = true
    const generation = cleanupGeneration
    const targets = [...clearTargets.value]
    let deleted = 0
    let skipped = 0
    let failed = 0
    try {
      for (const id of targets) {
        if (generation !== cleanupGeneration || !showClearStoppedConfirm.value)
          break
        if (!clearTargets.value.includes(id)) {
          skipped++
          continue
        }
        try {
          const result = await accountStore.deleteStoppedAccount(id)
          if (result === 'deleted')
            deleted++
          else
            skipped++
        }
        catch {
          failed++
        }
      }
      if (!disposed && generation === cleanupGeneration && showClearStoppedConfirm.value) {
        showAlert(`清理完成，删除 ${deleted} 个，跳过 ${skipped} 个，失败 ${failed} 个`, failed ? 'danger' : 'primary')
        cancelCleanup()
      }
      if (!disposed)
        await accountStore.fetchAccounts()
    }
    finally {
      clearStoppedLoading.value = false
    }
  }

  return {
    accounts,
    accountsLoading,
    currentAccountId,
    currentAccountName,
    userIsAdmin,
    showModal,
    showDeleteConfirm,
    deleteLoading,
    editingAccount,
    accountToDelete,
    showClearStoppedConfirm,
    clearStoppedLoading,
    refreshWxCodesLoading,
    stoppedAccountsCount,
    fetchAccounts,
    selectFirstAccountIfNeeded,
    openSettings,
    openAddModal,
    openEditModal,
    handleDelete,
    confirmDelete,
    toggleAccount,
    holdAccountOffline,
    refreshWxCodesNow,
    handleSaved,
    selectAccount,
    openClearStoppedConfirm,
    confirmClearStopped,
  }
}
