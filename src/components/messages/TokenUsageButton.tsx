import { useTranslate } from '../../i18n/index.js'
import { createPortal } from 'react-dom'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useDismiss } from '../base/anchored.js'
import { IconButton } from '../base/IconButton.js'
import { IconTokenUsageOutline16 } from '../base/icons.js'
import { useChatStore } from '../../services/chat/store.js'
import { useSettings } from '../../services/settings.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { estimatePromptParts, formatTokens } from '../../services/chat/tokenEstimate.js'
import { resolveModelLimits } from '../../services/providers/piAi.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import styles from './TokenUsageButton.module.css'

/** 一条回复的 token 用量与截至本轮的上文占用；桌面在按钮上方展开，移动端底部弹出 */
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
  const isMobile = useIsMobile()
  const provider = useSettings((state) => state.provider)
  const [open, setOpen] = useState(false)
  // 升级前的消息没有流结束时的估算；第一次打开时补算一次，之后不再订阅会话
  const [fallback, setFallback] = useState<{ system: number; tools: number; messages: number } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const fallbackEstimate = () => {
    const usage = message.usage
    const session = useChatStore.getState().sessionCache[sessionId]
    if (!usage || !session) {
      return null
    }
    const path = getVisibleMessages(session)
    const index = path.findIndex((item) => item.id === message.id)
    if (index < 0) {
      return null
    }
    const prompt = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
    return estimatePromptParts(path, index, prompt)
  }
  const change = (next: boolean) => {
    if (next && !message.tokenEstimate && !fallback) {
      setFallback(fallbackEstimate())
    }
    setOpen(next)
    onOpenChange?.(next)
  }
  useDismiss(open, [rootRef, panelRef], () => change(false))
  // 卡片默认从按钮左侧展开；靠近屏幕右缘时整体左移，避免溢出视口
  const [shift, setShift] = useState(0)
  useLayoutEffect(() => {
    if (!open || isMobile) {
      setShift(0)
      return
    }
    const update = () => {
      const root = rootRef.current
      const panel = panelRef.current
      if (!root || !panel) {
        return
      }
      const anchorRect = root.getBoundingClientRect()
      const margin = 8
      const width = panel.offsetWidth
      const overflowRight = anchorRect.left + width + margin - window.innerWidth
      let next = overflowRight > 0 ? -overflowRight : 0
      if (anchorRect.left + next < margin) {
        next = margin - anchorRect.left
      }
      setShift(next)
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [open, isMobile])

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
    const estimate = message.tokenEstimate ?? fallback ?? { system: 0, tools: 0, messages: 0 }
    return {
      input,
      cacheRead,
      output,
      total,
      hit,
      window,
      used,
      percent,
      system: estimate.system,
      tools: estimate.tools,
      messages: estimate.messages,
    }
  }, [message.usage, message.model, message.tokenEstimate, fallback, provider])

  if (!card) {
    return null
  }
  const segments = [
    { value: card.system, className: styles.segmentSystem },
    { value: card.tools, className: styles.segmentTools },
    { value: card.messages, className: styles.segmentMessages },
  ]
  const content = (
    <>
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
    </>
  )
  return (
    <div className={styles.root} ref={rootRef}>
      <IconButton
        icon={<IconTokenUsageOutline16 />}
        tooltip={t('tokenUsageTitle')}
        tooltipPlacement="bottom"
        onClick={() => change(!open)}
      />
      {open && isMobile
        ? createPortal(
            <>
              <div className={styles.backdrop} onClick={() => change(false)} />
              <div
                className={styles.sheet}
                ref={panelRef}
                role="dialog"
                aria-label={t('tokenUsageTitle')}
              >
                <span className={styles.handle} aria-hidden="true" />
                {content}
              </div>
            </>,
            document.body
          )
        : null}
      {open && !isMobile ? (
        <div
          className={styles.panel}
          ref={panelRef}
          role="dialog"
          aria-label={t('tokenUsageTitle')}
          style={{ transform: `translateX(${shift}px)` }}
        >
          {content}
        </div>
      ) : null}
    </div>
  )
}
