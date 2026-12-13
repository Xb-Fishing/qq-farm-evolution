import type { Account } from '@/stores/account'

export function canStopAccount(account: Account): boolean {
  return account.running === true || account.recovery?.state === 'retrying'
}

export function recoveryLabel(account?: Account | null): string {
  const recovery = account?.recovery
  if (!recovery)
    return ''
  const label = recovery.kind === 'kickout' ? '接管' : '重连'
  if (recovery.state === 'retrying')
    return `${label}中`
  if (recovery.nextAt && Number.isFinite(recovery.nextAt))
    return `等待${label} · 预计 ${new Date(recovery.nextAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}`
  return `等待${label}`
}

export function accountConnectionLabel(account: Account): string {
  if (account.connected)
    return '在线'
  if (account.autoLogin === false)
    return '不登录'
  if (account.needsWxRescan)
    return '需要重新扫码'
  return recoveryLabel(account) || (account.running === false ? '已停止' : '连接待确认')
}
