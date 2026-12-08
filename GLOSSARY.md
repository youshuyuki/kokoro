# Kokoro

个人效率 Agent 的核心领域，负责把 **Owner** 在日常高频聊天场景中随手收集的碎片信息与想法，转化为 **Workspace** 中可沉淀、可回溯、可执行的知识与行动闭环。

## Language

**Owner**:
Kokoro 服务的唯一人类个体，所有 **Capture**、**Directive** 与个人 **Profile** 均归属于此人。
_Avoid_: 用户、大号、管理员、User

**Channel**:
外部即时通讯触点（初始为 **Owner** 与个人 QQ 小号的私聊窗口），仅负责零摩擦输入、接收 **Directive** 以及按需投递 **Digest** 与通知，不承担长期存储职责。
_Avoid_: 聊天窗口、小号、客户端、Bot 账号

**Workspace**:
独立于任何 **Channel** 存在、由 Kokoro 自动维护的持久化知识与档案空间，是所有已消化 **Capture**、**Task** 与 **Profile** 的唯一事实来源；日常无需 **Owner** 手工整理分类或维护看板，仅在检索历史或调试观测时供查阅。
_Avoid_: 聊天记录、数据库、网盘、待办看板

**Capture**:
**Owner** 在短时间内随手转发或记下的一组关联原始素材（如视频链接、截图、合并转发聊天记录，以及紧跟其后的个人感触与批注），在语义上合并为一条待后台消化的单元，默认不期待即时回复。
_Avoid_: 消息、转发、笔记、素材、Message

**Directive**:
**Owner** 主动发起的明确提问、检索或行动指令，与被动收集的 **Capture** 相对，通常期待即时响应或明确的后台 **Task** 启动。
_Avoid_: 对话、聊天、Prompt、命令

**Task**:
在 **Workspace** 中由对话触发并由 Kokoro 自动托管的一项后台工作（如显式提醒、联网深挖调研或自动衰减的软性意图），无需 **Owner** 手工维护看板状态，其完成状态独立于是否向 **Channel** 发送通知。
_Avoid_: 任务消息、待办看板、Job、Action

**Digest**:
应 **Owner** 按需拉取时生成的精华合并汇报，将上次查看以来新消化的 **Capture**（含原链、核心结论与 **Owner** 当时的批注）及后台 **Task** 结果打包投递到 **Channel**，消费完即走、零状态维护。
_Avoid_: 日报、定时推送、消息列表

**Attention Gate**:
位于执行结果与 **Channel** 之间的打扰门控机制，决定某项完成的 **Capture** 或 **Task** 是静默留在 **Workspace** 还是破例主动通知 **Owner**，并从根本上禁止固定周期的骚扰式推送。
_Avoid_: 推送定时器、通知模块、自动回复器

**Profile**:
存储在 **Workspace** 中、对 **Owner** 完全透明且可直接修改的长期个人画像，记录其关注领域、当前项目、总结风格偏好与打扰阈值。
_Avoid_: System Prompt、用户配置、黑盒记忆
