<div align="center">

<img src="web/public/icon.png" width="72" alt="QQ Farm Bot 嫩芽图标">

# QQ Farm Bot

**把日常农活交给小帮手，给每一次丰收留点期待。**

多账号管理 · 日常农活 · 作物图鉴 · Web 控制面板

<kbd>🌱 Node.js 20.19+</kbd> &nbsp; <kbd>📦 pnpm 10</kbd> &nbsp; <kbd>💚 Vue 3</kbd> &nbsp; <kbd>🐳 Docker Compose</kbd>

<br><br>
<img src="web/public/activity/star-festival/star-farm.png" width="340" alt="农场主题插画：绿植环绕的小屋与庭院">

[🌾 看看功能](#功能) · [🤖 AI 帮我安装](#ai安装) · [🚜 源码部署](#源码部署) · [🐳 Docker 部署](#docker-部署) · [📦 NAS 部署](#nas-部署) · [🔑 账号登录](#账号登录) · [📖 使用文档](#文档)

</div>

> [!WARNING]
> 本项目仅供学习和研究。自动化操作可能违反游戏服务条款，账号限制、数据损失等风险由使用者自行承担。请勿用于商业运营、破坏游戏公平性或其他违法违规用途。

## 项目初衷

这个项目把 QQ 农场作为一个相对简单的实验场景，探索递归自我改进（Recursive Self-Improvement，RSI）。我们想观察 Agent 能否持续从反馈中发现问题、验证修复、改进后续决策，并评估它在这个场景中的攻防判断与迭代能力。

项目的更新节奏取决于 Agent 的进化进度，修复和新功能可能会推迟。欢迎分享遇到的 Bug、异常行为或改进建议。有复现步骤或预期结果的话，也欢迎一起附上，帮助 Agent 定位问题并检验改进效果。[提交 GitHub Issue](https://github.com/Xb-Fishing/qq-farm-evolution/issues)

<a name="-能做什么"></a>

<a name="功能"></a>

## 🌾 能做什么

<table>
<tr>
<td align="center" width="33%">
<img src="core/src/gameConfig/seed_images_named/10007_浇水_icon_watering.png" height="64" alt="浇水壶图标">
<br><br><b>🌱 打理日常农活</b>
<p>收获、种植、浇水、除草、除虫<br>照看自己的田，也能拜访好友</p>
</td>
<td align="center" width="33%">
<img src="core/src/gameConfig/seed_images_named/42254_Crop_2254.png" height="64" alt="作物图鉴图标">
<br><br><b>🌻 认识每株作物</b>
<p>作物图鉴、土地状态与变异效果<br>看看田里长出了什么新惊喜</p>
</td>
<td align="center" width="33%">
<img src="web/public/activity/star-festival/star-token.png" height="64" alt="活动道具图标">
<br><br><b>🎉 看看任务与活动</b>
<p>任务、商城与已适配活动<br>查看奖励和当前可用的操作</p>
</td>
</tr>
</table>

- 👨‍🌾 **照看多座农场**：集中查看账号状态，为不同账号分别配置和启停。
- 🖥️ **随时看看田里**：Web 控制面板搭配实时日志与数据统计。
- 📱 **轻松添加账号**：内置微信扫码、手动填码和手机抓包登录。

活动支持随游戏更新而变化，部分活动仅提供只读展示；可用的兑换、抽奖和领取操作以面板为准。

<a name="ai安装"></a>

## 🤖 让 AI 帮你安装

不想逐项配置？把下面这段话发给能操作本机终端的 AI 助手，让它先阅读 [AGENTS.md 安装指南](AGENTS.md)，再完成安装和验证：

```text
请帮我在当前机器安装 GitHub 项目 Xb-Fishing/qq-farm-evolution。
先获取仓库并阅读根目录 AGENTS.md，按“AI 自动安装”完成环境检查、
依赖安装、管理员配置、构建和持久启动。没有指定选项时使用指南的默认方案，
自动生成强密码并妥善保存在本机。请实际验证面板、健康检查和管理员登录，
完成后告诉我访问地址、凭据保存位置、数据目录，以及启停和查看日志的方法。
```

指南会优先复用已有安装和数据；首次安装可自动生成管理员配置。微信扫码仍由你在面板完成。

<a name="-开始种田"></a>
<a name="把农场跑起来"></a>

<a name="源码部署"></a>

## 🚜 源码部署

需要 Node.js 20.19+、Git 和 pnpm 10，推荐使用 Node.js 24 LTS 或 22 LTS（22.13+）。本项目锁定 pnpm `10.30.2`。

```bash
git clone https://github.com/Xb-Fishing/qq-farm-evolution.git qq-farm-bot
cd qq-farm-bot

corepack enable
corepack prepare pnpm@10.30.2 --activate
pnpm install --frozen-lockfile
pnpm build:web

# 仅首次初始化：密码占位符需替换为自己的密码
export FARM_ADMIN_USERNAME='farm_admin'
export FARM_ADMIN_PASSWORD='<your-strong-password>'

bash start.sh
```

启动后在浏览器访问 `localhost:3007`，使用配置的管理员账号登录。

### 管理员初始化

全新数据目录没有默认管理员或默认密码。

- **用户名**：3–32 位英文字母、数字或下划线，例如 `farm_admin`；不能包含中文、空格或连字符 `-`。
- **密码**：6–128 位，包含大写字母、小写字母、数字、特殊符号中的至少两类；禁止使用 `password`、`123456`、`qwerty`、`abc123`、`111111`、`000000`，不区分大小写。
- 仅在数据目录没有管理员时创建；已有管理员不会因修改环境变量而被覆盖或重置密码。
- 源码启动不会自动读取根目录 `.env`，需先 `export`，或在进程管理器中配置环境变量。初始化失败时，日志会指出具体原因。

### 后台版本更新

管理员可在 **后台 → 系统 → 程序更新** 查看当前版本和最新版本，有可用更新时点击“更新到 v…”。进入页面会自动检查尚未取得的版本信息，也可手动检查或刷新进度。默认管理员就能操作，普通用户无法访问。

更新会先完成检查再应用，保留账号、设置和已登记的本机定制。更新期间页面可能短暂重连，请等待完成；失败可根据提示重试。

使用官方 Git 源码部署时，Windows 和 Linux 共用 Node.js 启动器管理更新，无需打开 tmux。请保留 Git、项目指定版本的 pnpm 和原数据目录。如果当前版本仍要求原 tmux 窗格，先按下方源码部署流程升级一次并重启，后续版本即可从网页安装。

启动器会在原仓库的 `tmp/panel-releases/` 内准备新版，校验上游提交与发布标签、安装依赖并构建面板。请勿把该目录当成临时缓存清理。切换前会检查账号能否交接。新版没有通过启动和健康检查时会尝试恢复旧版。以后仍按原命令启动，面板显示实际运行的版本。若源码有未提交的修改、账号无法安全交接或发布标签与上游不一致，先解决提示中的问题再试。

已有特殊托管或定制部署沿用原有更新机制。Docker 或打包部署继续按对应方式更新。

### 更新源码部署

以下命令适用于还没用面板安装过更新的源码目录。先停止当前服务，再拉取代码、安装依赖并重新构建。Windows 可使用 PowerShell。

```bash
git pull --ff-only
pnpm install --frozen-lockfile
pnpm build:web
node --env-file=.env core/client.js
```

如果原来由服务管理器传入环境变量，继续使用原启动命令。已经通过面板安装过更新时，请继续使用网页更新，避免在服务运行期间切换原仓库。需要切回手动维护时，先停服并备份数据目录，确认手动部署的版本包含数据目录中 `portable-active.json` 记录的提交，安装依赖并成功构建后，再把该文件改名留存，按原命令启动并核对版本。切换失败时保留原仓库和运行目录即可恢复备份。

<a name="-docker-部署"></a>

<a name="docker-部署"></a>

## 🐳 Docker 部署

需要 Git 和 Docker Compose。先克隆仓库并进入目录：

```bash
git clone https://github.com/Xb-Fishing/qq-farm-evolution.git qq-farm-bot
cd qq-farm-bot
```

首次部署时，在仓库根目录创建 `.env`，将密码占位符替换为自己的密码；用户名和密码遵循上面的初始化规则：

```dotenv
FARM_ADMIN_USERNAME='farm_admin'
FARM_ADMIN_PASSWORD='<your-strong-password>'
```

使用单引号包裹密码，避免 `$` 等字符被展开。已有管理员的部署可省略这一步。

构建并启动：

```bash
docker compose up -d --build
```

更新已有部署时，先执行 `git pull --ff-only`，再执行上述构建命令。

查看状态和日志：

```bash
docker compose ps
docker compose logs -f
```

修改 `.env` 后执行 `docker compose up -d --build --force-recreate`；仅执行 `docker compose restart` 不会更新容器环境。宿主机已导出的同名变量优先于 `.env`，如需改用 `.env`，先执行 `unset FARM_ADMIN_USERNAME FARM_ADMIN_PASSWORD`。

默认映射：

| 用途 | 端口或目录 |
| --- | --- |
| 管理面板 | `3007` |
| 持久化数据 | 仓库上级目录的 `data/`，挂载到容器 `/app/core/data` |

从旧版升级后，执行 `docker compose up -d --build --force-recreate` 让新端口配置生效。用 `docker compose ps` 检查管理面板的端口映射。只重启旧容器会保留旧的端口映射。

默认配置只发布管理面板端口。QQ、微信扫码和填码登录都不需要额外映射。已使用独立代理的部署请保留自己的本机配置。

<a name="-nas-部署"></a>

<a name="nas-部署"></a>

## 📦 NAS 部署

群晖 DSM、飞牛 fnOS、威联通 QTS 等支持 Docker Compose 的 NAS，请按 [NAS 部署指南](docs/NAS_DEPLOY.md) 操作。文档包含：目录规划、`.env` 生成、端口与数据挂载、`docker compose up -d --build` 启动、健康检查、用户注册与管理员到期设置、备份恢复和常见问题，以及不用 Docker 时的 Node.js 源码部署和 systemd 示例。

<a name="-登录方式"></a>

<a name="账号登录"></a>

## 🔑 账号登录

### QQ 扫码与单账号恢复

在「添加账号 → QQ扫码」获取二维码，用手机确认后核对自动填入的表单，再保存账号。新功能默认关闭。

管理员可以在「设置 → 用户管理 → 扫码」配置 NapCat。请使用独立、未登录的实例，确保 WebUI 和取码服务对应同一个实例。每次只接受一个扫码任务，成功取码后会请求重启该实例。取消或重启未确认时，请先检查该实例的登录状态。

对已有的 QQ 账号，管理员还可以在「编辑账号 → QQ扫码」配置单账号 HTTPAPI。请确认服务只对应当前账号，使用 HTTPS 或可信本地网络，填写完整的 send_packet 小程序取码地址。开启后，允许自动登录的账号会在掉线时尝试恢复。「取码并启动」会先保存修改，再为当前账号提交启动或重启。实际连接结果以账号状态为准。

地址、Token 和签名存放在本机数据目录，请限制目录和备份的访问权限。配置接口不回显密钥或完整取码地址。地址不变时留空沿用，换地址需重新填入对应密钥。

#### 可选授权网关

未启用 NapCat 或非管理员扫码时可使用独立授权网关。管理员在面板保存的网关配置优先，未保存时沿用环境变量。

此功能默认关闭。面板提供网关接入，需要部署者另行准备兼容的 QQ/NapCat 授权服务；当前程序不负责安装或托管该服务。原有手动填码和萌卡 NT 入口继续可用。

在面板服务的启动环境中配置以下变量，再重启面板服务：

| 变量 | 配置 |
| --- | --- |
| `FARM_QQ_AUTH_ENABLED` | `1` 启用；默认关闭 |
| `FARM_QQ_AUTH_ENDPOINT` | 可信授权网关的根地址，使用 HTTPS；同一运行环境的回环地址可使用 HTTP |
| `FARM_QQ_AUTH_SIGNATURE` | 与网关一致的独立随机签名，至少 32 字符；不得使用上游默认值 |

源码启动需导出环境变量，或由进程管理器注入；仅创建 `.env` 不会自动加载。Docker 部署可在 `.env` 设置这些变量后重新创建容器。环境变量中的网关地址和签名仅留在服务端。通过面板修改时请使用可信的管理连接，避免把这些配置提交到 Git。

网关须提供带 `X-API-Signature` 鉴权的四个 POST 接口：`/api/qq/login/qrcode`、`/api/qq/login/status`、`/api/qq/miniapp/code` 和 `/api/qq/logout`；取码接口须在原生 QQ 注销成功后才返回成功。一台网关同时处理一个扫码流程，任务超时或取消未确认时请等待清理。扫码取码不会自动添加账号或替换已有连接。


### 萌卡 NT

「添加账号 → 萌卡 NT」提供专用桥接地址。使用支持**面板账号密码和 Token**的 QQ 农场 Code 桥接插件，在萌卡里登录 Android QQ，将农场服务器地址填为页面提供的专用地址（默认隐藏，可主动复制；请勿公开）（以 `/mengka-nt` 结尾），使用本面板用户名和密码，然后推送一次。

首次新增账号会自动启动；已有在线账号只更新 Code，保持原连接。同一 Code 不重复处理。已开启自动登录的账号确认离线后，可用新 Code 恢复连接；手动停用的账号保持停用。原有账号权限和数量限制仍生效。此方式依赖萌卡宿主取码，不在面板保存 QQ 密码，也不兼容只支持访问 Code / Cookie 的插件。

<a name="-微信扫码登录"></a>

### 微信扫码

在「添加账号 → 微信扫码」获取二维码，用微信扫码并确认授权。登录流程已内置，无需单独部署扫码服务。

微信授权失效时需要重新扫码。用户设置中提供可选的微信重扫提醒，默认关闭；需配置自己的 Bark Key，并确保手机能访问面板地址。提醒不会代替微信授权。

### 手动填码

在「添加账号」选择对应平台，填写登录 Code，也可粘贴包含 Code 的游戏 WebSocket 地址。

### 手机抓包

1. 在系统设置中启用抓包登录。
2. 进入「添加账号 → 抓包登录」，按页面提示安装并信任证书、配置手机 Wi-Fi 代理。
3. 完全关闭并重新打开 QQ 农场，等待获取 Code。
4. 抓取完成后关闭手机 Wi-Fi 代理。

### 所有者登录

一个所有者可在面板管理自己的多个农场账号。

已有单一管理员的实例继续使用原账号。旧实例有多个管理员时，在启动环境中用 `FARM_ADMIN_USERNAME` 指定其中一个作为所有者，继续使用该账号原有密码。

<a name="常用命令"></a>

## 每日定时催熟并收获

在「设置 → 自动控制」的「定时催熟并收获」中开启当前账号的计划，选择北京时间并保存。每天到点自动检查自己的全部地块，已成熟的直接收获；生长期作物使用已有有机肥，确认成熟后立即收同一块地。未达到成熟条件的作物继续留田。服务端未确认施肥进展时会停止追加，计划本身不会购买肥料。

计划默认关闭，与常规施肥策略独立。暂停或静默时跳过，离线错过的计划当天不补跑。联动小号仍按「大号先偷、小号后收」执行。卡片显示下次执行时间和最近一次的施肥、收获结果。

## 账号收获关联

在「设置 → 账号管理」打开小号卡片的「收获关联」，选择同属主、同平台的大号并保存。一个大号可以关联多个小号。两号须能在游戏里互访；要自动偷取，请开启大号的好友巡查和偷菜，以及小号的自动巡田和收获。

小号会通知大号哪些地块成熟，并逐块核对当前这茬作物的采摘者。只有土地记录中出现关联大号，小号才收该块地。大号离线、无资格或被保护的作物一直不能偷时，小号会等待。需要恢复普通收获时，在小号卡片解除关联。

大号关闭自动种植且巡田发现空地时，在线小号会收到帮种提醒。官方游戏的四级密友可在开启「帮收帮种」权限后，用自己仓库的可选种子替密友补种。当前选种和确认扣种在官方游戏内完成。

## 📋 自动控制的日志与今日事件

首页的「运行日志」展示自动控制配置变化、查询内容、等待或跳过原因，以及执行进度和结果；事件筛选中可选任务/奖励、化肥、土地、出售、商城、好友互动和奶茶等分组。重复查询限频，实际动作和告警继续保留。

「今日事件」按功能分类，只新增已确认执行的操作结果；查询、等待、未执行的跳过及“已经领过”不算新动作。原有收菜、偷菜和重要异常仍保留，按北京时间切日，展示当天最近 200 条，可下载脱敏日志。

## 🛠️ 常用命令

| 命令 | 用途 |
| --- | --- |
| `pnpm dev:core` | 启动后端和已构建的面板 |
| `pnpm dev:web` | 启动前端开发服务器 |
| `pnpm build:web` | 构建前端 |
| `pnpm lint` | 检查前后端代码 |
| `pnpm -C core test` | 运行后端测试 |

<a name="数据备份"></a>

## 🧺 数据与备份

源码部署默认使用 `core/data/`；Docker 部署使用上表中的持久化目录。升级前请备份数据，妥善保管账号和登录凭据，不要将数据目录、`.env`、日志或密钥提交到公开仓库。

<a name="-使用文档"></a>

<a name="文档"></a>

## 📖 继续逛逛

- [AI 自动安装指南](AGENTS.md)
- [更新记录](docs/CHANGELOG.md)
- [活动适配说明](core/docs/activity-update-runbook.md)
- [TSDK/WASM 更新手册](core/docs/tsdk-update-runbook.md)

## 贡献者

- [YepYuYu](https://github.com/YepYuYu) 提出了默认账号方案的重登设置修复。[PR #40](https://github.com/Xb-Fishing/qq-farm-evolution/pull/40)
- [736456849](https://github.com/736456849) 提出了概览和移动端导航优化，移动端侧栏修复已被采纳。[PR #42](https://github.com/Xb-Fishing/qq-farm-evolution/pull/42) · [PR #43](https://github.com/Xb-Fishing/qq-farm-evolution/pull/43)

---

<div align="center">

<img src="core/src/gameConfig/seed_images_named/40021_Crop_21_Fruit.png" height="48" alt="活动作物图标"> &nbsp;
<img src="core/src/gameConfig/seed_images_named/41435_Crop_1435_Fruit.png" height="48" alt="作物果实图标"> &nbsp;
<img src="core/src/gameConfig/seed_images_named/42254_Crop_2254.png" height="48" alt="作物图标">

**一块小田，一点期待。🌿**

感谢上游开源项目和每一位参与贡献、反馈的使用者。

</div>
