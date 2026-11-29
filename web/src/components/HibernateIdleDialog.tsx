import { useId, useState } from 'react'
import { Modal } from './Modal'
import { Button } from './ui'
import { api } from '../lib/api'
import { hibernateError } from '../lib/hibernation'
import './HibernateIdleDialog.css'

// session_id 是打开对话框时列表里的会话编号：中途换了会话，服务端回 session_changed，这一条记为跳过。
export type IdleSession = { host_id: string; pane_id: string; session_id?: string; title: string; place: string }
type Outcome = { ok: true } | { ok: false; error: string }

const sessionKey = (session: IdleSession) => `${session.host_id}:${session.pane_id}`

/**
 * 「休眠空闲会话」：列出空闲或已完成、还没休眠的 Claude 会话，默认全选。确认后逐个顺序休眠，
 * 每条写明结果；一个跳过不影响下一个，也不自动重试。开始以后不能中途关掉，免得请求还在跑、结果却没人看。
 */
export function HibernateIdleDialog({ sessions, onClose, onDone }: { sessions: IdleSession[]; onClose: () => void; onDone: () => void }) {
  const [selected, setSelected] = useState(() => new Set(sessions.map(sessionKey)))
  const [results, setResults] = useState<ReadonlyMap<string, Outcome>>(new Map())
  const [current, setCurrent] = useState('')
  const [running, setRunning] = useState(false)
  const descriptionID = useId()
  const started = running || results.size > 0
  const chosen = sessions.filter((session) => selected.has(sessionKey(session)))

  const toggle = (key: string) => setSelected((value) => {
    const next = new Set(value)
    if (!next.delete(key)) next.add(key)
    return next
  })
  const run = async () => {
    setRunning(true)
    for (const session of chosen) {
      const key = sessionKey(session)
      setCurrent(key)
      let outcome: Outcome
      try {
        await api.hibernate(session.host_id, session.pane_id, session.session_id)
        outcome = { ok: true }
      } catch (reason) {
        outcome = { ok: false, error: hibernateError(reason) }
      }
      setResults((value) => new Map(value).set(key, outcome))
    }
    setCurrent('')
    setRunning(false)
    onDone()
  }
  const statusText = (key: string) => {
    const outcome = results.get(key)
    if (outcome) return outcome.ok ? '已休眠' : `跳过：${outcome.error}`
    if (key === current) return '正在休眠…'
    if (!started) return ''
    return selected.has(key) ? '等待中' : '未选择'
  }

  return <Modal title="休眠空闲会话" className="hibernate-idle" busy={running} descriptionID={descriptionID} onClose={onClose}>
    {sessions.length === 0
      ? <>
        <p id={descriptionID} className="hibernate-idle-hint">没有可以休眠的会话：只有空闲或已完成、还没休眠的 Claude 会话会列在这里。</p>
        <div className="modal-actions"><Button className="button-primary" data-initial-focus onClick={onClose}>关闭</Button></div>
      </>
      : <>
        <p id={descriptionID} className="hibernate-idle-hint">勾选的会话里 Claude 会退出以释放远程主机资源，会话记录保留；之后点「恢复」或在会话里发消息，会在原终端恢复。如果终端是用「claude; exit」一类命令启动的，Claude 退出后终端会跟着关闭。</p>
        <ul className="hibernate-idle-list" aria-label="空闲会话">
          {sessions.map((session) => {
            const key = sessionKey(session)
            const outcome = results.get(key)
            const status = statusText(key)
            return <li key={key} className={outcome ? outcome.ok ? 'hibernate-idle-done' : 'hibernate-idle-skipped' : undefined}>
              <label>
                <input type="checkbox" checked={selected.has(key)} disabled={started} onChange={() => toggle(key)}/>
                <span className="hibernate-idle-text"><strong>{session.title}</strong>{session.place && <small>{session.place}</small>}</span>
              </label>
              {status && <span className="hibernate-idle-status" role={outcome ? 'status' : undefined}>{status}</span>}
            </li>
          })}
        </ul>
        <div className="modal-actions">
          {started && !running
            ? <Button className="button-primary" data-initial-focus onClick={onClose}>完成</Button>
            : <>
              <Button className="button-secondary" disabled={running} onClick={onClose}>取消</Button>
              <Button className="button-primary" pending={running} disabled={running || chosen.length === 0} onClick={() => void run()}>{`休眠所选（${chosen.length}）`}</Button>
            </>}
        </div>
      </>}
  </Modal>
}
