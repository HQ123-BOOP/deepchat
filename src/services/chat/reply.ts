import type { AssistantMessage, ReplyBlock, ReplyStatus } from './types.js'

/**
 * 回复结束：未结束的思考块以当前时间收尾。
 * 安全拒绝（stop_reason: refusal）时已下发的思考与正文保留在消息里，由界面模糊遮挡、
 * 用户确认后才显示；这些内容不会回传给模型（见 providerContext 的轮次过滤）。
 */
export const settleReply = (
  reply: AssistantMessage,
  status: Extract<ReplyStatus, 'done' | 'stopped' | 'error'>,
  now: number,
  error?: AssistantMessage['error']
): AssistantMessage => ({
  ...reply,
  status,
  error,
  blocks: reply.blocks.map((block): ReplyBlock =>
    block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
      ? { ...block, endedAt: now }
      : block
  ),
})

/** 回复里所有文本块拼起来，用于复制与判断是否有回答 */
export const getReplyText = (reply: AssistantMessage) =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
