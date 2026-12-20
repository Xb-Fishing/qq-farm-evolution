import type { Ref } from 'vue'
import axios from 'axios'
import { ref } from 'vue'

export const reconnecting = ref(false)
let validated = ''
let checking: Promise<boolean> | undefined
let wake: (() => void) | undefined

export function retrySession() {
  wake?.()
}

function pause(delay: number) {
  reconnecting.value = true
  return new Promise<void>((resolve) => {
    const resume = () => {
      clearTimeout(timer)
      window.removeEventListener('online', resume)
      wake = undefined
      resolve()
    }
    const timer = setTimeout(resume, delay)
    wake = resume
    window.addEventListener('online', resume, { once: true })
  })
}

async function check(current: Ref<string>) {
  let delay = 1000
  while (current.value) {
    const token = current.value
    if (token === validated)
      return true
    try {
      const { data } = await axios.get('/api/auth/validate', {
        headers: { 'x-admin-token': token },
        timeout: 6000,
      })
      if (token !== current.value)
        continue
      if (data?.ok === true && data.data?.valid === true) {
        validated = token
        return true
      }
    }
    catch (error: any) {
      if (token !== current.value)
        continue
      const response = error?.response
      if (response?.status === 401 && (response.data?.code === 'ADMIN_SESSION_INVALID' || response.data?.error === 'Unauthorized')) {
        current.value = ''
        break
      }
    }
    // A restart, a proxy error or an offline tab does not invalidate a login.
    await pause(delay)
    delay = Math.min(delay * 2, 15000)
  }
  validated = ''
  return false
}

export function ensurePanelSession(current: Ref<string>) {
  checking ??= check(current).finally(() => {
    checking = undefined
    reconnecting.value = false
  })
  return checking
}
