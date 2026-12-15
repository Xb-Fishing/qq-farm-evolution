import type { InjectionKey, PropType } from 'vue'
import type { Account } from '@/stores/account'
import { defineComponent, inject, onBeforeUnmount, provide, shallowRef, watch } from 'vue'
import { useAccountStore } from '@/stores/account'
import { useToastStore } from '@/stores/toast'

interface Dialog {
  readonly editData?: Account | null
  readonly initialTab?: string
  close: () => void
  saved: (id?: string) => void
}

const dialogKey: InjectionKey<{
  open: (request: Dialog) => void
  release: (request: Dialog, leaving: boolean) => void
}> = Symbol('account-dialog')

// 让布局持有唯一的扫码会话，页面切换时已确认的授权仍可完成换码和保存。
export function useAccountDialogHost() {
  const accounts = useAccountStore()
  const toast = useToastStore()
  const dialog = shallowRef<Dialog | null>(null)
  let pending = false

  function setPending(value: boolean) {
    pending = value
  }

  function close() {
    const current = dialog.value
    dialog.value = null
    pending = false
    current?.close()
  }

  provide(dialogKey, {
    open(request) {
      if (dialog.value) {
        request.close()
        if (pending)
          toast.info('微信授权正在处理，请稍候。')
        return
      }
      dialog.value = request
    },
    release(request, leaving) {
      if (dialog.value !== request)
        return
      if (leaving && pending) {
        // 固定原目标并释放旧页面的回调。不要销毁仍在处理回执的弹窗实例。
        dialog.value = {
          editData: request.editData,
          initialTab: request.initialTab,
          close() {},
          saved() { void accounts.fetchAccounts() },
        }
        request.close()
        return
      }
      dialog.value = null
      pending = false
    },
  })

  watch(() => accounts.currentAccountId, (next, previous) => {
    if (pending && previous && next !== previous)
      close()
  }, { flush: 'sync' })

  return { dialog, close, setPending }
}

export default defineComponent({
  name: 'AccountDialog',
  props: {
    show: Boolean,
    editData: Object as PropType<Account | null>,
    initialTab: String,
  },
  emits: ['close', 'saved'],
  setup(props, { emit }) {
    const host = inject(dialogKey)!
    const request: Dialog = {
      get editData() { return props.editData },
      get initialTab() { return props.initialTab },
      close: () => emit('close'),
      saved: id => emit('saved', id),
    }
    watch(() => props.show, (show) => {
      if (show)
        host.open(request)
      else
        host.release(request, false)
    }, { immediate: true })
    onBeforeUnmount(() => host.release(request, true))
    return () => null
  },
})
