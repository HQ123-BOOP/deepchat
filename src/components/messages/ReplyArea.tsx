import { useTranslate } from '../../i18n/index.js'
import clsx from 'clsx'
import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  IconBrowseOutline16,
  IconBrowseWarningOutline16,
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconCheckedOutline14,
  IconCloseFill14,
  IconFileOutline20,
  IconLinkOutline16,
  IconPaperclipOutline16,
  IconRightUpOutline14,
  IconSearchOutline16,
  IconSearchWarningOutline16,
  IconWarningOutline16,
} from '../base/icons.js'
import { loadFileText, type StoredFileText } from '../../services/chat/db.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import {
  getAreaTitle,
  isDeepSearchKind,
  isImageSearchKind,
  type AttachmentStep,
  type FindStep,
  type OpenStep,
  type PageItem,
  type ReadFileStep,
  type ReadLinkStep,
  type ReplyView,
  type SearchStep,
  type Source,
  type Step,
  type ToolErrorStep,
} from '../../services/chat/view.js'
import { Tooltip } from '../base/Tooltip.js'
import { FileTextViewer } from '../files/FileTextViewer.js'
import { Markdown } from '../markdown/Markdown.js'
import { useSuspendScroll } from './scrollContext.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import styles from './ReplyArea.module.css'
import './thinking.markdown.css'

/** 进行中时每秒刷新，用于思考用时与搜索词轮播 */
const useTicker = (active: boolean, interval: number) => {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) {
      return
    }
    const timer = setInterval(() => setTick((value) => value + 1), interval)
    return () => clearInterval(timer)
  }, [active, interval])
  return tick
}

/**
 * 思考与工具步骤的时间线：
 * 开启深度思考时带可折叠的标题（正在思考 / 正在搜索 / 正在浏览网页 / 已思考（用时 N 秒））；
 * 未开启时只有工具步骤（如普通搜索的「已阅读 N 个网页」）。
 */
export const ReplyArea = memo(function ReplyArea({
  message,
  view,
  streaming,
  hasResponse,
  waiting,
}: {
  message: AssistantMessage
  view: ReplyView
  streaming: boolean
  hasResponse: boolean
  /** 请求已发出但还没有任何思考或正文 */
  waiting: boolean
}) {
  const t = useTranslate()
  const [open, setOpen] = useState(true)
  const titleRef = useRef<HTMLDivElement>(null)
  const suspendScroll = useSuspendScroll()
  const titleActive = streaming && !hasResponse
  useTicker(titleActive, 1000)
  if (waiting) {
    return (
      <div className={styles.area}>
        <div className={clsx(styles.title, styles.waitingTitle)}>
          <span className={clsx(styles.titleText, styles.shimmer)}>{t('messageWaiting')}</span>
        </div>
      </div>
    )
  }
  if (view.steps.length === 0 && !(message.thinking && streaming)) {
    return null
  }
  // 未记录请求开关时，按是否有思考内容显示标题。
  const thinking = message.thinking ?? view.steps.some((step) => step.type === 'thinking')
  const title = thinking ? getAreaTitle(view, streaming, Date.now(), hasResponse) : null
  /** 折叠时把标题的屏幕位置钉住，等高度动画结束再恢复跟随 */
  const toggle = () => {
    const next = !open
    setOpen(next)
    const titleEl = titleRef.current
    const scroller = titleEl?.closest<HTMLElement>('[data-message-scroll]')
    if (next || !titleEl || !scroller) {
      return
    }
    suspendScroll(400)
    const top = titleEl.getBoundingClientRect().top
    const started = performance.now()
    let frame = 0
    const keep = () => {
      const delta = titleEl.getBoundingClientRect().top - top
      if (delta !== 0) {
        scroller.scrollTop += delta
      }
      if (performance.now() - started < 360) {
        frame = requestAnimationFrame(keep)
      }
    }
    frame = requestAnimationFrame(keep)
    window.setTimeout(() => cancelAnimationFrame(frame), 420)
  }

  return (
    <div className={styles.area}>
      {title ? (
        <div ref={titleRef} className={styles.title} onClick={toggle}>
          <span className={clsx(styles.titleText, titleActive && styles.shimmer)}>{title}</span>
          {open ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
        </div>
      ) : null}
      <div
        className={clsx(styles.stepsWrap, (!title || open) && styles.stepsWrapOpen)}
        aria-hidden={title ? !open : undefined}
      >
        <div className={styles.steps}>
          {view.steps.map((step, index) => (
            <StepItem
              key={stepKey(step)}
              step={step}
              message={message}
              sources={view.sources}
              streaming={streaming}
              isLast={index === view.steps.length - 1}
            />
          ))}
        </div>
      </div>
    </div>
  )
})

/** 所有步骤都有稳定 key，避免多轮工具调用时因下标变化重新挂载导致闪动 */
const stepKey = (step: Step) => step.key

const StepItem = ({
  step,
  message,
  sources,
  streaming,
  isLast,
}: {
  step: Step
  message: AssistantMessage
  sources: Source[]
  streaming: boolean
  isLast: boolean
}) => {
  const t = useTranslate()
  switch (step.type) {
    case 'thinking': {
      const lastBlock = step.blocks.at(-1)
      const thinking =
        streaming && lastBlock?.startedAt !== undefined && lastBlock.endedAt === undefined
      return (
        <ContentItem isLast={isLast} active={thinking}>
          <Markdown
            content={step.blocks.map((block) => block.thinking).join('')}
            loading={thinking}
            cacheKey={`${message.id}-${step.key}`}
            disableLink
          />
        </ContentItem>
      )
    }
    case 'text':
      return (
        <ContentItem isLast={isLast} active={false}>
          <Markdown
            content={step.markdown}
            loading={streaming && isLast}
            cacheKey={`${message.id}-${step.key}`}
            disableLink={false}
            sources={sources}
          />
        </ContentItem>
      )
    case 'search':
      return <SearchRow step={step} message={message} streaming={streaming} isLast={isLast} />
    case 'open':
      return <OpenRow step={step} sources={sources} isLast={isLast} />
    case 'find':
      return <FindRow step={step} isLast={isLast} />
    case 'read_link':
      return <ReadLinkRow step={step} isLast={isLast} />
    case 'tool_error':
      return (
        <ToolRow icon={<IconWarningOutline16 />} isLast={isLast}>
          <span>{toolErrorText(step, t)}</span>
        </ToolRow>
      )
    case 'attachment':
      return <AttachmentRow step={step} isLast={isLast} />
    case 'file_read':
      return <ReadFileRow step={step} isLast={isLast} />
    default:
      return null
  }
}

type Translate = ReturnType<typeof useTranslate>

/** 工具失败文案：按工具与失败类别区分，未知工具带上模型实际调用的名字 */
const toolErrorText = (step: ToolErrorStep, t: Translate): string => {
  if (step.code === 'unknown_tool') {
    return t('toolUnknown', { name: step.tool })
  }
  if (step.tool === 'read_url') {
    return t(step.code === 'invalid_arguments' ? 'toolReadInvalid' : 'toolReadFailed')
  }
  if (step.tool === 'ocr_file') {
    return t(step.code === 'invalid_arguments' ? 'toolOcrInvalid' : 'toolOcrFailed')
  }
  if (step.tool === 'read') {
    return t(step.code === 'invalid_arguments' ? 'toolReadFileInvalid' : 'toolReadFileFailed')
  }
  return t('toolSearchFail')
}

/** 思考或过程性文字：左侧圆点 + 竖线，小号 markdown */
const ContentItem = ({
  children,
  active,
  isLast,
}: {
  children: ReactNode
  active: boolean
  isLast: boolean
}) => (
  <div className={clsx(styles.content, 'ds-think-content', isLast && styles.lastItem)}>
    <span className={styles.dot}>
      <span className={clsx(styles.dotInner, !active && styles.inactive)} />
    </span>
    {children}
  </div>
)

/** 搜索：普通搜索为「已阅读 N 个网页」，边想边搜为「搜索到 N 个网页」，点击打开搜索结果 */
const SearchRow = ({
  step,
  message,
  streaming,
  isLast,
}: {
  step: SearchStep
  message: AssistantMessage
  streaming: boolean
  isLast: boolean
}) => {
  const t = useTranslate()
  const entry = useSearchPanel((state) => state.entry)
  const wip = step.status === 'wip'
  const tick = useTicker(wip && step.queries.length > 1, 2000)
  const count = step.results.length
  const clickable = !wip && count > 0
  const panelEntry = `${message.id}-search-${step.key}`
  const failed = step.status === 'failed'
  const interrupted = failed && !streaming && message.status === 'stopped'

  let body: ReactNode
  if (wip) {
    body =
      step.queries.length > 0 ? (
        <>
          <span className={styles.prefix}>{t('toolSearchIntro')}</span>
          <span className={styles.query} key={tick}>
            {step.queries[tick % step.queries.length]}
          </span>
        </>
      ) : (
        <span>{t(isImageSearchKind(step.kind) ? 'imageSearching' : 'messageSearching')}</span>
      )
  } else if (interrupted) {
    body = <span>{t('searchStopped')}</span>
  } else if (failed) {
    body = (
      <span>{t(step.error === 'not_found' ? 'toolSearchNotFound' : 'toolSearchFail')}</span>
    )
  } else if (count === 0) {
    body = (
      <span>{t(isDeepSearchKind(step.kind) ? 'toolSearchNoResult' : 'messageSearchNoResult')}</span>
    )
  } else {
    const text = t(
      isDeepSearchKind(step.kind)
        ? count === 1
          ? 'toolSearch1Result'
          : 'toolSearchResults'
        : count === 1
          ? 'messageSearchResult'
          : 'messageSearchResults',
      { count }
    )
    body = (
      <>
        <span className={styles.summary}>{text}</span>
        <SiteThumbnails sources={step.results} />
      </>
    )
  }
  return (
    <div
      className={clsx(
        styles.row,
        !isLast && styles.withLine,
        clickable && styles.clickable,
        entry === panelEntry && styles.active
      )}
      onClick={clickable ? () => toggleSearchPanel(panelEntry, step.results) : undefined}
    >
      <span className={styles.rowIcon}>
        {failed ? <IconSearchWarningOutline16 /> : <IconSearchOutline16 />}
      </span>
      {body}
    </div>
  )
}

/** 工具行外壳：左侧图标，右侧可换行的内容 */
const ToolRow = ({
  icon,
  children,
  isLast,
}: {
  icon: ReactNode
  children: ReactNode
  isLast: boolean
}) => (
  <div className={clsx(styles.tool, !isLast && styles.withLine)}>
    <span className={clsx(styles.rowIcon, styles.toolIcon)}>{icon}</span>
    <div className={styles.toolBody}>{children}</div>
  </div>
)

/** 附件解析成功：一行记录，点开查看应用内保存的识别文本 */
const AttachmentRow = ({ step, isLast }: { step: AttachmentStep; isLast: boolean }) => {
  const t = useTranslate()
  const [doc, setDoc] = useState<StoredFileText | null>(null)
  const open = async () => {
    const next = await loadFileText(step.fileId)
    if (next) {
      setDoc(next)
    }
  }
  return (
    <>
      <ToolRow icon={<IconPaperclipOutline16 />} isLast={isLast}>
        {step.status === 'parsing' ? (
          <span className={clsx(styles.intro, styles.shimmer)}>
            {t('attachmentParsing', { name: step.name })}
          </span>
        ) : (
          <>
            <button type="button" className={styles.attachment} onClick={open}>
              {step.name}
            </button>
            <span className={styles.attachmentMeta}>
              {t('attachmentParsed', { pages: step.pages, chars: step.chars.toLocaleString() })}
            </span>
          </>
        )}
      </ToolRow>
      {doc ? <FileTextViewer doc={doc} onClose={() => setDoc(null)} /> : null}
    </>
  )
}

/** 读取文件：显示文件名与行范围 */
const ReadFileRow = ({ step, isLast }: { step: ReadFileStep; isLast: boolean }) => {
  const t = useTranslate()
  return (
    <ToolRow icon={<IconFileOutline20 />} isLast={isLast}>
      <span className={styles.fileAction}>{t('fileActionRead')}</span>
      <span>{step.name}</span>
      <span className={styles.attachmentMeta}>
        L{step.from}-L{step.to}
      </span>
    </ToolRow>
  )
}

const PageLink = ({ page, failedTip }: { page: PageItem; failedTip?: string }) => (
  <span
    className={clsx(styles.page, page.status === 'failed' ? styles.pageFailed : styles.pageDone)}
  >
    {page.status === 'failed' ? (
      <Tooltip content={failedTip}>
        <span className={styles.pageText}>{page.title}</span>
      </Tooltip>
    ) : (
      <a className={styles.pageText} href={page.url} target="_blank" rel="noreferrer">
        {page.title}
      </a>
    )}
    <span className={styles.pageIcon}>
      <IconRightUpOutline14 />
    </span>
  </span>
)

/** 边想边搜打开的网页：「浏览 N 个页面」+ 最多 5 个页面 */
const OpenRow = ({
  step,
  sources,
  isLast,
}: {
  step: OpenStep
  sources: Source[]
  isLast: boolean
}) => {
  const t = useTranslate()
  const allFailed = step.pages.every((page) => page.status === 'failed')
  const count = step.pages.length
  const intro = t(count === 1 ? 'toolOpenOneIntro' : 'toolOpensIntro', { count })
  const panelEntry = `open-${step.pages[0]?.id}`
  return (
    <ToolRow
      icon={allFailed ? <IconBrowseWarningOutline16 /> : <IconBrowseOutline16 />}
      isLast={isLast}
    >
      {allFailed ? (
        t('toolOpenFail')
      ) : (
        <>
          <span className={styles.intro}>{intro}</span>
          {step.pages.slice(0, 5).map((page) => (
            <PageLink key={page.id} page={page} failedTip={t('toolOpenFailTooltip')} />
          ))}
          {count > 5 ? (
            <span
              className={styles.chip}
              onClick={() =>
                toggleSearchPanel(
                  panelEntry,
                  sources.filter((source) => step.pages.some((page) => page.url === source.url))
                )
              }
            >
              {t('toolOpenViewAll')}
            </span>
          ) : null}
        </>
      )}
    </ToolRow>
  )
}

/** 边想边搜的页内查找：「查找关键词」+ 关键词标签 */
const FindRow = ({ step, isLast }: { step: FindStep; isLast: boolean }) => {
  const t = useTranslate()
  const allFailed = step.patterns.every((item) => item.status === 'failed')
  return (
    <ToolRow
      icon={allFailed ? <IconBrowseWarningOutline16 /> : <IconBrowseOutline16 />}
      isLast={isLast}
    >
      {allFailed ? (
        t('toolFindFail')
      ) : (
        <>
          <span className={styles.intro}>{t('toolFindIntro')}</span>
          {step.patterns.map((item) => (
            <Tooltip
              key={item.id}
              content={item.status === 'failed' ? t('toolFindFailTooltip') : null}
            >
              <span className={clsx(styles.chip, item.status === 'failed' && styles.chipFailed)}>
                {item.status === 'wip' ? null : (
                  <span className={styles.chipIcon}>
                    {item.status === 'failed' ? <IconCloseFill14 /> : <IconCheckedOutline14 />}
                  </span>
                )}
                <span className={styles.chipText}>{item.pattern}</span>
              </span>
            </Tooltip>
          ))}
        </>
      )}
    </ToolRow>
  )
}

/** 阅读用户消息中的链接：进行中显示「正在阅读」，完成后保留卡片显示结果 */
const ReadLinkRow = ({ step, isLast }: { step: ReadLinkStep; isLast: boolean }) => {
  const t = useTranslate()
  const pending = step.links.some((link) => link.status === 'wip')
  return (
    <ToolRow icon={<IconLinkOutline16 />} isLast={isLast}>
      <span className={clsx(styles.intro, pending && styles.shimmer)}>
        {t(pending ? 'readingLink' : 'readLink')}
      </span>
      {step.links.map((link) => (
        <PageLink key={link.id} page={link} />
      ))}
    </ToolRow>
  )
}
