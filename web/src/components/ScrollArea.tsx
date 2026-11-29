import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown } from 'lucide-react'
import './ScrollArea.css'

/** 可滚动的内容区：下面还有没露出来的内容时，底部渐隐并浮出「向下查看更多」，点一下往下翻。 */
export function ScrollArea({ className, children }: { className: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState(false)
  const update = useCallback(() => {
    const element = ref.current
    if (element) setMore(element.scrollHeight - element.scrollTop - element.clientHeight > 1)
  }, [])

  // 内容随渲染变化；尺寸变化（视口、卡片被压缩）交给 ResizeObserver。
  useLayoutEffect(() => { update() })

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    element.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(element)
    return () => {
      element.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [update])

  const scrollDown = () => {
    const element = ref.current
    element?.scrollBy({ top: element.clientHeight * 0.8, behavior: 'smooth' })
  }

  return <div className="scroll-area" data-more={more || undefined}>
    <div className={className} ref={ref}>{children}</div>
    {more && <button type="button" className="scroll-area-more" onClick={scrollDown}><ArrowDown size={14} aria-hidden="true"/>向下查看更多</button>}
  </div>
}
