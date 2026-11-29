import { CornerDownLeft, LoaderCircle } from 'lucide-react'

/**
 * 排队条：Claude 忙时收到的消息先排队，等下一个工具回合或这一轮结束才发给它；内容来自读屏，只读。
 * 认不出是哪几条（`queued` 为空）时只显示在排队。
 */
export function ConsoleQueue({ queued, pending, locked, onSendNow }: { queued: readonly string[]; pending: boolean; locked?: string; onSendNow: () => void }) {
  return <div className="console-queue" role="region" aria-label="排队中的消息">
    <div className="console-queue-head">
      <span className="console-queue-title">排队中</span>
      <span className="console-queue-hint">Claude 会在下一个工具回合或这一轮结束时收到。立即发送会打断正在生成的回复；正在跑的命令不会中止，转到后台继续</span>
      <button
        type="button"
        className="console-button console-queue-send"
        disabled={pending || Boolean(locked)}
        aria-busy={pending || undefined}
        aria-label="立即发送：现在就发给 Claude。正在生成的回复会被打断，带上排队的消息重来；正在跑的命令不会中止，转到后台继续"
        data-tooltip={locked || '现在就发给 Claude：正在生成的回复会被打断，带上排队的消息重来；正在跑的命令不会中止，转到后台跑完再通知 Claude · Ctrl/Cmd+Enter'}
        onClick={onSendNow}
      >
        {pending ? <LoaderCircle className="console-spin" size={13} aria-hidden="true"/> : <CornerDownLeft size={13} aria-hidden="true"/>}立即发送
      </button>
    </div>
    {queued.length > 0 && <ul className="console-queue-list">{queued.map((text, index) => <li key={index}>{text}</li>)}</ul>}
  </div>
}
