declare module '*.module.css' {
  const classes: Record<string, string>
  export default classes
}

declare module '*.css' {}

declare module '*.svg' {
  const src: string
  export default src
}

/** 公开 API 的地址，见 rspack.config.ts 的 createConfig */
declare const __API_ORIGIN__: string

/** 构建哈希与时间；由发布流水线注入，本地构建为 dev / 当前时间 */
declare const __BUILD_HASH__: string
declare const __BUILD_TIME__: string

/** 仓库根目录的 LICENSE 原文，由 asset/source 规则处理 */
declare module '*LICENSE' {
  const text: string
  export default text
}

/** Prism 语言包通过副作用注册到全局 Prism */
declare module 'prismjs/components/*' {}

/** KaTeX 化学公式扩展通过副作用注册到 KaTeX */
declare module 'katex/contrib/mhchem' {}
