import { WorkbenchClient } from './workbench'

const CONNECT_TIMEOUT_MS = 15_000

/**
 * 在没有打开工作台的页面（手机任务列表）上调用一次 Herdr 方法：临时连上这台主机，
 * 调用后立刻断开。只用于用户显式确认过的操作；连接失败不重试，由调用方说明原因。
 */
export async function callHost<T = unknown>(hostID: string, method: string, params: unknown): Promise<T> {
  const client = new WorkbenchClient(hostID)
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let off: (() => unknown) | undefined
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        off?.()
        if (error) reject(error)
        else resolve()
      }
      const timer = window.setTimeout(() => finish(new Error('连接主机超时，请打开这台主机查看连接状态')), CONNECT_TIMEOUT_MS)
      off = client.onState((state, message) => {
        if (state === 'ready') finish()
        else if (state === 'offline') finish(new Error(message || '主机暂时不可用，请打开这台主机查看连接状态'))
      })
      if (settled) off()
      client.connect()
    })
    return await client.call<T>(method, params)
  } finally {
    client.dispose()
  }
}
