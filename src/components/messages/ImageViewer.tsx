import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { IconCloseOutline16 } from '../base/icons.js'
import styles from './ImageViewer.module.css'

type Transform = { scale: number; x: number; y: number }

const IDENTITY: Transform = { scale: 1, x: 0, y: 0 }
const MAX_SCALE = 4

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/**
 * 全屏图片查看：图片按自身比例 contain 在可用区域内，不拉伸也不裁切。
 * 双指缩放与单指拖动只作用于图片（touch-action: none），不会把整个界面放大。
 * 打开时压入一条历史记录，Android 返回键先关闭查看器；桌面端点遮罩或 Esc 关闭。
 */
export const ImageViewer = ({
  url,
  name,
  onClose,
}: {
  url: string
  name: string
  onClose: () => void
}) => {
  const t = useTranslate()
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const imageRef = useRef<HTMLImageElement>(null)
  const [transform, setTransform] = useState<Transform>(IDENTITY)
  const transformRef = useRef(transform)
  transformRef.current = transform

  const finish = () => {
    window.clearTimeout(timer.current)
    closeRef.current()
  }

  const close = () => {
    if (closingRef.current) {
      return
    }
    closingRef.current = true
    setClosing(true)
    timer.current = window.setTimeout(finish, 160)
  }

  useEffect(() => {
    const token = `image-${Date.now()}-${Math.random()}`
    history.pushState({ ...history.state, [token]: true }, '')
    let popped = false
    const onPop = () => {
      popped = true
      if (closingRef.current) {
        finish()
      } else {
        close()
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close()
      }
    }
    window.addEventListener('popstate', onPop)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('popstate', onPop)
      document.removeEventListener('keydown', onKeyDown)
      window.clearTimeout(timer.current)
      // 通过按钮或遮罩关闭时把历史记录退掉，避免下次返回多退一步
      if (!popped) {
        history.back()
      }
    }
    // 只在挂载时压入历史；close / finish 通过闭包读取 ref，不随渲染重建
  }, [])

  // 手势只改图片的 transform：双指缩放、放大后单指拖动，边界限制在图片范围内
  useEffect(() => {
    const node = imageRef.current
    if (!node) {
      return
    }
    const points = new Map<number, { x: number; y: number }>()
    let startDistance = 0
    let startScale = 1
    let panOrigin = { x: 0, y: 0 }
    let offsetOrigin = IDENTITY
    const apply = (scale: number, x: number, y: number) => {
      transformRef.current = { scale, x, y }
      setTransform({ scale, x, y })
    }
    const sync = (event: TouchEvent) => {
      points.clear()
      for (const touch of Array.from(event.touches)) {
        points.set(touch.identifier, { x: touch.clientX, y: touch.clientY })
      }
    }
    const distance = () => {
      const [first, second] = [...points.values()]
      return Math.hypot(first.x - second.x, first.y - second.y)
    }
    const bounds = (scale: number) => ({
      x: Math.max(0, ((scale - 1) * node.clientWidth) / 2),
      y: Math.max(0, ((scale - 1) * node.clientHeight) / 2),
    })
    const settle = () => {
      const scale = transformRef.current.scale
      if (scale <= 1) {
        apply(1, 0, 0)
        return
      }
      const limit = bounds(scale)
      apply(
        scale,
        clamp(transformRef.current.x, -limit.x, limit.x),
        clamp(transformRef.current.y, -limit.y, limit.y)
      )
    }
    const onStart = (event: TouchEvent) => {
      sync(event)
      if (points.size >= 2) {
        startDistance = distance()
        startScale = transformRef.current.scale
      } else if (points.size === 1) {
        const [touch] = points.values()
        panOrigin = { x: touch.x, y: touch.y }
        offsetOrigin = transformRef.current
      }
    }
    const onMove = (event: TouchEvent) => {
      if (points.size >= 2) {
        event.preventDefault()
        sync(event)
        if (points.size < 2) {
          return
        }
        const scale = clamp(startScale * (distance() / (startDistance || 1)), 1, MAX_SCALE)
        const limit = bounds(scale)
        apply(
          scale,
          clamp(transformRef.current.x, -limit.x, limit.x),
          clamp(transformRef.current.y, -limit.y, limit.y)
        )
        return
      }
      if (points.size === 1 && transformRef.current.scale > 1) {
        event.preventDefault()
        sync(event)
        if (points.size !== 1) {
          return
        }
        const [touch] = points.values()
        const scale = transformRef.current.scale
        const limit = bounds(scale)
        apply(
          scale,
          clamp(offsetOrigin.x + touch.x - panOrigin.x, -limit.x, limit.x),
          clamp(offsetOrigin.y + touch.y - panOrigin.y, -limit.y, limit.y)
        )
      }
    }
    const onEnd = (event: TouchEvent) => {
      sync(event)
      if (points.size === 0) {
        settle()
        return
      }
      if (points.size === 1) {
        const [touch] = points.values()
        panOrigin = { x: touch.x, y: touch.y }
        offsetOrigin = transformRef.current
      }
    }
    node.addEventListener('touchstart', onStart, { passive: false })
    node.addEventListener('touchmove', onMove, { passive: false })
    node.addEventListener('touchend', onEnd, { passive: false })
    node.addEventListener('touchcancel', onEnd, { passive: false })
    return () => {
      node.removeEventListener('touchstart', onStart)
      node.removeEventListener('touchmove', onMove)
      node.removeEventListener('touchend', onEnd)
      node.removeEventListener('touchcancel', onEnd)
    }
  }, [])

  return createPortal(
    <div
      className={`${styles.overlay}${closing ? ` ${styles.closing}` : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={name}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          close()
        }
      }}
    >
      <button type="button" className={styles.close} aria-label={t('close')} onClick={close}>
        <IconCloseOutline16 />
      </button>
      <img
        ref={imageRef}
        className={styles.image}
        src={url}
        alt={name}
        style={{
          transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
        }}
      />
    </div>,
    document.body
  )
}
