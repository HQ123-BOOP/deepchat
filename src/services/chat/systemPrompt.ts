/**
 * 系统提示：模型身份、当前时间、位置、平台与语言。
 *
 * 时间取浏览器本地时区（避免 UTC 跨日）；位置取设置里用户选择的地区，
 * 未设置时省略该项，不猜测 IP 归属。
 *
 * 身份与时间在会话起点定稿：时间用会话创建时刻，模型名取会话起点的模型。
 * 之后日期、模型或联网开关的变化不改这里，由 providerContext 追加到提问上方的
 * 通知告知模型，请求前缀因此保持稳定。
 */
import {
  getBuiltinModels,
  getBuiltinProviders,
  type BuiltinProvider,
} from '@earendil-works/pi-ai/providers/all'
import { isTauriShell } from '../desktop.js'
import { getRegionName, provinces, type UserLocation } from '../location.js'
import type { Locale } from '../settings.js'

export type SystemPromptOptions = {
  /** pi-ai 提供商标识，用于查目录里的模型展示名 */
  provider: string
  model: string
  /** 会话起点固定使用的模型名；缺省时按目录查当前模型 */
  modelName?: string
  locale: Locale
  location: UserLocation | null
  /** 会话起点时刻；提示词只在会话开始时定稿，之后的变化走上下文通知 */
  now?: Date
}

const pad = (value: number) => String(value).padStart(2, '0')

/** 2026-11-16 Mon UTC+8 */
export const formatNow = (now: Date): string => {
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short' }).format(now)
  const offset = -now.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const hours = Math.floor(Math.abs(offset) / 60)
  const minutes = Math.abs(offset) % 60
  return `${date} ${weekday} UTC${sign}${hours}${minutes ? `:${pad(minutes)}` : ''}`
}

/** 目录里的展示名；自定义模型回落到 id */
export const displayModelName = (provider: string, model: string): string => {
  try {
    if (!(getBuiltinProviders() as readonly string[]).includes(provider)) {
      return model
    }
    const match = getBuiltinModels(provider as BuiltinProvider).find((item) => item.id === model)
    return match?.name || model
  } catch {
    return model
  }
}

/** 地区名：港澳台用固定写法，中国用行政区原名，其他国家用英文国名 */
const displayLocation = (location: UserLocation): string => {
  if (location.region === 'HK') {
    return '香港特别行政区'
  }
  if (location.region === 'MO') {
    return '澳门特别行政区'
  }
  if (location.region === 'TW') {
    return 'Taiwan'
  }
  if (location.region === 'CN') {
    const province = location.province
      ? provinces.find((item) => item.code === location.province)
      : undefined
    const city = province?.cities.find((item) => item.code === location.city)
    return city?.name ?? province?.name ?? '中国'
  }
  return getRegionName(location.region, 'en-US') || location.region
}

/** 生成一行式系统提示；工具说明由 providerContext 追加在后面 */
export const createSystemPrompt = ({
  provider,
  model,
  modelName,
  locale,
  location,
  now = new Date(),
}: SystemPromptOptions): string =>
  [
    `You are ${modelName ?? displayModelName(provider, model)}.`,
    `Now is ${formatNow(now)}.`,
    ...(location ? [`IP location ${displayLocation(location)}.`] : []),
    `Platform: ${isTauriShell() ? 'APP' : 'Web'}.`,
    `Language ${locale}.`,
  ].join(' ')
