import { useState, type FormEvent } from 'react'
import { Form, Input } from './Form'
import { Modal } from './Modal'
import { Button } from './ui'

export type PromptState = {
  title: string
  label: string
  value: string
  placeholder?: string
  submitLabel: string
  onSubmit: (value: string) => Promise<void>
}

/** 单行输入弹窗（重命名、分支名等）：提交失败时保留输入并在框下说明原因。 */
export function PromptDialog({ prompt, onClose }: { prompt: PromptState; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const value = String(new FormData(event.currentTarget).get('value') || '').trim()
    if (!value) { setError(`${prompt.label}不能为空`); return }
    setBusy(true)
    setError('')
    try {
      await prompt.onSubmit(value)
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Herdr 操作失败')
    } finally {
      setBusy(false)
    }
  }
  return <Modal title={prompt.title} className="prompt-modal" busy={busy} onClose={onClose}><Form className="form-stack" onSubmit={(event) => void submit(event)}><label className="field"><span className="field-label">{prompt.label}</span><Input aria-label={prompt.label} className={error ? 'input input-error' : 'input'} name="value" defaultValue={prompt.value} placeholder={prompt.placeholder} data-initial-focus autoComplete="off" aria-invalid={Boolean(error)} aria-describedby={error ? 'prompt-error' : undefined}/>{error && <span className="field-error" id="prompt-error" role="alert">{error}</span>}</label><div className="modal-actions"><Button type="button" className="button-secondary" disabled={busy} onClick={onClose}>取消</Button><Button type="submit" className="button-primary" pending={busy}>{prompt.submitLabel}</Button></div></Form></Modal>
}
