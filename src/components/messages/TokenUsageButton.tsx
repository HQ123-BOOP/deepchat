import { useTranslate } from '../../i18n/index.js'
import { useMemo, useRef, useState } from 'react'
import { useDismiss } from '../base/anchored.js'
import { IconButton } from '../base/IconButton.js'
import { IconTokenUsageOutline16 } from '../base/icons.js'
import { useChatStore } from '../../services/chat/store.js'
import { useSettings } from '../../services/settings.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { estimateMessageTokens, formatTokens } from '../../services/chat/tokenEstimate.js'
import { resolveModelLimits } from '../../services/providers/piAi.js'
import { TOOL_SCHEMAS } from '../../services/tools/registry.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import styles from './TokenUsageButton.module.css'

/** 一条回复的 token 用量与截至本轮的上文占用；点击后在按钮上方展开 */
export const TokenUsageButton = ({
  sessionId,
  message,
  onOpenChange,
}: {
  sessionId: string
  message: AssistantMessage
  /** 卡片展开时让操作栏保持可见，避免移开鼠标后整行淡出 */
  onOpenChange?: (open: boolean) => void
}) => {
  const t = useTranslate()
  const session = useChatStore((state) => state.sessionCache[sessionId])
  const provider = useSettings((state) => state.provider)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const change = (next: boolean) => {
    setOpen(next)
    onOpenChange?.(next)
  }
  useDismiss(open, [rootRef, panelRef], () => change(false))

  const card = useMemo(() => {
    const usage = message.usage
    if (!usage) {
      return null
    }
    const input = usage.input_tokens
    const cacheRead = usage.cache_read_input_tokens
    const cacheWrite = usage.cache_creation_input_tokens
    const output = usage.output_tokens
    const prompt = input + cacheRead + cacheWrite
    const total = prompt + output
    const hit = prompt > 0 ? Math.round((cacheRead / prompt) * 100) : 0
    const window = resolveModelLimits(
      {
        provider: provider.piProvider,
        api: provider.piApi,
        baseUrl: provider.piBaseUrl,
        apiKey: provider.apiKey,
        contextWindow: provider.contextWindow,
        maxTokens: provider.maxTokens,
        inputModalities: provider.inputModalities,
      },
      message.model ?? provider.model
    ).window
    const used = prompt + output
    const percent = window > 0 ? Math.min(100, Math.round((used / window) * 100)) : 0
    // 提示词里各段的估算：消息按可见路径计，工具定义按声明的 schema 计，余量算给系统提示词
    const path = session ? getVisibleMessages(session) : []
    const index = path.findIndex((item) => item.id === message.id)
    const messages =
      index < 0
        ? 0
        : path.slice(0, index).reduce((sum, item) => sum + estimateMessageTokens(item), 0)
    const tools = Math.ceil(JSON.stringify(TOOL_SCHEMAS).length / 4)
    let system = Math.max(0, prompt - messages - tools)
    let messageTokens = messages
    if (messageTokens + tools >= prompt) {
      const scale = prompt / (messageTokens + tools || 1)
      messageTokens = Math.floor(messageTokens * scale)
      system = 0
    }
    const toolTokens = Math.max(0, prompt - messageTokens - system)
    return { input, cacheRead, output, total, hit, window, used, percent, system, tools: toolTokens, messages: messageTokens }
  }, [message.usage, message.model, message.id, provider, session])

  if (!card) {
    return null
  }
  const segments = [
    { value: card.system, className: styles.segmentSystem },
    { value: card.tools, className: styles.segmentTools },
    { value: card.messages, className: styles.segmentMessages },
  ]
  return (
    <div className={styles.root} ref={rootRef}>
      <IconButton
        icon={<IconTokenUsageOutline16 />}
        tooltip={t('tokenUsageTitle')}
        tooltipPlacement="bottom"
        onClick={() => change(!open)}
      />
      {open ? (
        <div className={styles.panel} ref={panelRef} role="dialog" aria-label={t('tokenUsageTitle')}>
          <div className={styles.header}>
            <span className={styles.title}>
              <IconTokenUsageOutline16 />
              {t('tokenUsageTitle')}
            </span>
            <span className={styles.total}>{formatTokens(card.total)} tok</span>
          </div>
          <div className={styles.rows}>
            <div className={styles.row}>
              <span>{t('tokenCacheHit')}</span>
              <span>{card.hit}%</span>
            </div>
            <div className={styles.row}>
              <span>{t('tokenUncachedInput')}</span>
              <span>{formatTokens(card.input)} tok</span>
            </div>
            <div className={styles.row}>
              <span>{t('tokenCacheRead')}</span>
              <span>{formatTokens(card.cacheRead)} tok</span>
            </div>
            <div className={styles.row}>
              <span>{t('tokenOutput')}</span>
              <span>{formatTokens(card.output)} tok</span>
            </div>
          </div>
          <div className={styles.divider} />
          <div className={styles.contextHeader}>
            <span>{t('contextUsed', { percent: `${card.percent}%` })}</span>
            <span>
              ~{formatTokens(card.used)} / {formatTokens(card.window)}
            </span>
          </div>
          {card.window > 0 ? (
            <div className={styles.bar}>
              {segments.map((segment) => (
                <span
                  key={segment.className}
                  className={segment.className}
                  style={{ width: `${(segment.value / card.window) * 100}%` }}
                />
              ))}
            </div>
          ) : null}
          <div className={styles.breakdown}>
            <div className={styles.row}>
              <span className={styles.legend}>
                <i className={styles.dotSystem} />
                {t('tokenSystemPrompt')}
              </span>
              <span>~{formatTokens(card.system)}</span>
            </div>
            <div className={styles.row}>
              <span className={styles.legend}>
                <i className={styles.dotTools} />
                {t('tokenToolDefs')}
              </span>
              <span>~{formatTokens(card.tools)}</span>
            </div>
            <div className={styles.row}>
              <span className={styles.legend}>
                <i className={styles.dotMessages} />
                {t('tokenMessages')}
              </span>
              <span>~{formatTokens(card.messages)}</span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
