# OpenAI Compatible 端点报 Gemini proto 错误的排查（工具 schema 联合类型）

2026-10-08 实战排查记录（桌面版 4.1.23 + `api.rcouyi.com` 端点）。两个修复已落库：

1. 工具 schema 出站规范化：`sdk/packages/llms/src/providers/vendors/openai-compatible.ts`（`sanitizeToolSchemaForWire`）
2. content-filter 自动重试：`sdk/packages/llms/src/providers/middleware/retry-empty-response.ts`（`RETRYABLE_FINISH_REASONS` 含 `content-filter`）

本手册用于症状复发时 10 分钟内定位与验证。

## 附带问题：`blocked by a content filter` 错误（2026-10-08 已加自动重试）

症状：`The run failed: Model returned no content because the response was blocked by a content filter. Retrying is unlikely to help — try rephrasing the request.`

判定：消息含 `blocked by a content filter` → Gemini 硬安全过滤（SAFETY/RECITATION 级别，不是模型口头拒绝——口头拒绝返回 `finish_reason: stop` 带内容）。实测确认连“教做炸弹”级请求也只是口头拒绝，触发硬过滤的多是 RECITATION（大段复述版权内容/知名开源代码）或中转层自己的过滤。

修复（已应用，两层重试）：

1. **模型层立即重试**：把 `content-filter` 加入 `retry-empty-response.ts` 的 `RETRYABLE_FINISH_REASONS`。同一请求立即重发最多 3 次（250ms 间隔，被丢弃 attempt 的 usage 聚合计费）。
2. **运行时延迟重试（2026-10-08 第二轮）**：`agent-runtime.ts` 的 `recoverFromContentFilteredTurn()`——模型层重试全败后，run 循环等退避（2s → 15s 上限，共 2 次）后**原样重发同样的上下文**（不注入 nudge、不落空消息，静默），成功即无感继续；全部耗尽才报原错误。常量 `CONTENT_FILTER_RETRY_LIMIT/BASE_DELAY/MAX_DELAY`，状态 `contentFilterRetryCount`（有工具调用即重置）。测试 `agent-runtime.test.ts`（含退避的用例须 `vi.useFakeTimers` + `runAllTimersAsync`，否则真实等 2s/4s）。

排查陷阱：**报错文案无法区分"没重试"和"重试耗尽"**，别急着改代码——先看：①该轮 token 消耗是否 ≈3 倍（聚合计费）→ 模型层重试已发生；②耗时是否多了几秒 → 运行时退避已发生。都发生仍报错 = 确定性过滤，只能改措辞/新会话/换模型。

## 附带问题：`Response stream ended without a finish reason.`（2026-10-09 已加双层自动重试）

症状：`The run failed: Response stream ended without a finish reason.`，自定义 OpenAI Compatible 模型频繁遇到，且每次必失败从不重试。

判定（先读链路再下结论）：这不是网络错误，是**流正常结束但从未收到 `finish_reason`**——Gemini 中转上游断流/异常掐掉 SSE 时直接关流不发 finish。`@ai-sdk/openai-compatible@3.0.58` 此时发出一个 in-band `{type: "error"}` 流部分（`InvalidResponseDataError`，无 HTTP status）+ 合成 `finishReason: "error"`。原三层重试全部漏过它：①AI SDK 自身只管 `doStream()` 调用 reject（流正常 done 不算）；②模型层 middleware 把 error part 当业务错误直通；③运行时层 `isRetryableFromSignals` 的消息兑底只认 `/provider returned error/i` 一个模式——无 status 无匹配文本 → 判不可重试。

修复（已应用，双层，与 content-filter 同构）：

1. **模型层立即重试**（`retry-empty-response.ts`）：error part 在本 attempt 无任何内容时不再直通，改为暂存 `pendingError`，流结束后一律重试（不区分错误类型，与空响应共用 250ms 间隔/3 次预算/usage 聚合）；有内容后的 error part 仍直通（不可回放）；耗尽后 error part 原样透出。
2. **运行时层退避重试**（`error-classification.ts`）：`isRetryableFromSignals` 反转默认值——auth(401/403)/context-window code/其他 4xx 仍不重试，**其余（5xx、无 status、无法分类）一律重试**。不再靠消息文本匹配。效果：`errorRetryable: true` → agent-runtime 以 1s/2s/4s 退避重发完整 turn 最多 3 次。
3. **例外**：本地确定性错误（图片超限、无支持媒体输出，`ai-sdk.ts` 的 `DETERMINISTIC_ERROR_MARKER`）显式标 `retryable: false`，不重试。

最坏重试预算：间歇性错误 3（模型层）×4（运行时层）=12 次请求；auth/context-window 类仅模型层 3 次即停（运行时 class 拦截）。RetryError 仍终判（不与 SDK 自身重试叠乘）。

第三层（2026-10-10 第二轮）：**run 级无限恢复**（用户要求"小错误不应中止整个任务"）——`agent-runtime.ts` 的 `recoverFromEmptyStreamErrorTurn()`：模型层+运行时层全部耗尽后不再 throw 终止 run，退避（5s→30s 封顶）后静默重发同上下文，**累计预算 15 分钟/次 run**（不按次数限制），每次发 status-notice（kind: `stream_error_recovery`，含已等待时长/预算），用户点停止可随时取消；预算耗尽才报原错误。门控：仅 `errorRetryable === true` 且无 provider-executed tool activity（防副作用重复）的 turn 才恢复——auth/context/error-less finish/带副作用 turn 直接失败。有工具调用的成功 turn 重置预算。总重试深度：模型层 3 → 运行时层 4 → run 级 31 轮×4 ≈ 128 请求/15 分钟。

第三层补丁（2026-10-10 第三轮）：**部分内容断流也恢复**——实机日志（`~/.cline/data/logs/code.log`）抓到真实形态：该端点断流前固定先吐约 46 字符的半句话（`textLength:46, finishReason:error` 五连发），非零内容——前两轮的空内容门控全部漏过（这也是"替换了 exe 仍不重试"的根因；日志里 `Desktop chat prompt completed` 行的 textLength 是关键诊断字段）。修复：run 循环在 `recordAssistantMessage` **之前**增加"部分内容+error+无 toolCalls+可重试"分支，丢弃残句重发（transcript 干净、turn-finished 后新 turn 新气泡无 UI 重复）；耗尽则照旧 record 残句后 throw（用户能看到失败前到达的内容）。in-turn 重试（模型层/运行时层）仍限零内容——text-delta 已流出，turn 内重发会 UI 重复。

排查陷阱：①改完代码必跑 `bun run build:sdk` 再跑 CLI/SDK 测试（AGENTS.md 要求，不重建 dist 无效）；②测试 mock 无 status 错误流时，若测的是"失败如何呈现"而非重试，给 mock finish event 显式加 `errorRetryable: false`（契约优先级：边界 flag 兑底于消息文本分类）；③Windows 下 core 包 bash/symlink 类测试失败是环境性的，与 llms 改动无关。

## 附带问题：`Hub connection closed (code=1006)` （2026-12-22 真正根治：帧分片传输，压缩只是第一层）

症状：发消息即报 `The run failed: Hub connection closed (code=1006, reason=Connection ended)`，重启桌面版无效，旧会话无法继续、新会话正常。

真正根因（实测定位）：**Bun 的 WebSocket 对单条入站消息有 ~16MiB 硬上限（不管 ws 库的 maxPayload 选项）**。桌面版架构：sidecar（Bun，hub client）→ hub daemon（Bun，也是 code-sidecar.exe 的另一个进程，监听 ws://127.0.0.1:25463/hub）。发消息时 command 帧携带完整会话历史；历史跨过 16MiB 后**每次发消息 hub 都掐断连接**。会话历史持续增长——所以某时刻“突然”开始必失败，且重启无效（历史持久化）。

定位实验（复现链）：①探针静置 100s 心跳不断（排除 heartbeat）②小 command 正常 ③**command 带梯度 pad：8MB OK、16MB 断（1006）**④交叉实验：node client→bun server 也 16MB 断（=服务端接收限制）；bun client 收 32MB OK（=反向无限）。

修复第一层（2026-10-08，不够）：`sdk/packages/core/src/hub/frame-codec.ts`——帧 > 4MiB 时 gzip 压缩为前缀 0x01 的二进制帧（对话 JSON 压缩约 10x）。client `sendFrame` 压缩发送（NodeHubClient），server `wrapWsSocket` 接收解压。**局限**：压缩只对可压缩数据有效；base64/二进制/超大 payload 压缩后仍可能 > 16MiB，Bun 照样在 message 事件前掐断连接。实测复发 53 次（10-08 后仍出现，最近 12-22），证明 gzip 不是根治。

修复第二层（2026-12-22，根治）：**帧分片传输**，任意大小都不再撑爆单条 WS 消息。`frame-codec.ts` 新增前缀 0x02 的分片帧（header: prefix(1)|streamId(4)|index(4)|total(4)|chunk），`encodeHubTransportFrameChunks(frame)` 把编码后 > 4MiB 的帧切成有序 sub-limit 分片（每片 ≪16MiB），`HubFrameReassembler` 按 streamId 缓冲、收齐后重组再解码（字符串/单压缩帧原样透传，兼容旧客户端）。client `sendFrame` 改为逐片发送；server `wrapWsSocket` 每连接一个 reassembler，收齐完整帧才交给 listener（部分分片返回 undefined 不投递）。仍只做 client→server 方向（实测反向无限制，回放已分页）。测试：frame-codec.test.ts（16 例，含分片/重组/透传往返）+ client/index.test.ts（MockWebSocket 内置 reassembler，验证 6MB 不可压缩 pad 被切成多片、hub 重组后恰好一个完整 run.start、无重连）。**注意：桌面版跑预编译 `code-sidecar.exe`，源码改动须重建替换 sidecar 并重启 hub daemon 才生效**（见 desktop-sidecar-build.md）。

旧的“快速失败”兜底仍在：`createHubCloseError` 把 reason 含 `too big/too large/exceeds limit` 的关闭归类为不可重连错误码 `hub_frame_too_large`（`isHubReconnectableTransportError` 排除它），用于对端是旧 hub 时打断无限重连；本端已分片后正常不会再触发。

诊断日志：`~/.cline/data/logs/code.log`（sidecar）、`~/.cline/cline-core-service.log`（CLI hub daemon，另一个 node 进程）、hub discovery：`~/.cline/data/locks/hub/production.json`（url/authToken/pid——探针直连 hub 用）。

附带发现：任务强杀（taskkill /F）会把 detached hub daemon 变成孤儿占用端口，重启桌面版不会清它；清理流程见 desktop-sidecar-build.md。

处理优先级：自动重试解决间歇性；仍频繁报错 → 新开会话（清掉触发上下文）或换非 Gemini 后端模型（如 claude-opus-4-8-thinking）。

## 症状识别（看错误消息第一眼就该判定的）

```
Invalid JSON payload received. Unknown name "type" at 'tools[0].function_declarations[N].parameters.properties[X].value': Proto field is not repeating, cannot start list.
```

```
Invalid value at 'tools[0].function_declarations[N].parameters.properties[X].value.any_of[0].enum[0]' (TYPE_STRING), 0
```

**判定**：消息里出现 `function_declarations` / `Invalid JSON payload received` → 你的 OpenAI Compatible 端点背后是 **Gemini 原生 API**（中转把 OpenAI 格式转成 Google proto 时炸的）。不是 key、不是模型名、不是网络问题。

## 三种炸的 schema 形态（已实测确认）

| wire 上的形态 | 产生来源 | 端点侧转换 | 报错 |
|---|---|---|---|
| `type: ["string","null"]` | 短 nullable 联合（MCP/外部 schema 常见） | 塞进 Gemini `Schema.type`（枚举字段） | `Proto field is not repeating` |
| `anyOf: [X, {type:"null"}]` | zod v4 `z.toJSONSchema` 对 `.nullable()` 的输出 | **部分网关**展平成上面的 type 数组 | 同上 |
| `anyOf: [{const:0},{const:1}...]` | `z.union` 数值字面量（如 tasks 工具的 priority） | 转成 `any_of` + `enum` 数值，Gemini enum 只收字符串 | `Invalid value ... TYPE_STRING` |

关键实测结论：**纯 anyOf（不带 null 的多分支对象联合）不炸**——rcouyi 能正确转成 `any_of`。炸的只有上表三种。

## 快速定位流程（按序执行，别跳步）

### 第 1 步：最小复现实测端点（5 分钟，一锤定音）

写 JSON 文件（一个工具的 properties 里同时放干净类型、anyOf+null、type 数组、数值 const union 四种形态）：

```json
{
  "model": "你的模型id",
  "messages": [{ "role": "user", "content": "say hi" }],
  "max_tokens": 16,
  "tools": [{
    "type": "function",
    "function": {
      "name": "probe_tool",
      "description": "t",
      "parameters": {
        "type": "object",
        "properties": {
          "a": { "type": "string" },
          "b": { "anyOf": [{ "type": "string" }, { "type": "null" }] },
          "c": { "type": ["string", "null"] },
          "d": { "anyOf": [{ "const": 0 }, { "const": 1 }] }
        },
        "required": ["a"]
      }
    }
  }]
}
```

```cmd
curl -s -X POST "https://端点/v1/chat/completions" -H "Content-Type: application/json" -H "Authorization: Bearer sk-xxx" -d "@C:\Users\lenovo\AppData\Local\Temp\probe.json"
```

看报错路径指向哪个属性（`properties[N]` 对应 JSON 里的插入顺序），立即确认端点对哪种形态炸。**错误消息会同时列出同工具内所有炸的属性**。

### 第 2 步：确认 wire 上实际发了什么（临时 probe 目录，15 分钟）

不要纯读源码推链路——依赖版本差异会骗人。在临时目录装**与桌面版 exe 内嵌一致的版本**，mock fetch 抓真实请求体：

```cmd
mkdir "C:\Users\lenovo\AppData\Local\Temp\ai-sdk-probe" && cd /d 同目录
npm init -y >nul
npm install --no-audit --no-fund ai@<版本> @ai-sdk/openai-compatible@<版本> zod@4.4.3
```

桌面版内嵌版本的查法（见 `desktop-sidecar-build.md`）：直接搜安装的 `code-sidecar.exe` 字符串（如 `openai-compatible@3.0.37`、`ai@7.0.79`）。

probe 脚本骨架：`createOpenAICompatible({ fetch: fakeFetch })` + `streamText({ tools: { t: { inputSchema: jsonSchema(zod生成的schema) } } })`，fakeFetch 里 `JSON.parse(init.body)` dump 出来。

### 第 3 步：修复点（如果 sanitize 逻辑被回退/绕过）

- 代码：`sdk/packages/llms/src/providers/vendors/openai-compatible.ts` 的 `transformRequestBody` → `withWireCompatibleToolSchemas` / `sanitizeToolSchemaForWire`（递归处理 `type` 数组、`anyOf/oneOf` 的 null 分支、数值 const union，嵌套 `properties`/`items`/`allOf` 全覆盖）
- 测试：`sdk/packages/llms/src/providers/vendors/openai-compatible.tool-schemas.wire.test.ts`（走真实 gateway 全链路）
- 语义无损说明：涉及字段都是 optional（不在 `required`），null 分支去掉后模型仍可省略字段；执行侧宽松校验仍接受显式 null

### 第 4 步：端到端验证（替换 exe 前）

在 `sdk/packages/llms/` 下写临时 `.mjs`（用完删，含 key 别提交）：`import { createGateway } from "./dist/index.js"` + 真实端点 baseUrl/apiKey + 带全部问题形态的 tools，`gateway.stream()` 跑通即修复生效。

再按 `desktop-sidecar-build.md` 构建替换 sidecar。

## 发送链路速查（读代码时的地图）

```
工具 zod schema
  → @cline/shared zodToJsonSchema()（zod v4 z.toJSONSchema，nullable → anyOf）
  → @cline/core createTool（只补顶层 type:object，不动内层联合）
  → @cline/llms providers/ai-sdk.ts toAiSdkTools()（jsonSchema() 包装，透传）
  → @ai-sdk/openai-compatible（parameters: tool.inputSchema 原样透传，无转换）
  → transformRequestBody 钩子（唯一出站改写点，修复就在这）
  → 端点转 Gemini 原生 proto
```

内置工具的 nullable 字段分布（改 zod 定义时留意这些位置）：
`extensions/tools/schemas.ts`（read_files 的 start_line/end_line、editor 的 old_text/insert_line、skills 的 args）、
`tasks/agenda-task-tool.ts` 与 `cron/service/schedule-tool.ts`（system_prompt/max_iterations/timeout_seconds 等 + priority 数值 union）、
`tasks/task-tool.ts`（tasks 工具是 Scheduled+Todo 两 schema 的 shape 合并）。
MCP 工具 schema 完全透传外部定义（`extensions/mcp/tools.ts`），也可能带联合类型。

## 本次排查的时间黑洞（下次绕开）

1. **先实测再读码**：一条 curl 就能区分错误形态，比几小时源码考古值钱。这次花了大量时间在"哪个工具的哪个属性是 type 数组"上——其实**不必定位到具体工具**，形态归一的出站修复覆盖所有来源（内置/MCP/网关展平）。
2. **版本对齐优先**：官方安装包 ≠ 仓库 main。exe 里嵌的依赖版本直接字符串搜索（zod@4.4.3 / openai-compatible@3.0.37 / ai@7.0.79），一分钟排除"版本行为差异"的怀疑。
3. **桌面版 4.1.23 的坑**：`@ai-sdk/openai-compatible` 3.0.37 → 3.0.58 之间 vendor 配置有变（如 `strictJsonSchema` 默认值），对比时拉 jsdelivr 的对应版本 dist 看代码，别看 main。
4. **日志里没有请求体**：`~/.cline` 的日志只有进程/内存/provider 读取记录，抓 wire 只能 mock fetch 或本地起 echo 服务器。
5. **Grep 工具的 path 参数对 workspace 外路径会失效**（fallback 到整个工作区）——搜缓存文件/临时文件用 `findstr` 或 powershell。
