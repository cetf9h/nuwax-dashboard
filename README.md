# Nuwax 保活控制台（nuwax-dashboard）

针对 Nuwax（女娲智能体平台 `https://agent.nuwax.com`）打造的 **Linux 云电脑保活自愈 + 电源管理 + 每日登录积分监控** 轻量级 Web 控制台。**零第三方 npm 依赖**，开箱支持 Docker / NAS / VPS / 本机部署。

## 核心功能

- **🔑 双通道凭据管理**
  - **账号密码登录**：调用官方 `/api/user/passwordLogin`，支持在服务端开启阿里云人机验证时于前端弹出官方 `AliyunCaptcha` 验证框由用户手动完成验证；本地密码经 AES-256-GCM 加密存储（密钥仅存于 `data/.secret`）。
  - **手动粘贴 Token**：直接粘贴 `ACCESS_TOKEN` / `ticket`，实时通过 `/api/user/getLoginInfo` 校验有效性后落盘 `data/token.txt`（`0600` 权限）。
  - **多账号保存与切换**：可保存多个 Nuwax 账号（Token、加密密码、有效期、绑定的保活目标 `cId`、每日积分状态按账号隔离），面板顶部下拉框一键切换；删除当前账号后自动切换到下一个已保存账号。
- **🐧 Linux 云电脑保活与离线自愈**
  - 自动发现或手动下拉选择会话 `cId`；
  - 顶部「打开控制台」跳转到 Nuwax 会话控制台（`/home/chat/{cId}/{agentId}`，需浏览器已登录对应 Nuwax 账号）；「打开云电脑」通过服务端调用 Nuwax 官方桌面分享接口生成 24 小时临时 `sk` 链接后跳转到 noVNC 桌面，无需浏览器另登录 Nuwax，修复了旧版缺少 `agentId` / 直连鉴权失败导致打不开云电脑的问题；
  - 定时执行 `/api/computer/pod/vnc-status` 状态巡检与 `/api/computer/pod/keepalive` 官方心跳（支持瞬时网络抖动自动重试，不误判掉线）；
  - 检测到容器休眠或未启动时自动调用 `/api/computer/pod/ensure` 拉起恢复，并推送通知。
- **💻 云电脑自定义命令**
  - 在面板中直接向当前保活目标云电脑会话输入并执行自定义 Shell 命令/多行脚本；
  - 复用 Nuwax 官方终端 WebSocket 通道 `/computer/terminal/{cId}/ws`，自动采集 stdout/stderr 与退出码（自动去除 ANSI 控制符，输出上限 256 KB）；
  - 非交互执行（`stdin=/dev/null`），默认超时 30 秒、最长 300 秒；超时会关闭终端会话并中断命令。
- **⏱️ 定时活动任务（模拟人工使用）**
  - 支持按「间隔 ± 随机偏移」定时执行，默认每 180 秒 ±30 秒，避免固定节奏；
  - 自动活动模式随机挑选 2~4 条只读无害命令（`pwd`、`ls`、`cd`、`id`、`whoami`、`date`、`uptime`、`df` 等），不修改文件或服务；
  - 可选「仅自定义命令」或「自动活动 + 自定义」，支持立即执行一次，并在面板显示下次执行时间与上次结果。
- **🎁 每日登录积分监控**
  - 定时刷新 `/api/credit/summary`（总积分 / 活动积分 / 订阅积分 / 增购积分）；
  - 每日按设定时间（默认 `08:05`）触发活跃刷新/重登，跟踪官方「每日登录赠送积分」增量，支持启动补领。
- **⚡ 电源管理**
  - 一键重启云电脑（`/api/computer/pod/restart`，内置 90 秒保护窗口防止重启期间误报）；
  - 支持按天 / 按周定时重启计划（默认关闭，注意云电脑系统盘为临时容器层，非必要不建议定时重启）。
- **🛡️ 面板登录保护 & 通知日志**
  - 内置深色面板登录页（HttpOnly 签名 Cookie 7 天有效 + Basic Auth 双通道 + 暴力破解节流）；
  - 支持企业微信机器人 Webhook 推送（带冷却去重）与 14 天按天滚动 JSONL 日志。

---

## 快速部署

### 方式一：Docker Compose（推荐）

```bash
git clone https://github.com/Alexhang1314520/nuwax-dashboard.git
cd nuwax-dashboard
cp .env.example .env
# 编辑 .env 设置面板登录用户名 NW_PANEL_USER 与强密码 NW_PANEL_PASSWORD
mkdir -p data
docker compose up -d --build
```

启动后访问：`http://127.0.0.1:8591`

> 若在 Linux 宿主机挂载 `./data` 遇到权限问题，确保 `./data` 目录对容器内 `node` 用户（UID `1000`）可写，或通过本地 `docker-compose.override.yml` 指定 `user: "<uid>:<gid>"`。

### 方式二：本机 Node.js 直跑（Node >= 20）

```bash
git clone https://github.com/Alexhang1314520/nuwax-dashboard.git
cd nuwax-dashboard
NW_PANEL_USER=admin NW_PANEL_PASSWORD=your_strong_password node server.js
```

---

## 自定义命令使用说明

1. 先在上方「Linux 云电脑保活」中绑定要操作的云电脑会话 `cId`（云电脑需在线，离线时先点「立即拉起」）。
2. 在「云电脑自定义命令」输入命令或脚本，设置超时时间后点击「执行命令」。
3. 命令在云电脑容器内通过 `bash` 执行，工作目录为会话默认工作区；输出与退出码直接显示在面板中。

> 注意：每次执行使用独立的终端会话（`cd`/环境变量不会跨次保留），需要多步操作请写成多行脚本一次执行。执行结束或超时后会关闭本次终端连接，未脱离终端的后台进程可能随终端会话结束而被回收；需要常驻请使用 `nohup cmd >/dev/null 2>&1 &` 或 `setsid cmd ... &`。该功能会以当前 Nuwax 凭据在云电脑中执行任意命令，请务必开启面板登录保护并妥善保管管理员密码。

## 定时活动任务说明

1. 在「定时活动任务」中勾选「启用定时执行」，设置间隔（默认 180 秒）、随机偏移（默认 ±30 秒）、单次超时和执行内容后保存。
2. 下次执行延迟 = 间隔 + 随机偏移（`-jitter` ~ `+jitter` 秒），每次执行后重新随机；最小延迟 5 秒。
3. 自动活动模式从只读命令池随机挑 2~4 条命令按随机顺序执行；不会写入文件、修改配置或重启服务。需要执行自己的定时脚本时，可选择「仅自定义命令」或「自动活动 + 自定义」。
4. 可使用「立即执行一次」测试当前配置；执行结果和退出码会显示在「云电脑自定义命令」的输出区域。

## 多账号说明

- 多个 Nuwax 账号保存在 `data/accounts.json`（`0600` 权限），每个账号独立保存 Token、加密密码、有效期和保活目标（`cId` / `topic` / `agentId`）；旧版 `data/token.txt` 与 `config.auth` 单账号配置会在首次启动时自动迁移。
- 在面板登录新账号或粘贴新 Token 会自动添加账号并切换；顶部账号下拉框可随时切换。后台保活、自定义命令、定时活动任务、每日登录积分均针对当前激活账号执行，每日积分触发记录按账号隔离。
- 面板登录保护仍是单一管理员密码；这里的「多账号」指多个 Nuwax 平台账号。

---

## 环境变量说明

| 变量 | 说明 | 默认值 |
|---|---|---|
| `PORT` | 监听端口 | `8591` |
| `NW_HOST` | 监听网卡（Docker 内设为 `0.0.0.0`） | `127.0.0.1` |
| `NW_API_BASE` | Nuwax 服务地址 | `https://agent.nuwax.com` |
| `NW_PANEL_USER` | 面板登录保护用户名 | `admin` |
| `NW_PANEL_PASSWORD` | 面板登录保护密码（留空且无哈希则关闭面板登录保护） | 空 |
| `NW_PANEL_PASSWORD_HASH` | `sha256("user:password")` 的 64 位 hex（与明文密码二选一） | 空 |
| `NW_PANEL_HINT` | 设为 `1` 时登录页预填用户名 | 空 |
| `NW_DATA_DIR` | 数据持久化目录 | `./data` |

---

## 目录结构

```text
nuwax-dashboard/
├── server.js            # HTTP 服务入口与 REST API
├── lib/
│   ├── api.js           # Nuwax 平台 API 客户端（带瞬时网络自动重试）
│   ├── auth.js          # 多账号持久化与切换、Token 有效期解析与自动续期
│   ├── keepalive.js     # Linux 云电脑巡检、保活心跳、ensure 自愈与重启
│   ├── terminal.js      # 云电脑自定义命令执行（终端 WebSocket 通道）
│   ├── websocket.js     # 零依赖 WebSocket 客户端（RFC 6455）
│   ├── activity.js      # 定时活动任务（随机偏移调度 + 只读活动命令生成）
│   ├── log.js           # 内存环形日志与 14 天 JSONL 滚动落盘
│   ├── login.js         # 租户配置、账密登录与本地 AES-256-GCM 加密
│   ├── notify.js        # 企业微信 Webhook 推送（带冷却去重）
│   ├── panelauth.js     # 面板登录保护（Cookie + Basic Auth + 节流）
│   ├── power.js         # 定时重启计划
│   ├── scheduler.js     # 每日登录积分调度器
│   └── sysmon.js        # 部署机 CPU / 内存 / 运行时长监控
├── public/
│   ├── index.html       # 深色控制台前端（单页零构建）
│   └── login.html       # 面板登录页
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

## 安全提示

- 所有敏感文件（`.env`、`data/`、`docker-compose.override.yml`）均已被 `.gitignore` 排除，切勿手动提交到仓库。
- 公网或反向代理暴露前，务必在 `.env` 中配置 `NW_PANEL_PASSWORD`（或 `NW_PANEL_PASSWORD_HASH`）开启面板登录保护。

## License

MIT
