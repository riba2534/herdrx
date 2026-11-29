import { memo, useCallback, useState, type RefObject } from 'react'
import { useConsoleControls } from '../../lib/console/useConsoleControls'
import { useConsoleLive } from '../../lib/console/useConsoleLive'
import type { ConsoleMode } from '../../lib/console/claudeScreen'
import type { ChatRecord } from '../../lib/structuredChatTypes'
import type { WorkbenchClient } from '../../lib/workbench'
import type { HibernationState, Pane } from '../../types'
import type { OpenTerminal } from './cardParts'
import { ConsoleStatusBar } from './ConsoleStatusBar'
import { InteractionPanel } from './InteractionPanel'

/**
 * 对话视图输入框上方的一组：运行状态栏与交互卡片。读屏状态只在这里流动，画面每变一次
 * 只重渲染这一小块，不带着整条对话流和输入框一起重渲染。只对 Claude pane 读屏。
 * 没有展开的卡片时标上 `data-dock`：空闲的模式胶囊停到下面输入区的工具行里，不单独占一行。
 */
export const ConsoleControls = memo(function ConsoleControls({ hostID, pane, client, records, hibernation, hibernationMode, onActiveChange, openTerminal, sendQueuedRef, selected = true }: {
  hostID: string
  pane: Pane
  client: WorkbenchClient
  records: readonly ChatRecord[]
  hibernation?: HibernationState
  hibernationMode?: ConsoleMode | null
  /** 交互卡片展开（顶替输入框）时为 true。 */
  onActiveChange: (active: boolean) => void
  openTerminal: OpenTerminal
  /** 状态栏在有排队、没被锁住时填入立即发送，输入框空着按 Ctrl/Cmd+Enter 时调用。 */
  sendQueuedRef: RefObject<(() => void) | null>
  /** 这个 pane 是否选中：Shell 分屏时只有选中的 pane 接 Esc 和卡片的数字键。Web UI 里始终选中。 */
  selected?: boolean
}) {
  const live = useConsoleLive({ hostID, paneID: pane.pane_id, client, enabled: pane.agent === 'claude' })
  const controls = useConsoleControls({ client, hostID, paneID: pane.pane_id, mode: live.mode })
  // 休眠后画面上是 shell，Claude 留下的输入框会被认成默认模式：胶囊改显示休眠前记下的，按键会进 shell，只显示不能点。
  const status = hibernation ? { ...live, mode: hibernationMode ?? null } : live
  const [expanded, setExpanded] = useState(false)
  const [dialog, setDialog] = useState(false)
  const report = useCallback((active: boolean) => {
    setExpanded(active)
    onActiveChange(active)
  }, [onActiveChange])
  const locked = hibernation ? '已休眠，唤醒后才能切换模式' : dialog ? '终端正弹着对话框，先处理它再切换模式、中断或立即发送' : undefined
  return <div className="chat-console-controls" data-dock={!expanded || undefined}>
    <ConsoleStatusBar live={status} working={pane.agent_status === 'working'} locked={locked} onInterrupt={controls.interrupt} onCycleMode={controls.cycleMode} onSendNow={controls.sendNow} sendQueuedRef={sendQueuedRef} selected={selected}/>
    <InteractionPanel hostID={hostID} pane={pane} records={records} live={live} onActiveChange={report} onDialogChange={setDialog} openTerminal={openTerminal} selected={selected}/>
  </div>
})
