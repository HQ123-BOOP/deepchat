import { TOOL_SCHEMAS } from '../tools/registry.js'
import { estimateTokens } from './providerContext.js'
import type { Message } from './types.js'

/** 一条消息在请求里大致占用的 token：正文、思考与附件占位 */
export const estimateMessageTokens = (message: Message): number => {
  if (message.role === 'user') {
    return estimateTokens(message.content) + message.files.length * 64 + 8
  }
  let total = 8
  for (const block of message.blocks) {
    if (block.type === 'text') {
      total += estimateTokens(block.text)
    } else if (block.type === 'thinking') {
      total += estimateTokens(block.thinking)
    }
  }
  return total
}

/** 1M / 10K / 1K 的紧凑格式，和上下文面板一致 */
export const formatTokens = (value: number): string => {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`
  }
  if (value >= 10_000) {
    return `${Math.round(value / 1_000)}K`
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}K`
  }
  return String(value)
}

/**
 * 提示词各段估算：消息按可见路径累计，工具定义按声明的 schema 计，余量算给系统提示词。
 * 返回的 messages 已按 prompt 缩放，保证三段之和不超过 prompt。
 */
export const estimatePromptParts = (
  path: Message[],
  index: number,
  prompt: number
): { system: number; tools: number; messages: number } => {
  const messages = path
    .slice(0, index)
    .reduce((sum, message) => sum + estimateMessageTokens(message), 0)
  const tools = Math.ceil(JSON.stringify(TOOL_SCHEMAS).length / 4)
  let system = Math.max(0, prompt - messages - tools)
  let messageTokens = messages
  if (messageTokens + tools >= prompt) {
    const scale = prompt / (messageTokens + tools || 1)
    messageTokens = Math.floor(messageTokens * scale)
    system = 0
  }
  return { system, tools: Math.max(0, prompt - messageTokens - system), messages: messageTokens }
}
