import { create } from 'zustand'
import type { TtsVoice } from './api/speech.js'
import { normalizeLocation, type UserLocation } from './location.js'

export type Locale = 'zh-CN' | 'en-US'

/** 界面语言偏好：system 表示跟随系统，系统语言不是中文时用英文 */
export type LocalePreference = Locale | 'system'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

/** 推理强度：映射为标准 Chat API 的 reasoning_effort，off 表示关闭思考 */
export type ReasoningEffort = 'off' | 'low' | 'high' | 'max'

/** 自动检查更新的间隔（天）；never 表示只在手动点「立即检查」时请求 */
export type UpdateInterval = 1 | 7 | 30 | 'never'

/** pi-ai 支持的协议；provider 由设置里另行选择 */
export const PI_APIS = [
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'mistral-conversations',
] as const

/**
 * 模型声明的输入模态。pi-ai 只区分 text / image；
 * audio / video 作为能力标注保留，发送侧只取前两种。
 */
export const INPUT_MODALITIES = ['text', 'image', 'audio', 'video'] as const
export type InputModality = (typeof INPUT_MODALITIES)[number]

/** 所有模型请求统一由 pi-ai 发出；DeepSeek 的 OCR、搜索等工具另用独立的 Key */
export type ProviderConfig = {
  /** 模型请求用的 Key */
  apiKey: string
  /** DeepSeek 工具服务（OCR、联网搜索、网页抓取）的 Key；换模型后仍可用 */
  serviceApiKey: string
  /** 该提供商使用的模型名 */
  model: string
  /** pi-ai：提供商标识，用于自动适配各家兼容差异 */
  piProvider: string
  /** pi-ai：协议标识，见 PI_APIS */
  piApi: string
  /** pi-ai：独立端点，留空按 provider / 协议用官方默认值 */
  piBaseUrl: string
  /** 上下文窗口；null 表示按内置模型目录自动匹配，匹配不到用 1M */
  contextWindow: number | null
  /** 最大输出；null 表示按内置模型目录自动匹配，匹配不到用 384k */
  maxTokens: number | null
  /** 输入模态；null 表示按内置模型目录自动匹配，文本始终可用 */
  inputModalities: InputModality[] | null
}

const DEFAULT_PROVIDER: ProviderConfig = {
  apiKey: '',
  serviceApiKey: '',
  model: 'deepseek-flash',
  piProvider: 'deepseek',
  piApi: 'openai-completions',
  piBaseUrl: '',
  contextWindow: null,
  maxTokens: null,
  inputModalities: null,
}

const positiveOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null

/** 读取模态数组：非法或空值视为自动，文本始终补齐 */
const readModalities = (value: unknown): InputModality[] | null => {
  if (!Array.isArray(value)) {
    return null
  }
  const picked = INPUT_MODALITIES.filter((modality) => value.includes(modality))
  if (picked.length === 0) {
    return null
  }
  return picked.includes('text') ? picked : ['text', ...picked]
}

/** 内容安全审核档位：只有官方 DeepSeek 端点支持 safety_check */
export type SafetyLevel = 'high' | 'low'

/** 本机设置，存 localStorage：API Key、语言、主题、位置、朗读音色、深度思考与智能搜索开关、侧边栏收起状态 */
type Settings = {
  apiKey: string | null
  provider: ProviderConfig
  locale: Locale
  localePreference: LocalePreference
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  reasoningEffort: ReasoningEffort
  search: boolean
  /** SVG 作为图片发送；关闭时按普通文件由 OCR 读取 */
  svgAsImage: boolean
  safetyLevel: SafetyLevel
  siderCollapsed: boolean
  updateInterval: UpdateInterval
}

const KEYS = {
  apiKey: 'chat-demo:api-key',
  provider: 'chat-demo:provider',
  locale: 'chat-demo:locale',
  localePreference: 'chat-demo:locale-preference',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  ttsVoice: 'chat-demo:tts-voice',
  reasoningEffort: 'chat-demo:reasoning-effort',
  thinking: 'chat-demo:thinking',
  search: 'chat-demo:search',
  svgAsImage: 'chat-demo:svg-as-image',
  safetyLevel: 'chat-demo:safety-level',
  siderCollapsed: 'chat-demo:sider-collapsed',
  updateInterval: 'chat-demo:update-interval',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

/** 系统语言：任一系统语言是中文就用简体中文，匹配不上统一走英文 */
export const systemLocale = (): Locale => {
  const languages =
    typeof navigator === 'undefined' || !navigator.languages?.length
      ? [typeof navigator === 'undefined' ? 'en' : navigator.language]
      : navigator.languages
  return languages.some((language) => language.toLowerCase().startsWith('zh')) ? 'zh-CN' : 'en-US'
}

/** 未保存过时跟随系统；旧版保存过具体语言则迁移为同等偏好 */
const initialLocalePreference = (): LocalePreference => {
  const saved = read(KEYS.localePreference)
  if (saved === 'system' || saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  const legacy = read(KEYS.locale)
  return legacy === 'zh-CN' || legacy === 'en-US' ? legacy : 'system'
}

const initialLocaleState = () => {
  const localePreference = initialLocalePreference()
  return {
    localePreference,
    locale: localePreference === 'system' ? systemLocale() : localePreference,
  }
}

/** 未选择位置时的默认值：北京市 */
const DEFAULT_LOCATION: UserLocation = { region: 'CN', province: '110000', city: '110100' }

const initialLocation = (): UserLocation => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return DEFAULT_LOCATION
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : DEFAULT_LOCATION
      : { region: location.region }
  } catch {
    return DEFAULT_LOCATION
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

/** 读取提供商配置；损坏或字段缺失时回落到默认值 */
const readProvider = (): ProviderConfig => {
  const raw = read(KEYS.provider)
  if (!raw) {
    return DEFAULT_PROVIDER
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ProviderConfig> & { kind?: string }
    // 旧版三分流配置里的模型名属于另一条路径，统一后直接回到默认的标准 Chat API 配置
    if (parsed.kind && parsed.kind !== 'pi') {
      return DEFAULT_PROVIDER
    }
    return {
      apiKey: parsed.apiKey ?? '',
      serviceApiKey: parsed.serviceApiKey ?? '',
      model: parsed.model?.trim() || DEFAULT_PROVIDER.model,
      piProvider: parsed.piProvider?.trim() || DEFAULT_PROVIDER.piProvider,
      piApi: parsed.piApi?.trim() || DEFAULT_PROVIDER.piApi,
      piBaseUrl: parsed.piBaseUrl ?? '',
      contextWindow: positiveOrNull(parsed.contextWindow),
      maxTokens: positiveOrNull(parsed.maxTokens),
      inputModalities: readModalities(parsed.inputModalities),
    }
  } catch {
    return DEFAULT_PROVIDER
  }
}

/** 旧版把 Key 单独存一份；升级后迁移到模型配置，避免用户再填一次 */
const initialProvider = (): ProviderConfig => {
  const provider = readProvider()
  const legacy = read(KEYS.apiKey)
  return legacy && !provider.apiKey ? { ...provider, apiKey: legacy } : provider
}

/** 旧版本只有 thinking 开关：true 视为 high，false 视为 off */
const initialReasoningEffort = (): ReasoningEffort => {
  const saved = read(KEYS.reasoningEffort)
  if (saved === 'off' || saved === 'low' || saved === 'high' || saved === 'max') {
    return saved
  }
  return read(KEYS.thinking) === 'true' ? 'high' : 'off'
}

/** 未保存过时使用服务端默认音色 stella（海星） */
const initialTtsVoice = (): TtsVoice => (read(KEYS.ttsVoice) === 'tide' ? 'tide' : 'stella')

/** 自动检查更新默认每天一次，与旧行为一致 */
const initialUpdateInterval = (): UpdateInterval => {
  const saved = read(KEYS.updateInterval)
  if (saved === 'never') {
    return 'never'
  }
  const days = Number(saved)
  return days === 7 || days === 30 ? days : 1
}

export const useSettings = create<Settings>(() => ({
  apiKey: read(KEYS.apiKey),
  provider: initialProvider(),
  ...initialLocaleState(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  ttsVoice: initialTtsVoice(),
  reasoningEffort: initialReasoningEffort(),
  search: read(KEYS.search) === 'true',
  svgAsImage: read(KEYS.svgAsImage) !== 'false',
  safetyLevel: read(KEYS.safetyLevel) === 'low' ? 'low' : 'high',
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
  updateInterval: initialUpdateInterval(),
}))

/** 官方 DeepSeek 端点判定：safety_check 等扩展字段只对这类请求下发 */
export const isDeepSeekEndpoint = (provider: string, baseUrl: string): boolean =>
  provider === 'deepseek' || baseUrl.includes('deepseek.com')

export const setLocalePreference = (localePreference: LocalePreference) => {
  write(KEYS.localePreference, localePreference)
  useSettings.setState({
    localePreference,
    locale: localePreference === 'system' ? systemLocale() : localePreference,
  })
}

/** 跟随系统时，系统语言变化要重新解析界面语言 */
if (typeof window !== 'undefined') {
  window.addEventListener('languagechange', () => {
    if (useSettings.getState().localePreference === 'system') {
      useSettings.setState({ locale: systemLocale() })
    }
  })
}

export const setLocation = (value: UserLocation | null) => {
  const location = normalizeLocation(value)
  write(KEYS.location, location ? JSON.stringify(location) : null)
  useSettings.setState({ location })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setTtsVoice = (ttsVoice: TtsVoice) => {
  write(KEYS.ttsVoice, ttsVoice)
  useSettings.setState({ ttsVoice })
}

export const setProviderConfig = (patch: Partial<ProviderConfig>) => {
  const provider = { ...useSettings.getState().provider, ...patch }
  write(KEYS.provider, JSON.stringify(provider))
  useSettings.setState({ provider })
}

export const setApiKey = (apiKey: string | null) => {
  write(KEYS.apiKey, apiKey)
  useSettings.setState({ apiKey })
}

export const setReasoningEffort = (reasoningEffort: ReasoningEffort) => {
  write(KEYS.reasoningEffort, reasoningEffort)
  useSettings.setState({ reasoningEffort })
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setSvgAsImage = (svgAsImage: boolean) => {
  write(KEYS.svgAsImage, String(svgAsImage))
  useSettings.setState({ svgAsImage })
}

export const setSafetyLevel = (safetyLevel: SafetyLevel) => {
  write(KEYS.safetyLevel, safetyLevel)
  useSettings.setState({ safetyLevel })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}

export const setUpdateInterval = (updateInterval: UpdateInterval) => {
  write(KEYS.updateInterval, String(updateInterval))
  useSettings.setState({ updateInterval })
}
