/** 内联给模型前：普通图片长边最多保留 4096 像素；SVG 统一渲染成 1024×1024 */
const MAX_IMAGE_EDGE = 4096
const SVG_SIZE = 1024
const SVG_BACKGROUND = '#808080'
const SVG_MIME = 'image/svg+xml'

export type InlineImage = { blob: Blob; mimeType: string }

const loadImage = async (blob: Blob): Promise<{ image: HTMLImageElement; url: string } | null> => {
  const url = URL.createObjectURL(blob)
  const image = new Image()
  try {
    image.src = url
    await image.decode()
    return { image, url }
  } catch {
    URL.revokeObjectURL(url)
    return null
  }
}

const encode = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality))

/** SVG 只有 viewBox 没有宽高时，用 viewBox 的比例决定画布里的留白 */
const readViewBox = async (blob: Blob): Promise<{ width: number; height: number } | null> => {
  try {
    const text = await blob.text()
    const match = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(text)
    if (!match) {
      return null
    }
    const width = Number(match[1])
    const height = Number(match[2])
    return width > 0 && height > 0 ? { width, height } : null
  } catch {
    return null
  }
}

/** SVG 以 #808080 为背景渲染成 1024×1024 的 PNG，避免透明 SVG 在模型里变成黑底 */
const renderSvg = async (blob: Blob): Promise<InlineImage | null> => {
  const typed =
    blob.type === SVG_MIME ? blob : new Blob([await blob.arrayBuffer()], { type: SVG_MIME })
  const loaded = await loadImage(typed)
  if (!loaded) {
    return null
  }
  const { image, url } = loaded
  try {
    const canvas = document.createElement('canvas')
    canvas.width = SVG_SIZE
    canvas.height = SVG_SIZE
    const context = canvas.getContext('2d')
    if (!context) {
      return null
    }
    context.fillStyle = SVG_BACKGROUND
    context.fillRect(0, 0, SVG_SIZE, SVG_SIZE)
    const box = await readViewBox(typed)
    const width = image.naturalWidth || box?.width || SVG_SIZE
    const height = image.naturalHeight || box?.height || SVG_SIZE
    const scale = Math.min(SVG_SIZE / width, SVG_SIZE / height)
    const drawWidth = Math.max(1, Math.round(width * scale))
    const drawHeight = Math.max(1, Math.round(height * scale))
    context.drawImage(
      image,
      Math.round((SVG_SIZE - drawWidth) / 2),
      Math.round((SVG_SIZE - drawHeight) / 2),
      drawWidth,
      drawHeight
    )
    const rendered = await encode(canvas, 'image/png')
    return rendered ? { blob: rendered, mimeType: 'image/png' } : null
  } finally {
    URL.revokeObjectURL(url)
  }
}

const resizeRaster = async (blob: Blob, mimeType: string): Promise<InlineImage> => {
  const loaded = await loadImage(blob)
  if (!loaded) {
    return { blob, mimeType }
  }
  const { image, url } = loaded
  try {
    const longest = Math.max(image.naturalWidth, image.naturalHeight)
    if (!longest || longest <= MAX_IMAGE_EDGE) {
      return { blob, mimeType }
    }
    const scale = MAX_IMAGE_EDGE / longest
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) {
      return { blob, mimeType }
    }
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    // JPEG / WebP 保持原格式，其余（PNG、GIF）统一转 PNG；动图在这一步只保留一帧
    const type =
      blob.type === 'image/jpeg' || blob.type === 'image/webp' ? blob.type : 'image/png'
    const resized = await encode(canvas, type, 0.92)
    return resized ? { blob: resized, mimeType: type } : { blob, mimeType }
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** 返回可内联的图片副本；SVG 渲染失败时返回 null，调用方跳过内联 */
export const resizeInlineImage = async (blob: Blob, mimeType: string): Promise<InlineImage | null> =>
  mimeType === SVG_MIME ? renderSvg(blob) : resizeRaster(blob, mimeType)
