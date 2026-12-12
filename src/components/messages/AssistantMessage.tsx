import { useTranslate } from '../../i18n/index.js'
import clsx from 'clsx'
import { memo, useState } from 'react'
import { IconRefreshOutline16 } from '../base/icons.js'
import { Button } from '../base/Button.js'
import { showToast } from '../base/toastState.js'
import { describeReply } from '../../services/chat/describe.js'
import { forkFromPreviousTurn, regenerateReply } from '../../services/chat/store.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import type { AssistantMessage as AssistantMessageType } from '../../services/chat/types.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { IconButton } from '../base/IconButton.js'
import { Markdown } from '../markdown/Markdown.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import { ReadAloudButton } from './ReadAloudButton.js'
import { CopyButton } from './CopyButton.js'
import { CompactionMarker } from './CompactionMarker.js'
import { TokenUsageButton } from './TokenUsageButton.js'
import { ReplyArea } from './ReplyArea.js'
import { useReplyView } from './useReplyView.js'
import {
  BranchSwitcher,
  type MessageVersions,
  type SelectMessageVersion,
} from './BranchSwitcher.js'
import styles from './AssistantMessage.module.css'

const TOP_UP_URL = 'https://platform.deepseek.com/top_up'

/** 用户确认显示过的拦截内容：同一次运行内切走再回来不重复遮挡 */
const revealedRefusals = new Set<string>()

export const AssistantMessage = memo(function AssistantMessage({
  sessionId,
  message,
  isLast,
  streaming,
  busy,
  versions,
  onSelectVersion,
}: {
  sessionId: string
  message: AssistantMessageType
  isLast: boolean
  streaming: boolean
  busy: boolean
  versions: MessageVersions
  onSelectVersion: SelectMessageVersion
}) {
  const t = useTranslate()
  const view = useReplyView(message, streaming)
  const panelEntry = useSearchPanel((state) => state.entry)
  const refused = message.stopReason === 'refusal'
  // 实时拒答（带 stopDetails）：内容保留但模糊遮挡；导入的拒绝回复仍只显示模板答复。
  const liveRefusal = refused && message.stopDetails !== undefined
  const [revealed, setRevealed] = useState(() => revealedRefusals.has(message.id))
  const [tokenCardOpen, setTokenCardOpen] = useState(false)
  const reveal = () => {
    revealedRefusals.add(message.id)
    setRevealed(true)
  }
  const notice = streaming || liveRefusal ? null : describeReply(message)
  const answer = refused && !liveRefusal ? null : view.answer
  const responseText = [answer?.text, notice?.presentation === 'response' ? notice.text : null]
    .filter(Boolean)
    .join('\n\n')
  const copyText = liveRefusal && !revealed ? '' : responseText || notice?.text
  const waiting = streaming && view.steps.length === 0 && !view.answer && !message.thinking
  const summaryEntry = `${message.id}-summary`
  const fork = async () => {
    const forked = await forkFromPreviousTurn(sessionId, message.id)
    if (forked === null) {
      showToast({ key: 'refusalForkFailed', type: 'error' })
    }
  }
  const replyContent = (
    <>
      <ReplyArea message={message} view={view} streaming={streaming} hasResponse={!!responseText} />
      {answer ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={answer.markdown}
          loading={streaming}
          cacheKey={message.id}
          disableLink={false}
          sources={view.sources}
        />
      ) : null}
    </>
  )
  return (
    <div className={styles.message} data-message-id={message.id}>
      {message.compaction ? <CompactionMarker message={message} /> : null}
      {refused && !liveRefusal ? null : liveRefusal && !revealed ? (
        <div className={styles.refusal}>
          <div className={styles.refusalBlur} aria-hidden="true">
            {replyContent}
          </div>
          <div className={styles.refusalOverlay}>
            <div className={styles.refusalPanel} role="alert">
              <div className={styles.refusalTitle}>{t('refusalBlockedTitle')}</div>
              <div className={styles.refusalActions}>
                <Button variant="outlined" size="m" onClick={reveal}>
                  {t('refusalShowAnyway')}
                </Button>
                <Button variant="primary" size="m" onClick={() => void fork()}>
                  {t('refusalForkPrevious')}
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : (
        replyContent
      )}
      {waiting ? (
        <div className={styles.waiting}>
          {[0, 1, 2].map((index) => (
            <span key={index} className={styles.waitingDot} />
          ))}
        </div>
      ) : null}
      {notice?.presentation === 'response' ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={notice.text}
          loading={false}
          cacheKey={`${message.id}-template`}
          disableLink={false}
        />
      ) : notice ? (
        <div className={styles.notice} role="status">
          <span className={styles.noticeDot} aria-hidden="true" />
          <span className={styles.noticeText}>
            <span className={styles.noticeTitle}>{t('replyFailedTitle')}</span>
            {notice.text}
            {notice.action === 'apiKey' ? (
              <>
                {' '}
                <button
                  type="button"
                  className={styles.noticeAction}
                  onClick={() => openSettings('data')}
                >
                  {t('changeApiKey')}
                </button>
              </>
            ) : null}
            {notice.action === 'topUp' ? (
              <>
                {' '}
                <a
                  className={styles.noticeAction}
                  href={TOP_UP_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('topUp')}
                </a>
              </>
            ) : null}
          </span>
          {notice.code ? <code className={styles.noticeCode}>{notice.code}</code> : null}
        </div>
      ) : null}
      {!streaming && !refused && view.searchResults.length > 0 ? (
        <div
          className={clsx(styles.summary, panelEntry === summaryEntry && styles.summaryActive)}
          onClick={() => toggleSearchPanel(summaryEntry, view.searchResults)}
        >
          <SiteThumbnails sources={view.searchResults} />
          <span>
            {t(
              view.searchResults.length === 1 ? 'messageSearchSummary' : 'messageSearchSummaries',
              { count: view.searchResults.length }
            )}
          </span>
        </div>
      ) : null}
      {streaming ? null : (
        <div className={styles.bottom}>
          <BranchSwitcher versions={versions} disabled={busy} onSelect={onSelectVersion} />
          <div className={clsx(styles.actions, (isLast || tokenCardOpen) && styles.alwaysShow)}>
            {copyText ? <CopyButton text={copyText} /> : null}
            {responseText && !refused ? (
              <ReadAloudButton messageId={message.id} text={responseText} />
            ) : null}
            <IconButton
              icon={<IconRefreshOutline16 />}
              tooltip={t('regenerate')}
              tooltipPlacement="bottom"
              disabled={busy || refused}
              onClick={() => {
                stopReadAloud()
                regenerateReply(sessionId, message.id)
              }}
            />
            {message.usage ? (
              <TokenUsageButton
                sessionId={sessionId}
                message={message}
                onOpenChange={setTokenCardOpen}
              />
            ) : null}
          </div>
        </div>
      )}
    </div>
  )
})
