import { openUrl } from '@tauri-apps/plugin-opener'
import { isTauriShell } from './desktop.js'

/**
 * 统一打开外链：Tauri 壳（桌面与移动端）交给官方 opener 插件走系统浏览器，
 * 网页版退回新标签页。Android WebView 不支持多窗口，window.open 会原地导航，
 * 所以壳里绝不使用它。
 */
export const openExternalUrl = (url: string): void => {
  if (isTauriShell()) {
    void openUrl(url).catch(() => {})
    return
  }
  window.open(url, '_blank', 'noreferrer')
}
