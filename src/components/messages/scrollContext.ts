import { createContext, useContext } from 'react'

/** 渲染更新后请求滚到底部；用户上滑离开底部时由列表忽略 */
export const ScrollToBottomContext = createContext<() => void>(() => {})

export const useScrollToBottom = () => useContext(ScrollToBottomContext)

/** 临时暂停“跟随底部”：思考展开/折叠等高度动画期间先钉住视口 */
export const ScrollControlContext = createContext<(durationMs: number) => void>(() => {})

export const useSuspendScroll = () => useContext(ScrollControlContext)
