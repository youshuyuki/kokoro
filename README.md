# Kokoro V1

个人效率 Agent 核心：将 **Owner** 在日常高频 QQ 场景中随手收集的链接、QQ 合并记录、截图与零散批注，经由独立 **Channel** 静默汇入本地 **Workspace**，在后台分级消化沉淀为可检索知识档案，并通过按需拉取 **Digest**、即时 **Directive** 与受 **Attention Gate** 管控的后台 **Task** 完成闭环。

- **零外部存储服务与零 GPU 依赖**：采用 Node.js 24 原生 SQLite（WAL + FTS5 trigram）与可读 Markdown（含唯一事实来源 `PROFILE.md`），推理、视觉理解与语音转写均走 OpenAI 兼容三档云端端点（`router` / `main` / `asr`）。
- **单目录收敛与零痛迁移**：全部持久状态严格收敛在单一宿主机 `./data` 目录内，支持先在 Windows 本机日常运行，后续直接复制目录迁移至 24/7 无头低配 Linux VPS。

---

## 核心领域概念

| 术语 | 含义 |
| --- | --- |
| **Owner** | 唯一受白名单允许与 Kokoro 交互的人类个体，所有数据与 **Profile** 归属此人。 |
| **Channel** | 外部即时通讯触点（默认通过 NapCat OneBot 11 挂载个人 QQ 账号的私聊通道），不承担长期存储。 |
| **Workspace** | 独立持久化知识空间（`kokoro.db`、Markdown 档案、`PROFILE.md`、`tmp/`），所有记忆的唯一事实来源。 |
| **Capture** | **Owner** 在短防抖窗口内发出或引用的关联内容与原始批注，默认完全静默收录、零刷屏回复。 |
| **Directive** | **Owner** 主动发起的提问、历史检索、`#N` 追问、画质复核、**Profile** 修改或定时提醒指令。 |
| **Task** | 后台全自动托管的工作（显式定时提醒、多步联网深挖调研、自动衰减软性意图），无需人工看板。 |
| **Digest** | 应 **Owner** 触发词（如 `看看` / `今天攒了啥`）按需投递的合并汇报，投递后自动推进内部阅读书签。 |
| **Attention Gate** | 独立的打扰门控层：禁止固定周期轮询推送，校验免打扰时段（默认 `23:00–08:30`）与每日自主打扰上限（默认 `2` 次/日），超额或静默结果自动留存至下次 **Digest**。 |
| **Profile** | 存储在 **Workspace** 中的透明 Markdown 文件（`PROFILE.md`），可直接编辑并实时生效。 |

---

## 单目录持久化布局

无论本地运行还是 Docker Compose 部署，所有运行状态均收敛在 `./data` 目录内，目录之外无隐式状态残留：

```text
./data/
├── kokoro/                  # Kokoro Workspace 根目录（容器内固定挂载至 /app/data）
│   ├── kokoro.db            # SQLite 主库（Capture、FTS5 索引、书签游标、Task、Attention Gate 审计日志、Token 用量）
│   ├── kokoro.db-wal        # WAL 预写日志（优雅停机时自动 checkpoint 合并回主库）
│   ├── kokoro.db-shm        # SQLite 共享内存索引（运行期临时文件）
│   ├── PROFILE.md           # 长期个人画像（关注领域、在研项目、总结风格、免打扰时段、每日上限、变更记录）
│   ├── captures/            # 按 YYYY-MM 归档的可读 Capture Markdown 文件
│   ├── tasks/               # 后台深挖调研 Task 产出的 Markdown 报告
│   ├── tmp/                 # yt-dlp / ffmpeg 临时目录（提取完毕自动清理）
│   └── cookies.txt          # （可选）B 站字幕登录凭证
└── napcat/                  # NapCat 协议端配置与登录态
    ├── config/              # webui.json、onebot11_<qq>.json
    └── qq/                  # NTQQ 会话缓存（重建容器免重复扫码）
```

---

## 环境变量模板（`.env`）

从 `.env.example` 复制生成 `.env`，关键配置项说明如下：

| 分组 | 变量名 | 默认值 | 说明 |
| --- | --- | --- | --- |
| **Owner** | `KOKORO_OWNER_IDS` | *(必填)* | 逗号分隔的 **Owner** QQ 号白名单，非白名单来源直接静默丢弃 |
| **Workspace** | `KOKORO_DATA_DIR` | `./data/kokoro` | **Workspace** 唯一根目录（Docker Compose 内强制设为 `/app/data`） |
| | `KOKORO_DEBOUNCE_MS` | `45000` | **Capture** 短时防抖聚合窗口（毫秒，推荐 `30000–90000`） |
| | `KOKORO_TIMEZONE_OFFSET_MINUTES` | `480` | 本地时区相对 UTC 分钟偏移（`480` 为 `UTC+8`）；Linux 容器务必显式设置 |
| **Channel (NapCat)** | `ONEBOT_WS_URL` | `ws://127.0.0.1:3001` | OneBot 11 Forward WebSocket 地址（Compose 内自动覆写为 `ws://napcat:3001`） |
| | `ONEBOT_ACCESS_TOKEN` | *(空)* | NapCat WebSocket `Authorization: Bearer` 鉴权密钥 |
| | `ONEBOT_SELF_ID` | *(空)* | 可选指定协议端 QQ 号（用于构造 **Digest** 合并节点） |
| | `ONEBOT_CHANNEL_ID` | `qq-napcat` | **Channel** 逻辑标识 |
| | `NAPCAT_QUICK_PASSWORD_MD5` | *(空)* | 可选 QQ 密码 32 位小写 MD5；快速登录票据过期时用于自动回退登录（建议通过本地启动面板写入 `.env`） |
| **三档云端模型** | `OPENAI_BASE_URL` / `OPENAI_API_KEY` | `https://api.openai.com/v1` | 共享回退地址与密钥 |
| | `KOKORO_ROUTER_BASE_URL` / `_API_KEY` / `_MODEL` | `gpt-4o-mini` | 路由档：意图判定、**Profile** 增量提取、**Attention Gate** 评估 |
| | `KOKORO_MAIN_BASE_URL` / `_API_KEY` / `_MODEL` | `gpt-4o` | 主推理/多模态档：摘要、截图/关键帧视觉理解、问答与深度调研 |
| | `KOKORO_ASR_BASE_URL` / `_API_KEY` / `_MODEL` | `whisper-1` | 云端 ASR 档：无字幕 B 站视频音轨转写（`/v1/audio/transcriptions`）；无语音转写端点时留空即可跳过音频下载 |
| **媒体提取** | `KOKORO_YTDLP_PATH` / `KOKORO_FFMPEG_PATH` | 系统 `PATH` | 独立 `yt-dlp` 与 `ffmpeg` 可执行路径（镜像内预设 `/usr/local/bin/yt-dlp` 与 `/usr/bin/ffmpeg`） |
| | `KOKORO_BILIBILI_COOKIES_FILE` | *(空)* | 可选 B 站 cookies 文件路径（容器内建议使用 `/app/data/cookies.txt`） |
| | `KOKORO_YTDLP_TIMEOUT_MS` / `KOKORO_YTDLP_TEMP_DIR` | `45000` / `<DATA_DIR>/tmp` | 提取超时与临时目录（默认严控在 `KOKORO_DATA_DIR/tmp` 内） |
| **Task 安全护栏** | `KOKORO_RESEARCH_MAX_STEPS` | `22` | 多步深挖调研最大步数（触达上限自动优雅收尾汇总已得线索） |
| | `KOKORO_RESEARCH_REPEAT_FAILURE_LIMIT` | `3` | 连续相同参数失败熔断阈值 |
| | `KOKORO_DAILY_TOKEN_BUDGET` | `200000` | 可选每日全库 Token 上限（触及后中止新增调研步数） |
| | `KOKORO_SOFT_INTENT_DECAY_MS` | `604800000` | 软性探索意图自动衰减周期（默认 7 天） |
| **只读观测台** | `KOKORO_WEB_ENABLED` / `_HOST` / `_PORT` | `true` / `127.0.0.1` / `3210` | 只读历史档案与运行观测 Web 服务（Compose 绑定宿主机 `127.0.0.1`） |

---

## 本地 Windows 启动指南

### 1. 环境准备
- 安装 Node.js `>= 24`（内置 `node:sqlite` 与原生 `.env` 加载）。
- 安装 `yt-dlp` 与 `ffmpeg` 并确保位于系统 `PATH`（或在 `.env` 中配置 `KOKORO_YTDLP_PATH` / `KOKORO_FFMPEG_PATH`）。
- 准备本地 NapCat 实例，并在 `onebot11_<qq>.json` 中确认以下两项关键配置：
  - `"messagePostFormat": "array"`（确保入站字段为结构化段数组而非 CQ 码字符串）
  - `"reportSelfMessage": false`（避免协议端回环上报自身发出的文本）
  - 启用 Forward WebSocket 服务（默认 `3001` 端口，并与 `.env` 中的 `ONEBOT_ACCESS_TOKEN` 一致）。

### 2. 安装与启动（PowerShell）

```powershell
npm install
Copy-Item .env.example .env
# 编辑 .env，填入 KOKORO_OWNER_IDS 与云端模型 API Key
```

开发模式（自动加载 `.env`）：

```powershell
npm run dev
```

或编译后以生产模式运行：

```powershell
npm run build
npm start
```

启动后，只读档案与观测台可通过 `http://127.0.0.1:3210` 访问。

---

## Docker Compose 一键启停指南

`docker-compose.yml` 同时编排 `napcat`（默认 `ghcr.io/napneko/nodenapcat:latest`，可通过 `NAPCAT_IMAGE` 覆盖）与 `kokoro`（基于 `node:24-bookworm-slim` 内置 `ffmpeg` 与独立 `yt-dlp`），全部持久化数据卷收敛于宿主机 `./data/`（NapCat 会话持久化挂载至 `/root/.config/QQ`），且仅向本机 `127.0.0.1` 暴露 Web 端口。

### 1. 准备配置与校验编排

```bash
cp .env.example .env
# 编辑 .env：填写 KOKORO_OWNER_IDS、模型 API Key、ONEBOT_ACCESS_TOKEN 与 KOKORO_TIMEZONE_OFFSET_MINUTES=480

docker compose --env-file .env config
```

### 2. 一键构建并后台启动

```bash
docker compose up -d --build
```

#### Windows 一键启动面板（日常推荐）

如果每次电脑开机都需要手工启动 Docker Desktop、Compose 与检查 QQ 登录，可以直接双击仓库根目录下的 `start-kokoro.bat`（或运行 `npm run launcher`）：

1. 自动唤起本地浏览器面板（仅监听 `127.0.0.1` 随机鉴权口令）；
2. 若 Docker Desktop 尚未打开，自动启动并等待引擎就绪；
3. 自动拉起 `kokoro-napcat` 与 `kokoro-core`；
4. 自动检测 QQ 在线状态：若快速登录或 `NAPCAT_QUICK_PASSWORD_MD5` 回退登录未自动过关，直接在启动面板内嵌实时二维码供扫码（无需另外找 `6099` Token）；
5. QQ 上线并开启 `3001` 端口后，自动确认 `kokoro-core` 握手就绪并给出 `http://127.0.0.1:3210` 控制台入口。

> 提示：可右键 `start-kokoro.bat` -> 「发送到桌面快捷方式」放到桌面一键启动；在面板的「记住密码」折叠栏填入 QQ 密码后，会在本地即时计算为 32 位 MD5 存入 `.env` 的 `NAPCAT_QUICK_PASSWORD_MD5`（不明文落盘），作为断线多日后的回退登录手段。

### 3. 首次登录 NapCat 并确认 OneBot 11 配置

1. 查看 NapCat WebUI 临时登录令牌或控制台地址：
   ```bash
   docker logs kokoro-napcat
   ```
2. 浏览器打开 `http://127.0.0.1:6099/webui`（若在远程 VPS 上，请通过 SSH 隧道映射本地端口：`ssh -L 6099:127.0.0.1:6099 -L 3210:127.0.0.1:3210 <ssh-account>@<vps-host>`），扫码登录用于挂载 **Channel** 的 QQ 账号。
3. 在 WebUI 或 `./data/napcat/config/onebot11_<qq>.json` 中确认：
   - 开启 OneBot 11 WebSocket 服务端（端口 `3001`）；
   - `"messagePostFormat": "array"`；
   - `"reportSelfMessage": false`；
   - 若设置了 `token`，同步写入 `.env` 的 `ONEBOT_ACCESS_TOKEN`。
4. 若修改了协议端配置，重启使双方重新握手：
   ```bash
   docker compose restart napcat kokoro
   ```
5. 查看 Kokoro 运行日志与只读观测台（`http://127.0.0.1:3210`）：
   ```bash
   docker logs -f kokoro-core
   ```

停止服务（安全关闭 SQLite WAL 并保留全部 `./data` 状态）：

```bash
docker compose down
```

---

## Windows → 无头 Linux VPS 单目录平移指南

当需要从日常运行的 Windows 本机迁移至 24/7 在线的无头 Linux VPS 时，只需平移 `./data` 目录与 `.env`，无需任何数据导出脚本：

1. **安全停止本地 Kokoro（确保 SQLite WAL 落盘合并）**
   - 若使用 `npm run dev` / `npm start` 运行：在终端按 `Ctrl+C` 等待进程优雅退出（`runtime.stop()` 会自动执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并关闭 SQLite 连接）。
   - 若本机使用 Docker Compose：执行 `docker compose down`。
   - 同时停止本地 NapCat，避免复制期间会话文件处于写入态。

2. **打包并上传单一 `./data` 目录与 `.env` 到 VPS**
   - 确认本地持久化文件均在 `./data/kokoro/`（含 `kokoro.db`、`PROFILE.md`、`captures/`、`tasks/`，以及可选的 `cookies.txt`）；若希望延续本地 NapCat 登录态，一并包含 `./data/napcat/`。
   - 在 Windows PowerShell 中打包并上传至 VPS（示例目标路径 `/opt/kokoro`）：
     ```powershell
     tar -czf kokoro-migration.tar.gz data .env
     scp kokoro-migration.tar.gz <ssh-account>@<vps-host>:/opt/kokoro/
     ```

3. **在无头 Linux VPS 上解压并以 Compose 拉起**
   ```bash
   cd /opt/kokoro
   # 若尚未拉取代码，先 git clone 仓库到 /opt/kokoro
   tar -xzf kokoro-migration.tar.gz
   # 若使用了 B 站 cookies，确认 .env 中设为容器内路径：KOKORO_BILIBILI_COOKIES_FILE=/app/data/cookies.txt
   # 确认 .env 中 KOKORO_TIMEZONE_OFFSET_MINUTES=480（与 Owner 时区一致）
   docker compose up -d --build
   ```

4. **验证迁移完整性**
   - **历史知识库与 `PROFILE.md`**：通过 SSH 隧道打开 `http://127.0.0.1:3210`，确认历史 **Capture** 时间轴、FTS5 搜索结果与 **Profile** 内容完整存在；在 **Channel** 中向 Kokoro 发送历史追问 **Directive** 验证检索正常。
   - **内部阅读书签游标**：在 **Channel** 中发送 `看看`，确认 **Digest** 仅汇报书签之后的新 **Capture**，不会重复推送迁移前已消费条目。
   - **待触发显式提醒**：在 Web 观测台确认之前创建的未到期显式提醒 **Task** 仍处于 `scheduled` 状态，并在原定本地时间准时送达 **Channel**。

---

## 开发与校验

```bash
npm run typecheck
npm test
npm run build
```
