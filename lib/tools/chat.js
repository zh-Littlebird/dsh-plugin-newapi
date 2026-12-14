/** `newapi_chat`: Chat Completions with optional aggregated streaming. */

import { defineTool } from '../tool.js'
import { S } from '../schema.js'
import { NewApiError } from '../errors.js'
import { redactValue } from '../redact.js'
import { renderJson, truncateText } from './common.js'
import { NULLABLE_INTEGER, NULLABLE_NUMBER, NULLABLE_STRING, TOOL_CALL_SCHEMA, USAGE_SCHEMA } from './schemas.js'

const MESSAGE_SCHEMA = S.object(
  {
    role: S.string({
      required: true,
      enum: ['system', 'developer', 'user', 'assistant', 'tool'],
      description: '消息角色。',
    }),
    content: S.any({
      description: '字符串或 OpenAI 多模态 content part 数组；tool 消息放工具结果。',
    }),
    name: S.string({ description: '可选的参与者名称。' }),
    tool_call_id: S.string({ description: 'tool 消息对应的 tool_call id。' }),
    tool_calls: S.any({ description: 'assistant 消息携带的工具调用数组。' }),
  },
  { additionalProperties: true },
)

const CHOICE_SCHEMA = S.object(
  {
    index: NULLABLE_INTEGER,
    content: S.string({ required: true }),
    reasoning: NULLABLE_STRING,
    refusal: NULLABLE_STRING,
    toolCalls: S.array(TOOL_CALL_SCHEMA, { required: true }),
    finishReason: NULLABLE_STRING,
  },
  { additionalProperties: false },
)

const OUTPUT_SCHEMA = S.object(
  {
    id: NULLABLE_STRING,
    model: NULLABLE_STRING,
    created: NULLABLE_NUMBER,
    content: S.string({ required: true }),
    reasoning: NULLABLE_STRING,
    refusal: NULLABLE_STRING,
    format: S.string({ required: true }),
    toolCalls: S.array(TOOL_CALL_SCHEMA, { required: true }),
    finishReason: NULLABLE_STRING,
    choices: S.array(CHOICE_SCHEMA, { required: true }),
    usage: S.oneOf([USAGE_SCHEMA, S.null()]),
    streamed: S.boolean({ required: true }),
    streamFallback: S.boolean({ required: true }),
    chunks: S.integer({ required: true }),
    unparsedChunks: S.integer({ required: true }),
    truncated: S.boolean({ required: true }),
    durationMs: S.integer({ required: true }),
    requestId: NULLABLE_STRING,
  },
  { additionalProperties: false },
)

function render(value) {
  const lines = [
    `对话完成：model=${value.model ?? '未知'}${value.format === 'chat' ? '' : `（format=${value.format}）`}${value.streamed ? '（流式已聚合）' : ''}${value.streamFallback ? '（网关不支持流式，已回退普通响应）' : ''}`,
    '',
  ]
  if (value.content.length > 0) {
    lines.push(truncateText(value.content, 12_000))
  } else {
    lines.push('（模型没有返回文本内容）')
  }
  if (value.reasoning !== null && value.reasoning.length > 0) {
    lines.push('', '推理内容：', truncateText(value.reasoning, 4_000))
  }
  if (value.toolCalls.length > 0) {
    lines.push('', `工具调用 ${value.toolCalls.length} 个：`, renderJson(value.toolCalls, 4_000))
  }
  if (value.choices.length > 1) {
    lines.push('', `候选 ${value.choices.length} 个（n>1）：`)
    for (const choice of value.choices.slice(1)) {
      lines.push(
        `  #${choice.index ?? '?'} reason=${choice.finishReason ?? '?'}：${truncateText(choice.content, 2_000) || '（空）'}`,
      )
    }
  }
  if (value.usage !== null) {
    lines.push(
      '',
      `用量：prompt=${value.usage.promptTokens ?? '?'} completion=${value.usage.completionTokens ?? '?'} total=${value.usage.totalTokens ?? '?'}`,
    )
  }
  if (value.finishReason !== null) lines.push(`结束原因：${value.finishReason}`)
  if (value.truncated) lines.push('注意：流式响应超过上限，内容已截断。')
  lines.push(`耗时：${value.durationMs} ms`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Register the chat tool. */
export function registerChatTool(ctx, deps, options) {
  ctx.tools.register(
    defineTool({
      name: 'newapi_chat',
      description:
        '调用文本生成接口：默认 /v1/chat/completions，format 可切到 responses / claude(/v1/messages) / gemini / completions。' +
        'messages 用 OpenAI 格式，多模态 content 数组可直接传。供应商特有字段放 extra。stream=true 只对 format=chat 生效，会聚合 SSE 后一次返回。',
      parameters: S.object(
        {
          model: S.string({ required: true, description: '网关实际暴露的模型名；先调用 newapi_models 核对。' }),
          format: S.string({
            description:
              '接口格式：chat（默认，/v1/chat/completions）/ responses / claude（/v1/messages）/ gemini（/v1beta :generateContent）/ completions。非 chat 格式不支持流式。',
            enum: ['chat', 'responses', 'claude', 'gemini', 'completions'],
          }),
          messages: S.array(MESSAGE_SCHEMA, {
            description: 'OpenAI Chat Completions 消息数组；format=completions 时可只给 prompt。',
          }),
          prompt: S.string({ description: '仅 format=completions：传统补全的 prompt（与 messages 二选一）。' }),
          system: S.string({ description: '系统提示（claude/gemini 用它；不传则从 messages 里的 system 消息取）。' }),
          stream: S.boolean({ description: '是否请求流式；插件会聚合后返回，默认 false。' }),
          temperature: S.number({ description: '采样温度。' }),
          topP: S.number({ description: 'top_p。' }),
          maxTokens: S.integer({ description: '最大生成 token 数（max_tokens）。' }),
          maxCompletionTokens: S.integer({
            description: '最大生成 token 数（max_completion_tokens）；OpenAI 推理模型用它替代 maxTokens。',
          }),
          stop: S.oneOf([S.string(), S.array(S.string())], { description: '停止序列。' }),
          presencePenalty: S.number({ description: 'presence_penalty。' }),
          frequencyPenalty: S.number({ description: 'frequency_penalty。' }),
          seed: S.integer({ description: '随机种子（上游支持时）。' }),
          logitBias: S.any({ description: 'logit_bias 对象，如 {"50256":-100}。' }),
          streamOptions: S.any({ description: 'stream_options 对象；要拿流式 usage 时传 {"include_usage":true}。' }),
          modalities: S.array(S.string(), { description: 'modalities，如 ["text","audio"]。' }),
          audio: S.any({ description: 'audio 对象，如 {"voice":"alloy","format":"wav"}。' }),
          tools: S.array(S.any(), { description: 'OpenAI tools 数组；每项通常是 {type:"function",function:{...}}。' }),
          toolChoice: S.any({ description: 'tool_choice，可为 "auto"/"none"/"required" 或对象。' }),
          responseFormat: S.any({ description: 'response_format 对象，如 {"type":"json_object"}。' }),
          user: S.string({ description: '终端用户标识。' }),
          n: S.integer({
            description: '生成候选数。非流式返回全部 choices；流式只聚合第一个 choice，n>1 请用非流式。',
          }),
          extra: S.any({
            description: '额外请求体字段（对象），如 reasoning_effort、service_tier、parallel_tool_calls；标准字段优先。',
          }),
          timeoutMs: S.integer({ description: '请求超时（毫秒），默认 120000；长推理可调大。' }),
        },
        { additionalProperties: false },
      ),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => render(value),
      },
      async execute(args, exec) {
        const format = args.format ?? 'chat'
        const hasMessages = Array.isArray(args.messages) && args.messages.length > 0
        if (!hasMessages && !(format === 'completions' && typeof args.prompt === 'string' && args.prompt.length > 0)) {
          throw new NewApiError('INVALID_ARGS', `format="${format}" 需要 messages`, {
            hint: 'messages 用 OpenAI 格式；format="completions" 也可以只给 prompt。',
          })
        }
        const { ai } = await deps.context()
        try {
          const result = await ai.chat({
            format,
            model: args.model,
            messages: args.messages,
            prompt: args.prompt,
            system: args.system,
            stream: args.stream === true,
            temperature: args.temperature,
            topP: args.topP,
            maxTokens: args.maxTokens,
            maxCompletionTokens: args.maxCompletionTokens,
            stop: args.stop,
            presencePenalty: args.presencePenalty,
            frequencyPenalty: args.frequencyPenalty,
            seed: args.seed,
            logitBias: args.logitBias,
            streamOptions: args.streamOptions,
            modalities: args.modalities,
            audio: args.audio,
            tools: args.tools,
            toolChoice: args.toolChoice,
            responseFormat: args.responseFormat,
            user: args.user,
            n: args.n,
            extra: args.extra,
            signal: exec.signal,
            timeoutMs: args.timeoutMs,
          })
          const value = {
            id: result.id ?? null,
            model: result.model ?? null,
            created: result.created ?? null,
            content: typeof result.content === 'string' ? result.content : '',
            reasoning: typeof result.reasoning === 'string' ? result.reasoning : null,
            refusal: typeof result.refusal === 'string' ? result.refusal : null,
            format: typeof result.format === 'string' ? result.format : format,
            toolCalls: Array.isArray(result.toolCalls) ? result.toolCalls : [],
            finishReason: typeof result.finishReason === 'string' ? result.finishReason : null,
            choices: Array.isArray(result.choices) && result.choices.length > 0
              ? result.choices
              : [
                  {
                    index: 0,
                    content: typeof result.content === 'string' ? result.content : '',
                    reasoning: typeof result.reasoning === 'string' ? result.reasoning : null,
                    refusal: typeof result.refusal === 'string' ? result.refusal : null,
                    toolCalls: Array.isArray(result.toolCalls) ? result.toolCalls : [],
                    finishReason: typeof result.finishReason === 'string' ? result.finishReason : null,
                  },
                ],
            usage: result.usage ?? null,
            streamed: result.streamed === true,
            streamFallback: result.streamFallback === true,
            chunks: typeof result.chunks === 'number' ? result.chunks : 0,
            unparsedChunks: typeof result.unparsedChunks === 'number' ? result.unparsedChunks : 0,
            truncated: result.truncated === true,
            durationMs: typeof result.durationMs === 'number' ? result.durationMs : 0,
            requestId: typeof result.requestId === 'string' ? result.requestId : null,
          }
          deps.record('newapi_chat', {
            api: 'ai',
            method: 'POST',
            path: '/v1/chat/completions',
            ok: true,
            durationMs: value.durationMs,
          })
          return redactValue(value)
        } catch (error) {
          deps.record('newapi_chat', {
            api: 'ai',
            method: 'POST',
            path: '/v1/chat/completions',
            ok: false,
            errorCode: typeof error?.code === 'string' ? error.code : 'ERROR',
          })
          throw error
        }
      },
    }),
    options,
  )
}
