# 基于 TypeScript 自研轻量核心直连 NapCat OneBot 11，而非套壳通用 QQ 机器人框架

我们决定不基于 AstrBot、NoneBot2 或 Koishi 等通用 QQ 聊天机器人框架写插件，而是直接使用 TypeScript（Node.js）编写轻量的 Kokoro 核心服务，通过 OneBot 11 WebSocket 直连 NapCat，并以单机 SQLite + 本地可读 Markdown 文件作为持久化层。这样既避免了与通用“群聊问答插件框架”的默认即时回复模型冲突，又让熟悉 TypeScript 的 Owner 能轻松读懂并维护全部前后端代码，同时保持迁移到低配 VPS 时的极简运维（单目录搬家）。

## Considered Options

- **基于 Python 自研核心**：与 `yt-dlp` 及部分 AI 脚本生态贴合度更高，但 Owner 日常主力语言为 TypeScript，长期维护和与可选 Web 调试观测页面共享类型模型的效率不如 TypeScript。
- **在 AstrBot / NoneBot2 / Koishi 上开发插件**：初期省去连接层代码，但框架围绕命令式群聊问答设计，强行改造出“短时防抖聚合 + 静默消化管线 + 独立 Attention Gate + 文件优先 Profile”反而会产生框架摩擦。

## Consequences

- **媒体工具通过进程/插件解耦**：B 站音视频与字幕抓取仍可复用成熟的 `yt-dlp` 独立二进制（或直接调用公开接口与可插拔 MCP 工具），TypeScript 核心仅做编排，不重造下载轮子。
- **全栈统一与极简运维**：后端核心与只读档案/观测 Web 界面共享 TypeScript 类型；SQLite + Markdown 无外部数据库容器依赖，开发期在 Windows 本地运行，后期可通过 Docker Compose 整体平移至 VPS。
