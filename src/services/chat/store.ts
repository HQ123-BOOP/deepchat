import { create } from 'zustand'
import { translate } from '../../i18n/index.js'
import { createId } from '../../utils/id.js'
import { formatDate } from '../../utils/format.js'
import { createConfiguredPiProvider, modelAcceptsImages, resolveModelLimits } from '../providers/piAi.js'
import type { ProviderImage, ToolSchema } from '../providers/types.js'
import {
  OCR_TOOL_SCHEMA,
  READ_TOOL_SCHEMA,
  WEB_TOOL_SCHEMAS,
} from '../tools/registry.js'
import { runProviderReply } from './providerReply.js'
import { buildProviderMessages, summarizeHistory, type AttachmentRef } from './providerContext.js'
import { maybeGenerateTitle } from './autoTitle.js'
import { createSystemPrompt, displayModelName, formatNow } from './systemPrompt.js'
import { useUploads } from '../attachments.js'
import { useSettings } from '../settings.js'
import { appendBranch, getVisibleMessages, normalizeSession, selectVersion } from './branches.js'
import { estimatePromptParts } from './tokenEstimate.js'
import { resizeInlineImage } from '../../utils/inlineImage.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
} from './drafts.js'
import { settleReply } from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type Session,
  type SessionSummary,
  type TurnContext,
  type UserMessage,
} from './types.js'

/** 侧边栏每页加载的会话数；避免上万条对话一次性进内存。 */
const SESSION_PAGE_SIZE = 100
/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 单张内联图片上限 32 MiB，超过则只登记清单，交由 ocr_file 按需读取 */
const MAX_INLINE_IMAGE_BYTES = 32 * 1024 * 1024

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅已加载的列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  /** 还有更早的会话没有加载 */
  sessionsHasMore: boolean
  sessionsLoadingMore: boolean
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionsHasMore: false,
  sessionsLoadingMore: false,
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

export const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const compactingSessions = new Set<string>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (session) {
    unsavedSessions.add(sessionId)
    if (deletingSessions.has(sessionId)) {
      return
    }
    const epoch = historyEpoch
    const files = pendingFiles.get(sessionId)
    void db
      .saveSession(session, files)
      .then(() => {
        if (epoch !== historyEpoch || !getSession(sessionId)) {
          return
        }
        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }
        if (getSession(sessionId) === session) {
          unsavedSessions.delete(sessionId)
          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))
          trimSessionCache()
        }
      })
      .catch((error: unknown) => {
        db.reportStorageError('save session')(error)
        if (epoch === historyEpoch && getSession(sessionId)) {
          set((state) => ({
            sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
          }))
        }
      })
  }
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    for (const [id, flush] of streamFlushes) {
      flush()
      persist(id)
    }
    for (const id of unsavedSessions) {
      if (!streamFlushes.has(id)) {
        persist(id)
      }
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
  }
}

/** 本轮声明的工具；ocr_file 只在带文档附件时声明 */
const toolSchemasFor = (needsOcr: boolean): ToolSchema[] => [
  ...WEB_TOOL_SCHEMAS,
  ...(needsOcr ? [OCR_TOOL_SCHEMA] : []),
  READ_TOOL_SCHEMA,
]

/** 会话通知只跟踪常驻工具：去掉随附件声明的 ocr_file，MCP 工具会随声明一起纳入 */
const trackedToolNames = (schemas: ToolSchema[]): string[] =>
  schemas.map((tool) => tool.name).filter((name) => name !== 'ocr_file')

const TRACKED_TOOL_NAMES = trackedToolNames(toolSchemasFor(false))

/**
 * 0.6.0 之前声明过的常驻工具。老会话没有工具快照时用它作基线，
 * 这样升级后模型能收到一次 write / edit / present 已不可用的通知。
 */
const LEGACY_TOOL_NAMES = ['web_search', 'read_url', 'read', 'write', 'edit', 'present']

/** 按英文习惯连接工具名：a、a and b、a, b and c */
const joinToolNames = (names: string[]): string =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

/**
 * 本轮需要追加的环境通知：与上一次告诉模型的状态比较，只有变化才写。
 * 基线取这条提问之前最近一条带快照的回复；首轮回落到会话起点。
 */
const turnContextFor = (
  session: Session,
  branch: Message[],
  now: number,
  settings: ReturnType<typeof useSettings.getState>
): TurnContext => {
  const previous = [...branch]
    .reverse()
    .find(
      (message): message is AssistantMessage =>
        message.role === 'assistant' && message.turnContext !== undefined
    )?.turnContext
  const date = formatDate(new Date(now)) ?? ''
  const model = displayModelName(settings.provider.piProvider, settings.provider.model)
  // 联网工具始终声明，开关只决定执行层是否放行
  const web = settings.search
  const lines: string[] = []
  if (date !== (previous?.date ?? formatDate(new Date(session.createdAt)) ?? date)) {
    lines.push(`Time update: Now is ${formatNow(new Date(now))}.`)
  }
  if (model !== (previous?.model ?? model)) {
    lines.push(`Model change: Now switched from ${previous?.model ?? model} to ${model}.`)
  }
  if (web !== (previous?.web ?? true)) {
    const state = web ? 'available' : 'unavailable'
    lines.push(`web_search is currently ${state}.`)
    lines.push(`read_url is currently ${state}.`)
  }
  // 老会话没有工具快照，但有历史回复时按升级前的工具集比较，只通知这一次
  const hasHistory = branch.some((message) => message.role === 'assistant')
  const previousTools = previous?.toolNames ?? (hasHistory ? LEGACY_TOOL_NAMES : TRACKED_TOOL_NAMES)
  const removed = previousTools.filter((name) => !TRACKED_TOOL_NAMES.includes(name))
  const added = TRACKED_TOOL_NAMES.filter((name) => !previousTools.includes(name))
  if (removed.length > 0) {
    const verb = removed.length === 1 ? 'is' : 'are'
    lines.push(`Tools update: ${joinToolNames(removed)} ${verb} no longer available.`)
  }
  if (added.length > 0) {
    const verb = added.length === 1 ? 'is' : 'are'
    lines.push(`Tools update: ${joinToolNames(added)} ${verb} now available.`)
  }
  return {
    ...(lines.length > 0 ? { notice: lines.join('\n') } : {}),
    date,
    model,
    web,
    toolNames: TRACKED_TOOL_NAMES,
  }
}

/** 会话起点的模型名：首次请求时定稿，系统提示词之后固定使用它。 */
const startModelFor = (session: Session, settings: ReturnType<typeof useSettings.getState>) => {
  if (session.startModel) {
    return session.startModel
  }
  const model = displayModelName(settings.provider.piProvider, settings.provider.model)
  updateSession(session.id, (item) => (item.startModel ? item : { ...item, startModel: model }))
  return model
}

/** 按当前开关创建回复：推理强度非 off 即开启思考，联网开关决定工具是否可用。 */
const createReply = (turnContext: TurnContext): AssistantMessage => {
  const { reasoningEffort, search } = useSettings.getState()
  const thinking = reasoningEffort !== 'off'
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: useSettings.getState().provider.model,
    thinking,
    search,
    turnContext,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(
            m.compaction?.running ? { ...m, compaction: undefined } : m,
            'stopped',
            session.updatedAt
          )
        : m
    ),
  }
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      const summaries = await db.loadSessionSummariesPage(SESSION_PAGE_SIZE)
      if (epoch === historyEpoch) {
        set({
          ready: true,
          sessions: sortSessions(summaries),
          sessionsHasMore: summaries.length === SESSION_PAGE_SIZE,
          sessionsLoadingMore: false,
        })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 侧边栏滚动到底部时取下一页；以最后一项的 (updatedAt, id) 作游标，不重复不漏项。 */
export const loadMoreSessions = async (): Promise<void> => {
  const current = get()
  if (
    !current.ready ||
    !current.sessionsHasMore ||
    current.sessionsLoadingMore ||
    current.importingHistory
  ) {
    return
  }
  const before = current.sessions.at(-1)
  if (!before) {
    return
  }
  const epoch = historyEpoch
  set({ sessionsLoadingMore: true })
  try {
    const summaries = await db.loadSessionSummariesPage(SESSION_PAGE_SIZE, before)
    if (epoch !== historyEpoch) {
      return
    }
    const known = new Set(get().sessions.map((session) => session.id))
    const added = summaries.filter((session) => !known.has(session.id))
    set((state) => ({
      sessions: [...state.sessions, ...added],
      sessionsHasMore: added.length > 0 && summaries.length === SESSION_PAGE_SIZE,
    }))
  } catch (error) {
    if (epoch === historyEpoch) {
      db.reportStorageError('load more sessions')(error)
    }
  } finally {
    if (epoch === historyEpoch) {
      set({ sessionsLoadingMore: false })
    }
  }
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const stored = await db.loadSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        throw new Error(`Session ${id} is missing from local storage`)
      }
      const settled = settleInterrupted(normalizeSession(stored))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSummary(settled, summary) ? settled : { ...settled, ...summary }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      if (session !== stored) {
        persist(id)
      }
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    pendingFiles.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries.slice(0, SESSION_PAGE_SIZE)),
      sessionsHasMore: summaries.length > SESSION_PAGE_SIZE,
      sessionsLoadingMore: false,
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

/**
 * 把导入的会话合并进现有历史：新增或较新的版本覆盖同名会话，其余跳过；
 * 不清空草稿、未打开会话与设置，只刷新列表并按需重读受影响的缓存。
 */
export const mergeHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History import is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let merged: Awaited<ReturnType<typeof db.mergeStaging>>
    // 导入期间降低同步级别，减少每批暂存的 fsync；结束后恢复
    await db.setImportMode(true)
    try {
      await write()
      merged = await db.mergeStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history import'))
      throw error
    } finally {
      await db
        .setImportMode(false)
        .catch(db.reportStorageError('restore synchronous mode'))
    }
    sessionAccess.clear()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(merged.summaries.slice(0, SESSION_PAGE_SIZE)),
      sessionsHasMore: merged.summaries.length > SESSION_PAGE_SIZE,
      sessionsLoadingMore: false,
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
    })
    return merged.imported
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId } = get()
    // 导入可能替换了当前会话，缓存已清空，重新读取一次
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!get().ready) {
      void initChat()
    }
  }
}

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null })
    trimSessionCache()
  }
}

/**
 * 从被拦截的回复前一处分叉：把当前分支截至上一次回答的历史复制成新会话。
 * 新消息重新生成 id 并重连父子关系；附件按 file id 共享，删除时由引用计数兜底。
 */
export const forkFromPreviousTurn = async (
  sessionId: string,
  replyId: string
): Promise<string | null> => {
  const session = getSession(sessionId)
  if (!session || deletingSessions.has(sessionId) || getStreamController(sessionId)) {
    return null
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === replyId)
  if (index < 0) {
    return null
  }
  // 被拦截的回复连同它的提问都不复制：新会话停在上一次回答
  const prefix = path.slice(0, Math.max(0, index - 1))
  const cloned = prefix.map((message) => ({ ...message, id: createId() }) as Message)
  cloned.forEach((message, i) => {
    message.parentId = i === 0 ? null : cloned[i - 1].id
    message.selectedChildId = cloned[i + 1]?.id
  })
  const now = Date.now()
  const fork: Session = {
    id: createId(),
    title: translate('forkedSessionTitle', {
      title: session.title || translate('untitledChat'),
    }),
    createdAt: now,
    updatedAt: now,
    messages: cloned,
    rootMessageId: cloned[0]?.id ?? null,
    ...(session.startModel ? { startModel: session.startModel } : {}),
  }
  try {
    await db.saveSession(fork)
  } catch {
    return null
  }
  touchSession(fork.id)
  set((state) => ({
    sessions: sortSessions([toSessionSummary(fork), ...state.sessions]),
    sessionCache: { ...state.sessionCache, [fork.id]: fork },
    activeId: fork.id,
  }))
  return fork.id
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    set({ activeId: id })
    void ensureSessionLoaded(id)
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  try {
    getStreamController(id)?.abort()
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) ||
      compactingSessions.has(sessionId) ||
      getStreamController(sessionId) ||
      !getSession(sessionId))
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply(turnContextFor(current, history, now, useSettings.getState()))
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, { history, question })
  // 首条消息触发一次本地摘要请求；写回前再次确认用户没有手动命名
  if (!current.title && history.length === 0) {
    maybeGenerateTitle({
      sessionId,
      firstQuestion: text,
      writeTitle: (title) => {
        const session = getSession(sessionId)
        if (!session || session.title) {
          return
        }
        updateSession(sessionId, (item) => ({ ...item, title }))
        persist(sessionId)
      },
    })
  }
  return true
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply(turnContextFor(session, history, Date.now(), useSettings.getState()))
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 手动压缩（/compact）：把较老的历史换成摘要，记录挂到最后一条回复上 */
export const compactSession = async (sessionId: string): Promise<boolean> => {
  if (
    get().importingHistory ||
    !get().ready ||
    deletingSessions.has(sessionId) ||
    compactingSessions.has(sessionId) ||
    getStreamController(sessionId)
  ) {
    return false
  }
  const session = getSession(sessionId)
  if (!session) {
    return false
  }
  const path = getVisibleMessages(session)
  const lastReply = [...path].reverse().find((message) => message.role === 'assistant')
  if (!lastReply) {
    return false
  }
  compactingSessions.add(sessionId)
  const controller = new AbortController()
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  updateReply(sessionId, {
    ...lastReply,
    compaction: { items: 0, tokens: 0, summary: '', createdAt: Date.now(), running: true },
  })
  try {
    const settings = useSettings.getState()
    const limits = resolveModelLimits(
      {
        provider: settings.provider.piProvider,
        api: settings.provider.piApi,
        baseUrl: settings.provider.piBaseUrl,
        apiKey: settings.provider.apiKey,
        contextWindow: settings.provider.contextWindow,
        maxTokens: settings.provider.maxTokens,
        inputModalities: settings.provider.inputModalities,
      },
      settings.provider.model
    )
    const compaction = await summarizeHistory({
      provider: createConfiguredPiProvider(),
      model: settings.provider.model,
      // 与主请求使用同一份定稿提示词，摘要请求才能复用前缀缓存
      systemPrompt: createSystemPrompt({
        provider: settings.provider.piProvider,
        model: settings.provider.model,
        modelName: startModelFor(session, settings),
        locale: settings.locale,
        location: settings.location,
        now: new Date(session.createdAt),
      }),
      history: path,
      budget: { window: limits.window, maxOutput: limits.maxOutput },
      signal: controller.signal,
    })
    const current = getSession(sessionId)?.messages.find((message) => message.id === lastReply.id)
    if (!compaction || current?.role !== 'assistant') {
      if (current?.role === 'assistant') {
        updateReply(sessionId, { ...current, compaction: undefined })
      }
      return false
    }
    updateReply(sessionId, {
      ...current,
      compaction: { ...compaction, createdAt: Date.now() },
    })
    persist(sessionId)
    return true
  } catch {
    const current = getSession(sessionId)?.messages.find((message) => message.id === lastReply.id)
    if (current?.role === 'assistant') {
      updateReply(sessionId, { ...current, compaction: undefined })
    }
    return false
  } finally {
    compactingSessions.delete(sessionId)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
  }
}
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const history = path.slice(0, index)
  const reply = createReply(turnContextFor(session, history, Date.now(), useSettings.getState()))
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = { history: Message[]; question: UserMessage }

const INLINE_IMAGE_MIME = /^image\/(jpeg|png|gif|webp)$/i

/** 有些 Android 选择器不给 MIME，按文件头兜底识别，避免图片被当成文件跳过 */
const sniffImageMime = async (blob: Blob): Promise<string> => {
  const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer())
  const starts = (...bytes: number[]) => bytes.every((byte, index) => head[index] === byte)
  if (starts(0xff, 0xd8, 0xff)) {
    return 'image/jpeg'
  }
  if (starts(0x89, 0x50, 0x4e, 0x47)) {
    return 'image/png'
  }
  if (starts(0x47, 0x49, 0x46, 0x38)) {
    return 'image/gif'
  }
  if (
    starts(0x52, 0x49, 0x46, 0x46) &&
    String.fromCharCode(...head.slice(8, 12)) === 'WEBP'
  ) {
    return 'image/webp'
  }
  return ''
}

const SVG_MIME = 'image/svg+xml'
const SVG_NAME = /\.svg$/i

const resolveImageMime = async (file: FileAttachment, blob: Blob): Promise<string> => {
  if (INLINE_IMAGE_MIME.test(file.mimeType)) {
    return file.mimeType
  }
  if (INLINE_IMAGE_MIME.test(blob.type)) {
    return blob.type
  }
  // SVG 没有固定的二进制头，按 MIME 或扩展名识别，内联前会渲染成 1024×1024 的 PNG
  if (file.mimeType === SVG_MIME || blob.type === SVG_MIME || SVG_NAME.test(file.name)) {
    return SVG_MIME
  }
  return sniffImageMime(blob)
}

/** 把本地 Blob 转成不含 data: 前缀的 base64，供标准 Chat API 的 image_url 块使用 */
const blobToBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'))
    reader.readAsDataURL(blob)
  })

type PreparedAttachments = {
  images: ProviderImage[]
  refs: AttachmentRef[]
  fileNames: Record<string, string>
}

/**
 * 附件全部留在本地：图片内联成 base64 直接送进模型，其余只登记清单，
 * 由模型通过 ocr_file 工具按需读取，不再预先上传 Files API 或预处理 OCR。
 */
const prepareAttachments = async (
  files: FileAttachment[],
  signal: AbortSignal,
  /** 尚未落库的附件原件：发送后立刻请求时，DB 写入可能还没完成 */
  pending: Map<string, Blob>
): Promise<PreparedAttachments> => {
  const images: ProviderImage[] = []
  const refs: AttachmentRef[] = []
  const fileNames: Record<string, string> = {}
  for (const file of files) {
    fileNames[file.id] = file.name
    refs.push({ id: file.id, name: file.name, isImage: file.isImage })
    if (!file.isImage || file.size > MAX_INLINE_IMAGE_BYTES) {
      continue
    }
    const blob = pending.get(file.id) ?? (await db.loadFile(file.id))
    if (!blob) {
      continue
    }
    const mimeType = await resolveImageMime(file, blob)
    if (!mimeType) {
      continue
    }
    signal.throwIfAborted()
    const resized = await resizeInlineImage(blob, mimeType)
    if (!resized) {
      continue
    }
    signal.throwIfAborted()
    images.push({ data: await blobToBase64(resized.blob), mimeType: resized.mimeType })
  }
  return { images, refs, fileNames }
}

/**
 * 请求并消费流：统一由 pi-ai 发出，工具调用在本地 ReAct 循环里执行。
 * 流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 */
/**
 * 流结束、不再产生新 token 时算一次提示词各段估算，挂在回复上供 Token 卡片直接读取。
 * 之前的实现是每张卡片在流式过程中重算整条可见路径，长会话会退化成每帧 O(N²)。
 */
const attachTokenEstimate = (sessionId: string, replyId: string) => {
  const session = getSession(sessionId)
  const reply = session?.messages.find((message) => message.id === replyId)
  if (!session || !reply || reply.role !== 'assistant' || !reply.usage) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === replyId)
  if (index < 0) {
    return
  }
  const usage = reply.usage
  const prompt = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
  updateReply(sessionId, { ...reply, tokenEstimate: estimatePromptParts(path, index, prompt) })
}

const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const controller = new AbortController()
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  let reply = initial
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)

  try {
    const settings = useSettings.getState()
    const provider = createConfiguredPiProvider()
    // 系统提示词在会话起点定稿：时间取会话创建时刻，模型名取起点模型
    const session = getSession(sessionId)
    const startModel = session
      ? startModelFor(session, settings)
      : displayModelName(settings.provider.piProvider, settings.provider.model)
    // 刚发送的附件可能还在写库，先从待落盘缓存取原件，避免首轮图片丢失
    const pendingBlobs = new Map(
      (pendingFiles.get(sessionId) ?? []).map((file) => [file.id, file.blob])
    )
    const { images, refs, fileNames } = await prepareAttachments(
      request.question.files,
      controller.signal,
      pendingBlobs
    )
    // 视觉模型直接理解图片，纯图片时不给 OCR；只要有文档，或模型读不了图片，就需要解析
    const acceptsImages = modelAcceptsImages(
      settings.provider.piProvider,
      settings.provider.model,
      settings.provider.inputModalities
    )
    const hasDocuments = refs.some((ref) => !ref.isImage)
    const needsOcr = refs.length > 0 && (hasDocuments || !acceptsImages)
    // 联网工具始终声明，开关只决定执行层是否放行：工具集合恒定，前缀缓存才不会被开关打断
    const toolSchemas = toolSchemasFor(needsOcr)
    // 工具只会调 DeepSeek 服务：优先独立配置的 Key，其次旧版 Key，DeepSeek 模型可复用模型 Key
    const serviceApiKey =
      settings.provider.serviceApiKey.trim() ||
      settings.apiKey ||
      (settings.provider.piProvider === 'deepseek' ? settings.provider.apiKey.trim() : '')
    // 身份与时间在会话起点定稿；日期、模型、联网开关的变化作为通知追加在提问上方
    const systemPrompt = createSystemPrompt({
      provider: settings.provider.piProvider,
      model: settings.provider.model,
      modelName: startModel,
      locale: settings.locale,
      location: settings.location,
      now: new Date(session?.createdAt ?? Date.now()),
    })
    // 历史轮次里的图片同样内联，续聊时模型仍能看到之前的图
    const loadHistoryImage = acceptsImages
      ? async (file: FileAttachment) => {
          if (file.size > MAX_INLINE_IMAGE_BYTES) {
            return undefined
          }
          const blob = await db.loadFile(file.id)
          if (!blob) {
            return undefined
          }
          const mimeType = await resolveImageMime(file, blob)
          if (!mimeType) {
            return undefined
          }
          const resized = await resizeInlineImage(blob, mimeType)
          if (!resized) {
            return undefined
          }
          return { data: await blobToBase64(resized.blob), mimeType: resized.mimeType }
        }
      : undefined
    const limits = resolveModelLimits(
      {
        provider: settings.provider.piProvider,
        api: settings.provider.piApi,
        baseUrl: settings.provider.piBaseUrl,
        apiKey: settings.provider.apiKey,
        contextWindow: settings.provider.contextWindow,
        maxTokens: settings.provider.maxTokens,
        inputModalities: settings.provider.inputModalities,
      },
      settings.provider.model
    )
    const built = await buildProviderMessages({
      provider,
      model: settings.provider.model,
      systemPrompt,
      history: request.history,
      question: request.question,
      notice: initial.turnContext?.notice,
      budget: { window: limits.window, maxOutput: limits.maxOutput },
      tools: toolSchemas,
      images,
      attachments: refs,
      loadHistoryImage,
      onCompactionStart: () => {
        reply = {
          ...reply,
          compaction: {
            items: 0,
            tokens: 0,
            summary: '',
            createdAt: Date.now(),
            running: true,
          },
        }
        updateReply(sessionId, reply)
      },
      signal: controller.signal,
    })
    if (built.compaction) {
      // 压缩完成后立刻展示，之后随这一轮回复一起落库
      reply = { ...reply, compaction: { ...built.compaction, createdAt: Date.now() } }
      updateReply(sessionId, reply)
    } else if (reply.compaction?.running) {
      // 摘要失败时撤掉「正在压缩」，请求继续使用未压缩的历史
      reply = { ...reply, compaction: undefined }
      updateReply(sessionId, reply)
    }
    const messages = built.messages
    reply = await runProviderReply({
      provider,
      model: settings.provider.model,
      messages,
      tools: toolSchemas,
      webEnabled: settings.search,
      toolApiKey: serviceApiKey,
      loadFile: db.loadFile,
      saveFileText: db.saveFileText,
      loadFileText: db.loadFileText,
      fileNames,
      reply,
      signal: controller.signal,
      reasoningEffort: settings.reasoningEffort,
      onChange: (next) => {
        reply = next
        if (document.visibilityState === 'hidden') {
          flush()
        } else {
          frame ||= requestAnimationFrame(flush)
        }
      },
      onDone: (next) => {
        reply = next
      },
    })
  } catch (error) {
    if (controller.signal.aborted) {
      reply = settleReply(reply, 'stopped', Date.now())
    } else {
      reply = settleReply(reply, 'error', Date.now(), {
        kind: 'protocol',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  } finally {
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    attachTokenEstimate(sessionId, reply.id)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
  }
}
