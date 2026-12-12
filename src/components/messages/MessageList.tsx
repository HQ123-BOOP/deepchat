import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ScrollControlContext, ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'
import type { Message } from '../../services/chat/types.js'

/** 默认展开的轮数、单次加载的轮数、窗口最多保留的轮数 */
const INITIAL_TURNS = 10
const LOAD_TURNS = 10
const MAX_TURNS = 30
/** 距窗口顶部/底部小于该值时自动加载相邻轮次 */
const LOAD_THRESHOLD = 320

/** 可见路径里每个用户提问的起始下标 */
const turnStarts = (messages: Message[]): number[] => {
  const starts: number[] = []
  messages.forEach((message, index) => {
    if (message.role === 'user') {
      starts.push(index)
    }
  })
  return starts
}

/** 记录视口顶部第一条可见消息，窗口变化后据此还原滚动位置 */
const captureAnchor = (el: HTMLElement) => {
  const top = el.getBoundingClientRect().top
  for (const item of el.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = item.getBoundingClientRect()
    if (rect.bottom > top) {
      return { id: item.dataset.messageId ?? '', top: rect.top }
    }
  }
  return null
}

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}
import styles from './MessageList.module.css'

/** 距底部小于该值时视为在底部，流式内容增长时跟随。
 *  阈值刻意留得很小：只容纳亚像素抖动，用户稍微往上滚就应脱离吸附。 */
const STICKY_THRESHOLD = 8
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

export const MessageList = ({
  session,
  streaming,
  footer,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
}) => {
  const isMobile = useIsMobile()
  // 消息窗口按“用户提问”计轮；切换会话时回到默认值
  const [windowState, setWindowState] = useState<{
    sessionId: string
    t0: number
    t1: number
    atEnd: boolean
  } | null>(null)
  const pendingAnchorRef = useRef<{ id: string; top: number } | null>(null)
  const pendingHeightRef = useRef<number | null>(null)
  const loadingRef = useRef(false)
  const loadRef = useRef<(direction: 'older' | 'newer') => void>(() => {})
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const messages = getVisibleMessages(session)
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const lastMessageId = messages.at(-1)?.id
  // 思考折叠等高度动画期间暂停跟随，避免消息被收缩的高度带跑
  const suppressUntilRef = useRef(0)
  const scrollToBottom = useCallback(() => {
    if (performance.now() < suppressUntilRef.current) {
      return
    }
    const el = scrollRef.current
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])
  const suspendScroll = useCallback((durationMs: number) => {
    suppressUntilRef.current = performance.now() + durationMs
  }, [])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      return
    }
    stickyRef.current = true
    scrollToBottom()
  }, [session.id, lastMessageId, scrollToBottom])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }
    const onScroll = () => {
      const bottom = el.scrollHeight - el.scrollTop - el.clientHeight
      // 仅在用户向上滚动时停止跟随底部，布局或内容增高时保持跟随状态。
      if (bottom < STICKY_THRESHOLD) {
        stickyRef.current = true
      } else if (el.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = el.scrollTop
      if (loadingRef.current) {
        return
      }
      if (el.scrollTop < LOAD_THRESHOLD) {
        loadRef.current('older')
      } else if (bottom < LOAD_THRESHOLD) {
        loadRef.current('newer')
      }
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [isMobile, scrollToBottom])

  // 窗口以“用户提问”为单位；atEnd 表示窗口贴着最新一轮，新消息会自然并入
  const starts = turnStarts(messages)
  const lastTurn = starts.length - 1
  const saved = windowState?.sessionId === session.id ? windowState : null
  let t0 = saved ? saved.t0 : Math.max(0, lastTurn - INITIAL_TURNS + 1)
  const t1 = saved ? (saved.atEnd ? lastTurn : Math.min(saved.t1, lastTurn)) : lastTurn
  t0 = Math.max(0, t0)
  if (t1 - t0 + 1 > MAX_TURNS) {
    t0 = Math.max(0, t1 - MAX_TURNS + 1)
  }
  const atEnd = t1 >= lastTurn
  const start = starts.length === 0 || t0 <= 0 ? 0 : starts[t0]
  const end = starts.length === 0 || atEnd ? messages.length : (starts[t1 + 1] ?? messages.length)
  const shown = messages.slice(start, end)
  const lastIndex = shown.length - 1
  const uploadRetryId = getUploadRetryId(messages, streaming)

  loadRef.current = (direction) => {
    const el = scrollRef.current
    if (!el || loadingRef.current || (direction === 'older' ? t0 <= 0 : t1 >= lastTurn)) {
      return
    }
    loadingRef.current = true
    // 加载时先停止跟随底部，避免新内容把视口带走
    stickyRef.current = false
    pendingAnchorRef.current = captureAnchor(el)
    pendingHeightRef.current = el.scrollHeight
    if (direction === 'older') {
      const nextT0 = Math.max(0, t0 - LOAD_TURNS)
      const nextT1 = Math.min(t1, nextT0 + MAX_TURNS - 1)
      setWindowState({ sessionId: session.id, t0: nextT0, t1: nextT1, atEnd: nextT1 >= lastTurn })
    } else {
      const nextT1 = Math.min(lastTurn, t1 + LOAD_TURNS)
      const nextT0 = Math.max(0, nextT1 - MAX_TURNS + 1)
      setWindowState({ sessionId: session.id, t0: nextT0, t1: nextT1, atEnd: nextT1 >= lastTurn })
    }
  }

  // 窗口变化后把滚动位置钉在原来的消息上，顶/底交界处不会跳空
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    const anchor = pendingAnchorRef.current
    const height = pendingHeightRef.current
    if (anchor === null && height === null) {
      return
    }
    pendingAnchorRef.current = null
    pendingHeightRef.current = null
    loadingRef.current = false
    if (anchor) {
      const target = el.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.id)}"]`)
      if (target) {
        el.scrollTop += target.getBoundingClientRect().top - anchor.top
        scrollTopRef.current = el.scrollTop
        return
      }
    }
    if (height !== null) {
      el.scrollTop += el.scrollHeight - height
      scrollTopRef.current = el.scrollTop
    }
  })
  return (
    <ScrollControlContext.Provider value={suspendScroll}>
      <ScrollToBottomContext.Provider value={scrollToBottom}>
        <div ref={isMobile ? undefined : scrollRef} className={styles.container} data-message-scroll>
          <div ref={isMobile ? scrollRef : undefined} className={styles.scroll} data-message-scroll>
            <div ref={contentRef} className={styles.column}>
              {shown.map((message, index) =>
                message.role === 'user' ? (
                  <UserMessage
                    key={message.id}
                    sessionId={session.id}
                    message={message}
                    retryUploadId={uploadRetryId}
                    isFirst={index === 0}
                    isLast={index === lastIndex || index === lastIndex - 1}
                    busy={streaming}
                    versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                    onSelectVersion={selectVersion}
                  />
                ) : (
                  <AssistantMessage
                    key={message.id}
                    sessionId={session.id}
                    message={message}
                    isLast={index === lastIndex}
                    streaming={streaming && message.id === lastMessageId}
                    busy={streaming}
                    versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                    onSelectVersion={selectVersion}
                  />
                )
              )}
            </div>
          </div>
          {footer}
        </div>
      </ScrollToBottomContext.Provider>
    </ScrollControlContext.Provider>
  )
}
