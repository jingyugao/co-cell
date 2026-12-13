# Claude ACP 对话顺序审计

审计基线为 master 6021f2de，行号均指改动前。依据为安装包源码和仓库代码，未将推演当成线上抓包。参考本地展示设计 §1、§2 C、§3.1 及双读核查。#175 后的尾窗、折叠和终端完成证据已与早期设计不同。

## 协议边界和实际发射

deploy/box-wrap/runtime-packages.json:18–19 固定 [claude-agent-acp v0.109.0](https://github.com/agentclientprotocol/claude-agent-acp/tree/v0.109.0)，其 package.json 固定 @agentclientprotocol/sdk 2.8.0。deploy/box-wrap/acp/server.mjs:454–476 协商 v1，仅声明 elicitation.form。下表 S 指该 SDK 的 [dist/v1/schema/types.gen.d.ts](https://unpkg.com/@agentclientprotocol/sdk@2.8.0/dist/v1/schema/types.gen.d.ts)，A 指适配器 [src/v1/acp-agent.ts](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.109.0/src/v1/acp-agent.ts)，D 指同版 npm 包 dist，B、N 分别指 deploy/box-wrap/acp 下 server.mjs、native-history.mjs。下列 14 种为 S:2428–2456 完整联合。B:300–306 仅放行两种 agent chunk 和两种工具事件，其他全部丢弃。

|sessionUpdate|协议、发射点与基线偏差|
|---|---|
|user_message_chunk|S:2464–2476，D/sdk-to-acp.js:97–119,162–168,194–217 用用户 uuid。回放与 prompt/steer 已有输入要区分。基线没有独立用户流条目。|
|agent_message_chunk|S:2464–2476，A:6368,6489–6504 将 message_start.id 带到 start/delta。B:326–334 只取 text，整轮按 kind + messageId 或 turn.id 搜索，甲、工具、乙可变成甲乙、工具。|
|agent_thought_chunk|D/sdk-to-acp.js:218–231，与正文共享消息 ID，空 thinking 不发。B:329–334 区分 kind 正确，但思考、正文、思考也会跨块拼接。|
|tool_call|S:2495 起，D/tool-calls/renderer.js:145,378,450。B:337–347 首见决定类型，后到 Bash 声明无法修正占位。|
|tool_call_update|S:140–187,211，D/sdk-to-acp.js:342–407,543–606。参数可分阶段细化，结果按 toolCallId 补丁更新。B:348–366 忽略 content、非字符串命令输出和名称修正，冲突终态可互改。|
|plan|S:2604–2612，D/plans.js:27，发送完整列表，原位替换。基线无计划条目。|
|available_commands_update|A:5120,9428，命令列表，可独立于生成到达。基线无命令状态，不占消息位置合理。|
|current_mode_update|D/session-mode.js:207，模式变更。基线不消费，不参与对话排序。|
|config_option_update|A:8349,9510,9533，配置刷新。基线不消费，不参与对话排序。|
|session_info_update|A:2910,8541，标题等元数据。基线不消费，不应据此重排。|
|usage_update|A:6433,7106，用量快照。基线不消费，不能据此结束轮次。|
|notice|S:2826–2849，D/session-notices.js:13，能力控制的独立通知。当前未声明，不作为 assistant 文本。|
|compaction_update|S:2858–2892，D/context-compaction.js:166,211,309，首次占位，同 compactionId 补丁，未声明 session.compaction，当前无此通道。|
|compaction_summary_chunk|S:2893–2916，D/context-compaction.js:238，同 ID 顺序追加，亦须协商。|

另核对 v1/unstable/schema/types.gen.d.ts:3321–3365 的 plan_update、plan_removed、prompt_suggestions_update、cursor_update、subagent_update、session_message、session_message_chunk，以及 A:8175,8516 的 subagent_spawned、subagent_state_update。它们不在本客户端稳定联合内。未知扩展不创建气泡。

典型发射路径为 load 按历史重放（A:8289–8427）或 new，prompt 后 message_start，content_block_start/delta，工具参数细化及完整帧，tool_result 回写，再有下一消息，最后 prompt 响应。D/sdk-to-acp.js:543–630 的 index 留在上游工具缓存，块结束没有独立 ACP 行。工具、配置、计划、后台结果可交错，不能假定固定总序。S 没有通用 blockId、delta 去重键或跨生产者顺序。消息 ID 能证明消息归属，不能保证整条消息仅一个显示块。按发送者、种类、消息 ID 归并连续文本，以新工具、交互或另一显示块分段。迟到的已知工具补丁只更新原位。相同字符可连续合法出现，断线去重应在快照边界做。

## 轮次、双读与浏览器

- B:61–96,98–121,286–305,322–324,541–580,983–999 先保存 running，锁内处理更新，150ms 合并落盘，重启将中断轮标 failed。load 完才绑定 sessionId，可隔离重放，但执行更新时再找最后 running 可能误领迟到结果。应捕获派发 prompt 的轮，已知工具按会话内唯一 ID 找原主。S:2339 的 end_turn、max_tokens、max_turn_requests、refusal 在平台都结束运行，cancelled 按是否主动取消分 cancelled/failed，RPC 失败为 failed。B:1012–1024 的取消请求本身不构成终态。
- B:369–401,989–993,1085–1107 问题和 steer 用已见条目数定位，后者可乱序确认。跨边界拼接会让回答跑到提问之前。不能用文字猜测 RPC 身份。
- N:127–209 按 JSONL 行及块下标建项，父链和工具 ID 校验结果。terminal 的 completed 是投影默认值，仅 end_turn 有完成时间。N:526–592 以唯一锚、单父链、完整输入校准 steer。N:610–701 以网页项为骨架，来源唯一才扩展，反向锚可错放，最后全局按时间排序可颠倒文件序。B:773–825 仅 Host 双读，Box 使用保存态，通知另按时间插入。无共同锚时跨源只有时间估算。不能凭同刻、同文吸收。
- backend/sessions/manager.ts:1412–1415,1595–1604 已保留 Claude 源序。fe/features/chat/useSessionStream.ts:9–17,577–610 收到 SSE snapshot/state、HTTP 页，sdk 分支不是 Claude ACP。:38–105 直接合并用非空数组覆盖，按 steer ID 无条件过滤。:113–115 又把 ID 当连接证据。:151–273,307–310 分页另走终态子序列检查、问题重定位，running 直接覆盖。:414–415,479,634,644 首次、手动、回调路径策略不同，旧快照可缩短输出或复活终态。应只做一次身份解析、状态推进和有序插入。
- fe/features/chat/ConversationHistory.tsx:29–44 选唯一父轮并按 turns 渲染，折叠键依赖身份。TurnItems.tsx:25–68 以 items 为主序，输入、问题按边界插入，同 ID 请求已隔开工具组。尾槽问题和压缩的相对顺序与中间槽不同，缺时间的子代理按最后正文估算，均无 ACP 归属证据。保留 #175 展示策略，范围限于 Claude 数据归并。

## 验收边界

适配器归并原始增量和原生历史，浏览器归并已投影快照。保持既有分页、折叠、滚动和游标，不增加持久序号或跨请求摘要。旧保存态已拼掉的边界无法无损恢复。真实会话由协调者另验，覆盖网页流式工具前后文本、追加与问题、终端接力、断线重开和上翻时视口稳定。
