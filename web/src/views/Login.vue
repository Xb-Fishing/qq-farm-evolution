<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import api from '@/api'
import UpdateLogModal from '@/components/login/UpdateLogModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import { getPasswordStrength } from '@/composables/usePasswordStrength'
import { useAppStore } from '@/stores/app'
import { useUserStore } from '@/stores/user'
import { resolveSafeRedirect } from '@/utils/safe-redirect'

const USERNAME_RE = /^\w+$/

const userStore = useUserStore()
const appStore = useAppStore()
const route = useRoute()
const gameVersion = ref('')
const loginLinks = computed(() => appStore.loginPageConfig)
const showUpdateLog = ref(false)
const updateLogTrigger = ref<HTMLButtonElement>()

watch(showUpdateLog, (visible) => {
  if (!visible)
    updateLogTrigger.value?.focus()
}, { flush: 'post' })
const logoLoadFailed = ref(false)

const username = ref('')
const password = ref('')
const confirmPassword = ref('')
const inviteCode = ref('')
const isLogin = ref(true)
const error = ref('')
const success = ref('')
const loading = ref(false)
const lockoutRemaining = ref(0)
const rateLimitRemaining = ref(0)
const routeUsername = computed(() => String(route.query.username || '').trim())
const passwordStrength = computed(() => getPasswordStrength(password.value))

const usernameValid = computed(() => {
  const name = username.value
  if (!name)
    return { valid: false, message: '' }
  if (name.length < 3)
    return { valid: false, message: '用户名至少3位' }
  if (name.length > 32)
    return { valid: false, message: '用户名最多32位' }
  if (!USERNAME_RE.test(name))
    return { valid: false, message: '只能包含字母、数字、下划线' }
  return { valid: true, message: '' }
})

watch(routeUsername, (value) => {
  if (value && !username.value.trim()) {
    username.value = value
  }
}, { immediate: true })

watch(() => loginLinks.value.logoUrl, () => {
  logoLoadFailed.value = false
})

function validateForm(): boolean {
  if (!username.value) {
    error.value = '请输入用户名'
    return false
  }

  if (!usernameValid.value.valid) {
    error.value = usernameValid.value.message
    return false
  }

  if (!password.value) {
    error.value = '请输入密码'
    return false
  }

  if (!isLogin.value) {
    if (password.value.length < 6) {
      error.value = '密码长度至少6位'
      return false
    }
    if (!passwordStrength.value.valid) {
      error.value = '密码强度不足：需包含大写字母、小写字母、数字、特殊符号中的至少两种'
      return false
    }
    if (password.value !== confirmPassword.value) {
      error.value = '两次输入的密码不一致'
      return false
    }
  }

  return true
}

async function handleSubmit() {
  if (!validateForm())
    return

  loading.value = true
  error.value = ''
  success.value = ''

  try {
    if (isLogin.value) {
      const result = await userStore.login(username.value, password.value)
      if (result.ok) {
        if (result.data?.mustChangePassword) {
          success.value = '登录成功！请修改默认密码以确保账户安全'
        }
        setTimeout(() => {
          // 提醒通知里的自助链接会在登录后回到原页面；只接受站内相对路径。
          window.location.href = resolveSafeRedirect(route.query.redirect) || '/'
        }, 500)
      }
      else {
        if (result.errorType === 'rate_limit') {
          error.value = result.error || '请求过于频繁，请稍后重试'
          if (result.remainingMs) {
            rateLimitRemaining.value = Math.ceil(result.remainingMs / 1000)
          }
        }
        else if (result.errorType === 'locked') {
          error.value = result.error || '账户已被锁定'
          if (result.remainingMs) {
            lockoutRemaining.value = Math.ceil(result.remainingMs / 1000 / 60)
          }
        }
        else {
          error.value = result.error || '登录失败'
        }
      }
    }
    else {
      const result = await userStore.register(username.value, password.value, inviteCode.value.trim())
      if (result.ok) {
        success.value = result.message || '注册成功，请登录'
        password.value = ''
        confirmPassword.value = ''
        inviteCode.value = ''
        isLogin.value = true
      }
      else {
        error.value = result.error || '注册失败'
      }
    }
  }
  catch (e: any) {
    const data = e.response?.data
    if (data?.errorType === 'rate_limit') {
      error.value = data.error || '请求过于频繁'
      if (data.remainingMs) {
        rateLimitRemaining.value = Math.ceil(data.remainingMs / 1000)
      }
    }
    else if (data?.errorType === 'locked') {
      error.value = data.error || '账户已被锁定'
      if (data.remainingMs) {
        lockoutRemaining.value = Math.ceil(data.remainingMs / 1000 / 60)
      }
    }
    else {
      error.value = data?.error || e.message || '操作异常'
    }
  }
  finally {
    loading.value = false
  }
}

function toggleMode() {
  isLogin.value = !isLogin.value
  error.value = ''
  success.value = ''
  lockoutRemaining.value = 0
  rateLimitRemaining.value = 0
  confirmPassword.value = ''
  inviteCode.value = ''
}

onMounted(() => {
  fetchGameVersion()
  appStore.fetchLoginPageConfig()
})

async function fetchGameVersion() {
  try {
    const res = await api.get('/api/game-version')
    if (res.data.ok) {
      gameVersion.value = res.data.clientVersion
    }
  }
  catch (e) {
    console.error('获取游戏版本失败:', e)
  }
}
</script>

<template>
  <div class="login-container">
    <main class="login-card" :inert="showUpdateLog">
      <header class="farm-cover">
        <div class="brand">
          <div class="brand-icon">
            <img
              v-if="loginLinks.logoUrl && !logoLoadFailed"
              :src="loginLinks.logoUrl"
              alt=""
              class="logo-image"
              @error="logoLoadFailed = true"
            >
            <span v-else class="i-carbon-sprout" aria-hidden="true" />
          </div>
          <div class="brand-copy">
            <h1>{{ loginLinks.title || 'QQ农场智能助手' }}</h1>
            <p>{{ loginLinks.loginSubtitle || '欢迎回来，开启智慧农耕之旅' }}</p>
          </div>
        </div>

        <svg class="landscape" viewBox="0 0 440 214" aria-hidden="true" focusable="false">
          <circle class="sun" cx="359" cy="47" r="28" />
          <g class="clouds">
            <path d="M53 77a13 13 0 0 1 14-12 20 20 0 0 1 38 3 10 10 0 0 1 14 9Z" />
            <path d="M252 40a10 10 0 0 1 12-9 15 15 0 0 1 29 1 9 9 0 0 1 12 8Z" />
          </g>
          <path class="ridge" d="M0 109Q80 67 168 107T320 98Q403 60 440 71V214H0Z" />
          <path class="meadow" d="M0 105Q130 161 243 114T440 93V214H0Z" />
          <path class="orchard" d="M0 131Q132 96 287 138T440 121V214H0Z" />
          <path class="wheat" d="M440 128Q345 119 267 149T132 214H440Z" />
          <path class="furrows" fill="none" stroke-width="5" d="M417 128Q312 143 187 214M441 135Q352 153 253 214M441 153Q389 173 325 214M441 177Q419 188 387 214" />
          <g class="poplars">
            <path d="M62 131Q72 61 83 127ZM78 128Q93 35 108 124ZM291 133Q304 42 316 129ZM308 129Q318 67 328 128Z" />
            <path d="M352 127Q362 68 373 125ZM363 126Q381 34 394 125Z" />
          </g>
          <g stroke-linecap="round" stroke-linejoin="round">
            <path fill="#fdf0d4" d="M145 130V96L175 72 203 97V130Z" />
            <path fill="#edc18a" d="M203 97H263V131H203Z" />
            <path fill="#b4553f" d="M173 72H242L271 98H202Z" />
            <path fill="#d37553" d="M136 100L173 66H240L245 72H176L145 100Z" />
            <path fill="#435665" d="M162 130V108h22v22ZM169 88h10v10h-10ZM216 108h12v12h-12ZM239 108h12v12h-12Z" />
            <path fill="none" stroke="#fff6dc" stroke-width="2" d="M173 110v19M222 109v10M245 109v10" />
            <path class="fence" stroke-width="3" d="M24 127l108-9M24 133l108-9M34 121v16M63 117v18M92 115v18M121 113v16" />
          </g>
          <path class="path" d="M163 130C75 145 179 157 148 170Q126 183 23 214H137C301 141 54 156 183 130Z" />
          <path class="field" d="M0 156Q89 172 154 214H0ZM222 214Q328 170 440 193V214Z" />
          <g class="sprigs" fill="none" stroke-width="3" stroke-linecap="round">
            <path d="M25 189l5 8 5-13M50 197l5 8 6-13M72 184l4 6 4-8M386 200l5 7 5-10M412 201l6 8 4-9" />
          </g>
        </svg>
      </header>

      <section class="access" aria-labelledby="login-heading">
        <h2 id="login-heading">
          {{ isLogin ? '登录面板' : '注册账号' }}
        </h2>
        <form class="form-area" novalidate @submit.prevent="handleSubmit">
          <div class="form-group">
            <label class="form-label" for="username">用户名</label>
            <BaseInput
              id="username"
              v-model="username"
              type="text"
              autocomplete="username"
              placeholder="请输入用户名"
              :aria-describedby="username && !usernameValid.valid ? 'username-hint' : undefined"
              required
            />
            <p v-if="username && !usernameValid.valid" id="username-hint" class="form-hint" role="status">
              {{ usernameValid.message }}
            </p>
          </div>
          <div class="form-group">
            <label class="form-label" for="password">密码</label>
            <BaseInput
              id="password"
              v-model="password"
              type="password"
              :autocomplete="isLogin ? 'current-password' : 'new-password'"
              placeholder="请输入密码"
              required
            />
          </div>
          <div v-if="!isLogin" class="form-group">
            <label class="form-label" for="confirm-password">确认密码</label>
            <BaseInput
              id="confirm-password"
              v-model="confirmPassword"
              type="password"
              autocomplete="new-password"
              placeholder="请再次输入密码"
              required
            />
          </div>
          <div v-if="!isLogin" class="form-group">
            <label class="form-label" for="invite-code">邀请码（选填）</label>
            <BaseInput
              id="invite-code"
              v-model="inviteCode"
              type="text"
              autocomplete="off"
              placeholder="有邀请码可免审核；没有则等待管理员审核"
            />
            <p class="form-hint form-hint-muted">
              新用户注册默认 7 天有效期，管理员可调整到期时间。
            </p>
          </div>
          <div v-if="error" class="message error-message" role="alert">
            <span class="i-carbon-warning" aria-hidden="true" />
            <div>
              {{ error }}
              <span v-if="lockoutRemaining > 0" class="lockout-timer">
                ({{ lockoutRemaining }} 分钟后解锁)
              </span>
              <span v-if="rateLimitRemaining > 0" class="lockout-timer">
                ({{ rateLimitRemaining }} 秒后可重试)
              </span>
            </div>
          </div>
          <div v-if="success" class="message success-message" role="status">
            <span class="i-carbon-checkmark-filled" aria-hidden="true" />
            {{ success }}
          </div>
          <BaseButton
            type="submit"
            variant="primary"
            block
            :loading="loading"
            class="submit-btn"
          >
            {{ loading ? (isLogin ? '登录中' : '注册中') : (isLogin ? '登录' : '注册') }}
          </BaseButton>
        </form>
        <p class="mode-switch">
          {{ isLogin ? '还没有账号？' : '已有账号？' }}
          <button type="button" class="mode-link" @click="toggleMode">
            {{ isLogin ? '注册账号' : '返回登录' }}
          </button>
        </p>
        <footer class="card-footer">
          <a
            v-if="loginLinks.qqGroupUrl"
            :href="loginLinks.qqGroupUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="footer-link"
          >
            <span class="i-carbon-group" aria-hidden="true" />
            加入QQ群
          </a>
          <button
            ref="updateLogTrigger"
            type="button"
            class="footer-link"
            aria-haspopup="dialog"
            @click="showUpdateLog = true"
          >
            <span class="i-carbon-document" aria-hidden="true" />
            更新日志
          </button>
          <div v-if="gameVersion" class="game-version">
            当前游戏版本：{{ gameVersion }}
          </div>
        </footer>
      </section>
    </main>

    <UpdateLogModal :show="showUpdateLog" @close="showUpdateLog = false" />
  </div>
</template>

<style scoped>
.login-container {
  min-height: 100vh;
  min-height: 100svh;
  display: grid;
  place-items: center;
  padding: clamp(0.75rem, 3vw, 2rem);
  background: radial-gradient(ellipse at 15% 10%, var(--panel-glow), transparent 50%), var(--app-bg);
}

.login-card {
  width: min(100%, 56rem);
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  color: var(--theme-text);
  background: var(--surface-1);
  border: 1px solid var(--surface-border);
  border-radius: 1.6rem;
  box-shadow: var(--surface-shadow);
  overflow: hidden;
  overflow-wrap: anywhere;
}

.farm-cover {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 0.5rem;
  background: linear-gradient(180deg, color-mix(in srgb, var(--theme-primary) 12%, var(--surface-1)), var(--surface-1));
}

.brand {
  display: flex;
  flex-direction: column;
  gap: 1.4rem;
  align-items: flex-start;
  padding: 3rem 2.75rem 0;
}

.brand-icon {
  flex: none;
  width: 3.6rem;
  height: 3.6rem;
  display: grid;
  place-items: center;
  background: var(--theme-gradient);
  color: var(--theme-on-gradient);
  font-size: 1.9rem;
  border-radius: 1.15rem;
  box-shadow: var(--surface-shadow-soft);
  overflow: hidden;
}

.logo-image {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.brand-copy {
  min-width: 0;
  max-width: 100%;
}

.brand h1 {
  font-size: clamp(1.5rem, 3vw, 1.85rem);
  font-weight: 750;
  line-height: 1.35;
  margin: 0;
}

.brand p {
  color: var(--muted-text);
  line-height: 1.6;
  margin: 0.5rem 0 0;
  font-size: 0.95rem;
}

.landscape {
  display: block;
  width: 100%;
  margin-top: auto;
}
.sun {
  fill: #ffcc75;
}
.clouds {
  fill: var(--surface-1);
}
.ridge {
  fill: #b5d8cb;
}
.meadow {
  fill: #83bd9c;
}
.orchard {
  fill: #47997a;
}
.wheat {
  fill: #f7cd83;
}
.furrows {
  stroke: #db995e;
}
.poplars {
  fill: #256f5f;
}
.path {
  fill: #f9e4b4;
}
.fence {
  stroke: #f7ecce;
}
.field {
  fill: #245c52;
}
.sprigs {
  stroke: #8cc38d;
}

.dark .landscape {
  filter: brightness(0.82) saturate(0.87);
}
.dark .sun {
  fill: #fff3ce;
}
.dark .ridge {
  fill: #507d83;
}
.dark .meadow {
  fill: #448376;
}
.dark .orchard {
  fill: #296357;
}
.dark .poplars {
  fill: #173e3e;
}
.dark .field {
  fill: #143e41;
}

.access {
  min-width: 0;
  padding: clamp(2rem, 4vw, 3.25rem);
  display: flex;
  flex-direction: column;
  justify-content: center;
}

.access h2 {
  margin: 0 0 1.65rem;
  font-size: 1.4rem;
  font-weight: 700;
}

.form-area,
.form-group {
  display: flex;
  flex-direction: column;
  gap: 1.15rem;
}

.form-group {
  gap: 0.45rem;
}

.form-label {
  align-self: flex-start;
  font-size: 0.9rem;
  font-weight: 600;
}

.access :deep(.base-input) {
  min-height: 3rem;
  font-size: 1rem;
  border-radius: 0.75rem;
  color: var(--theme-text);
  border-color: var(--surface-border-strong);
}

.access :deep(input:focus) {
  border-color: var(--theme-primary);
}

.form-hint {
  margin: 0;
  font-size: 0.83rem;
  color: #b91c1c;
}

.form-hint-muted {
  color: var(--muted-text);
}

.mode-switch {
  margin: 1rem 0 0;
  font-size: 0.9rem;
  color: var(--muted-text);
}

.mode-link {
  padding: 0;
  border: 0;
  margin-left: 0.25rem;
  background: transparent;
  color: var(--theme-primary);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  text-decoration: underline;
}

.message {
  display: flex;
  gap: 0.5rem;
  padding: 0.75rem;
  border-radius: 0.65rem;
  line-height: 1.5;
  font-size: 0.875rem;
}

.message > span {
  flex: none;
  margin-top: 0.15rem;
}
.lockout-timer {
  display: block;
}
.error-message {
  background: #fee2e2;
  color: #991b1b;
}
.success-message {
  background: #dcfce7;
  color: #166534;
}
.dark .form-hint {
  color: #fca5a5;
}
.dark .error-message {
  background: #472632;
  color: #fecaca;
}
.dark .success-message {
  background: #153d32;
  color: #bbf7d0;
}

.submit-btn {
  min-height: 3rem;
  font-size: 1rem;
  font-weight: 650;
  border-radius: 0.75rem;
  margin-top: 0.3rem;
}

.card-footer {
  display: flex;
  gap: 0 1rem;
  align-items: center;
  flex-wrap: wrap;
  margin-top: 1.65rem;
  padding-top: 0.6rem;
  border-top: 1px solid var(--surface-border);
  font-size: 0.85rem;
  line-height: 1.5;
  color: var(--muted-text);
}

.footer-link {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  min-height: 2.75rem;
  border-radius: 0.35rem;
  color: var(--theme-primary);
  font-weight: 550;
}

.footer-link:hover {
  text-decoration: underline;
}
.game-version {
  font-size: 0.78rem;
}

@media (max-width: 760px) {
  .login-card {
    max-width: 27rem;
    grid-template-columns: minmax(0, 1fr);
    border-radius: 1.25rem;
  }

  .farm-cover {
    gap: 0;
  }
  .brand {
    flex-direction: row;
    align-items: center;
    padding: 1.35rem 1.25rem 0;
    gap: 0.85rem;
  }

  .brand-icon {
    width: 2.75rem;
    height: 2.75rem;
    font-size: 1.45rem;
    border-radius: 0.9rem;
  }
  .brand h1 {
    font-size: 1.22rem;
  }
  .brand p {
    font-size: 0.8rem;
    margin-top: 0.15rem;
  }
  .access {
    padding: 1.3rem clamp(1rem, 5vw, 1.75rem) 0.85rem;
  }
  .access h2 {
    font-size: 1.1rem;
    margin-bottom: 1.05rem;
  }
  .form-area {
    gap: 0.9rem;
  }
  .card-footer {
    margin-top: 1.2rem;
  }
}

@media (max-width: 760px) and (max-height: 655px) {
  .landscape {
    display: none;
  }
  .farm-cover {
    padding-bottom: 1.25rem;
  }
}
</style>
