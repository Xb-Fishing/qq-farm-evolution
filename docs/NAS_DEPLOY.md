# NAS 部署指南（Docker Compose）

本文适用于群晖 DSM、飞牛 fnOS、威联通 QTS 等支持 Docker Compose 的 NAS。目标是部署一个可访问、可登录的管理面板，并启用「用户名 + 密码 / 邀请码 / 管理员审核」的用户注册功能。

> 默认管理面板端口为 `3007`。下文以 `/vol1/1000/docker` 作为 NAS 的 Docker 共享目录示例，请按自己的实际路径替换。

## 1. 准备

- 已安装 Docker 和 Docker Compose v2（SSH 中可执行 `docker compose version`）。
- 已安装 `git`（没有也可以直接用 GitHub 的 Download ZIP 上传到 NAS）。
- NAS 能访问 GitHub；如果下载较慢，可以先在电脑上下载仓库压缩包再上传。
- 确认 `3007` 没有被其他服务占用：`ss -lntp | grep 3007`。

## 2. 获取代码

SSH 登录 NAS 后执行：

```bash
mkdir -p /vol1/1000/docker
cd /vol1/1000/docker
git clone https://github.com/shuaigeda/qq-farm-evolution-Second-Edition.git qq-farm-bot
cd qq-farm-bot
```

如果要部署包含「用户注册与到期管理」的开发分支：

```bash
git checkout feat/user-registration-expiry
```

## 3. 准备管理员配置

首次部署必须在仓库根目录创建 `.env`（`.env` 已被 `.gitignore` 忽略）。下面命令会生成随机强密码，并把文件权限设为仅当前用户可读：

```bash
cd /vol1/1000/docker/qq-farm-bot
umask 077
printf "FARM_ADMIN_USERNAME='farm_admin'\nFARM_ADMIN_PASSWORD='%s'\n" "$(openssl rand -base64 24)" > .env
chmod 600 .env
```

打开 `.env` 记下生成的密码并妥善保存（不要发到聊天、不要提交到 Git）。管理员用户名要求 3–32 位英文字母、数字或下划线；密码要求 6–128 位且至少包含大写字母、小写字母、数字、特殊符号中的两类，不能是常见弱口令。

已有管理员的数据目录不要重新创建管理员，也不要覆盖旧 `.env`。把旧数据目录和 `.env` 原样挂载回来即可继续使用。

可选配置（`.env` 或 Docker Compose 环境变量）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `FARM_ADMIN_USERNAME` | 空 | 仅首次初始化管理员时使用 |
| `FARM_ADMIN_PASSWORD` | 空 | 仅首次初始化管理员时使用 |
| `FARM_REGISTRATION_ENABLED` | `1` | 设为 `0` 可关闭公开注册入口 |
| `FARM_DATA_DIR` | `/app/core/data` | Docker 容器内的数据目录 |

## 4. 修改端口与数据挂载（可选）

仓库根目录的 `docker-compose.yml` 默认创建 `qq-farm-bot` 容器，并把管理面板映射为宿主机 `3007`、数据挂载到仓库上级 `../data`（即 `/vol1/1000/docker/data`），挂载到容器的 `/app/core/data`。

如果 `3007` 已占用，只需改**冒号左边**的宿主机端口：

```yaml
ports:
  - "13007:3007"   # 浏览器访问 NAS-IP:13007
```

为了把数据放在明确的位置，建议在 NAS 上先建目录，再把 `volumes` 改成绝对路径：

```bash
mkdir -p /vol1/1000/docker/qq-farm-data
```

```yaml
volumes:
  - /vol1/1000/docker/qq-farm-data:/app/core/data
```

不要把数据目录放在会丢失的临时目录，也不要使用 `docker compose down -v` 删除数据卷。

## 5. 构建并启动

在 `/vol1/1000/docker/qq-farm-bot` 目录执行：

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail=100
```

看到 `admin panel started` 后验证健康检查：

```bash
curl http://127.0.0.1:3007/api/health
```

返回 JSON 中包含 `"ok":true` 即服务正常。然后浏览器访问 `http://<NAS 的局域网 IP>:3007`，用 `.env` 中的管理员账号登录。

> 如果使用了 13007 之类的自定义端口，访问时也改相应端口。远程访问需要自己在路由器/反向代理上做安全配置（建议 HTTPS，不要直接把 3007 暴露到公网）。

## 6. 用户注册与管理员操作

登录页新增「注册账号」入口，注册流程：

1. **用户名 + 密码**：在登录页点击「注册账号」，填写用户名、密码和确认密码。未填邀请码时，账号进入「待审核」，不能登录。
2. **邀请码**：管理员在「后台 → 用户 → 注册邀请码」生成并复制邀请码。用户在注册页填入邀请码后自动通过审核，直接获得 7 天有效期。
3. **管理员审核**：管理员在「后台 → 用户 → 待审核注册申请」中点击「通过」或「驳回」。通过后，新用户默认到期时间为审核通过后 7 天。

管理员还可以在「后台 → 用户」中给普通用户设置到期时间：

- `30天`、`60天`、`90天`、`半年`（180 天）、`一年`（365 天）、`永久`（无到期时间）。
- 设置会从点击那一刻重新计算到期时间。到期后该用户无法登录，已登录的会话也会在后续请求中被拒绝，需要管理员重新设置到期时间。
- 状态说明：`待审核` = 等待管理员审核；`正常` = 有效；`已过期` = 到期时间已过；`已驳回` = 管理员拒绝；`已禁用` = 被停用。

普通用户只能看到自己名下的农场账号；管理员可以看所有账号。公开注册可通过 `FARM_REGISTRATION_ENABLED=0` 关闭，关闭后只有管理员后台仍可生成邀请码和审核用户。

## 7. 常用运维命令

```bash
cd /vol1/1000/docker/qq-farm-bot

# 查看状态
docker compose ps

# 查看日志（Ctrl+C 退出）
docker compose logs -f --tail=200

# 停止 / 启动 / 重启
docker compose stop
docker compose start
docker compose restart

# 更新代码后重建
git pull --ff-only
docker compose up -d --build --force-recreate

# 修改 .env 后让环境变量生效（仅 restart 不会更新容器环境）
docker compose up -d --build --force-recreate
```

## 8. 数据备份与恢复

数据目录包含 `users.json`、`invite-codes.json`、`admin-sessions.json`、`login-logs.json` 和 `store.json` 等文件，务必定期备份：

```bash
tar -czf "qq-farm-bot-backup-$(date +%F).tar.gz" \
  /vol1/1000/docker/qq-farm-bot/.env \
  /vol1/1000/docker/qq-farm-data
```

恢复时停止容器 → 覆盖回原路径 → 启动容器。不要只备代码不备数据目录。`.env` 与数据目录包含登录凭据，请限制访问权限（`chmod 600 .env`，目录 `chmod 700`）。

## 9. 常见问题

| 问题 | 处理 |
| --- | --- |
| `address already in use` | 改 `docker-compose.yml` 左侧宿主机端口，如 `13007:3007` |
| `docker compose up` 一直构建失败 | 看 `docker compose logs --tail=200`；确认 Docker daemon 可用和网络能访问 npm registry |
| 打不开登录页 / `web build not found` | 没构建前端：在仓库目录执行 `docker compose up -d --build`，不要只 `docker compose start` |
| `/api/health` 不是 200 | `docker compose logs --tail=200` 看启动错误；确认端口和挂载目录权限 |
| 注册后登录提示「账号正在等待管理员审核」 | 管理员用有 `admin` 角色的账号登录 → 后台 → 用户 → 待审核 → 通过 |
| 注册提示「用户注册已关闭」 | 从 `.env` 删除 `FARM_REGISTRATION_ENABLED=0` 后重建容器，或设为 `1` |
| 忘记管理员密码 | 先备份数据目录；不要在不知道原数据的情况下删除 `users.json`。只有确认全新安装才按第 3 步重新初始化管理员 |

## 10. 不使用 Docker 的源码部署（补充）

如果没有 Docker，可在 NAS 上用 Node.js 24 LTS 直接运行。推荐用 nvm 安装到用户目录，不覆盖系统工具：

```bash
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.nvm/nvm.sh
nvm install 24
corepack enable
corepack prepare pnpm@10.30.2 --activate

cd /vol1/1000/docker/qq-farm-bot
pnpm install --frozen-lockfile
pnpm build:web
node --env-file=.env core/client.js
```

要长期运行，可交给 NAS 的服务管理器（如 systemd / 飞牛自带的进程守护），并记录工作目录和日志位置。示例 systemd 单元（路径按实际修改）：

```ini
[Unit]
Description=QQ Farm Bot
After=network.target

[Service]
Type=simple
WorkingDirectory=/vol1/1000/docker/qq-farm-bot
EnvironmentFile=/vol1/1000/docker/qq-farm-bot/.env
ExecStart=/usr/local/bin/node --env-file=.env core/client.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

安装后用 `systemctl daemon-reload && systemctl enable --now qq-farm-bot`，再用 `curl http://127.0.0.1:3007/api/health` 验证。
