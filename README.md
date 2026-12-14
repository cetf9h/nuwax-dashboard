# Nuwax 保活控制台（nuwax-dashboard）

针对 Nuwax（女娲智能体平台 `https://agent.nuwax.com`）打造的 **Linux 云电脑保活自愈 + 电源管理 + 每日登录积分监控** 轻量级 Web 控制台。**零第三方 npm 依赖**，开箱支持 Docker / NAS / VPS / 本机部署。

## 核心功能

- **🔑 双通道凭据管理**
  - **账号密码登录**：调用官方 `/api/user/passwordLogin`，支持在服务端开启阿里云人机验证时于前端弹出官方 `AliyunCaptcha` 验证框由用户手动完成验证；本地密码经 AES-256-GCM 加密存储（密钥仅存于 `data/.secret`）。
  - **手动粘贴 Token**：直接粘贴 `ACCESS_TOKEN` / `ticket`，实时通过 `/api/user/getLoginInfo` 校验有效性后落盘 `data/token.txt`（`0600` 权限）。
- **🐧 Linux 云电脑保活与离线自愈**
  - 自动发现或手动下拉选择会话 `cId`；
  - 定时执行 `/api/computer/pod/vnc-status` 状态巡检与 `/api/computer/pod/keepalive` 官方心跳（支持瞬时网络抖动自动重试，不误判掉线）；
  - 检测到容器休眠或未启动时自动调用 `/api/computer/pod/ensure` 拉起恢复，并推送通知。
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
│   ├── auth.js          # Token 持久化、有效期解析与自动续期
│   ├── keepalive.js     # Linux 云电脑巡检、保活心跳、ensure 自愈与重启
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
