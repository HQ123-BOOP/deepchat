import { isTauriShell } from './desktop.js'
import { openExternal } from './nativeMedia.js'

type TauriInternals = {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
}

const getInternals = () =>
  (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__

/**
 * 统一打开外链：Android 原生桥 → 桌面 Tauri 命令 → 浏览器新标签页。
 * 网页版和桌面壳都交给系统浏览器，避免 WebView 直接跳转让应用界面丢失。
 */
export const openExternalUrl = (url: string): void => {
  if (openExternal(url)) {
    return
  }
  if (isTauriShell()) {
    void getInternals()
      ?.invoke('open_external', { url })
      .catch(() => {
        window.open(url, '_blank', 'noreferrer')
      })
    return
  }
  window.open(url, '_blank', 'noreferrer')
}
