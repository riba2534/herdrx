/**
 * 页面最后一次有人操作的时刻，工作台连接把它报给服务端，休眠据此判断「有人在看」。
 * 只认用户动作：scroll 会被对话页自动滚到底触发，visibilitychange 在窗口被挡住又露出时也会触发，
 * 页面自己 focus 输入框也不算。用 Date.now()：Mac 睡眠时 performance.now() 不走。
 */

const USE_EVENTS = ['keydown', 'pointerdown', 'touchstart', 'wheel'] as const
/** 闲了这么久之后的第一次操作立即通知，不等下一次 presence。 */
const IDLE_SPELL_MS = 5000

let lastUse = Date.now() // 打开页面算一次操作
const listeners = new Set<() => void>()

function use() {
  const now = Date.now()
  const idle = now - lastUse
  lastUse = now
  if (idle >= IDLE_SPELL_MS) for (const listener of listeners) listener()
}

for (const type of USE_EVENTS) window.addEventListener(type, use, { capture: true, passive: true })
window.addEventListener('focus', (event) => { if (event.target === event.currentTarget) use() })

export function idleMilliseconds() {
  return Math.max(0, Date.now() - lastUse)
}

export function onUseAfterIdle(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
