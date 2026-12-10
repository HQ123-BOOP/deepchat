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
