import { describe, expect, it } from 'vitest'
import { plainScreenLine } from '../ansiScreen'
import { parseClaudeScreen, parseMode, parseSpinner, screenPreview } from './claudeScreen'
import idle from './__fixtures__/idle.ansi.txt?raw'
import working1 from './__fixtures__/working-1.ansi.txt?raw'
import working2 from './__fixtures__/working-2.ansi.txt?raw'
import working3 from './__fixtures__/working-3.ansi.txt?raw'
import working4 from './__fixtures__/working-4.ansi.txt?raw'
import working5 from './__fixtures__/working-5.ansi.txt?raw'
import working6 from './__fixtures__/working-6.ansi.txt?raw'
import planDialog from './__fixtures__/plan-dialog.text.txt?raw'
import planFeedback from './__fixtures__/plan-feedback.text.txt?raw'
import planFeedbackTyped from './__fixtures__/plan-feedback-typed.text.txt?raw'
import questionMulti from './__fixtures__/question-multi.text.txt?raw'
import questionMultiStep2 from './__fixtures__/question-multi-step2.text.txt?raw'
import questionMultiSubmit from './__fixtures__/question-multi-submit.text.txt?raw'
import questionTyped from './__fixtures__/question-typed.text.txt?raw'
import questionTypeSomething from './__fixtures__/question-typesomething.text.txt?raw'
import trust from './__fixtures__/trust.text.txt?raw'

// 读屏帧里是 ANSI 行；夹具按行拆开后和工作台一样先去掉样式。
const ansi = (text: string) => text.split('\n').map(plainScreenLine)
const plain = (text: string) => text.split('\n')

describe('parseClaudeScreen on recorded screens', () => {
  it.each([
    ['working-1', working1, { verb: 'Wibbling', seconds: 15, tokens: 1200, thinking: true }, '·'],
    ['working-2', working2, { verb: 'Wibbling', seconds: 16, tokens: 1300, thinking: true }, '✻'],
    ['working-3', working3, { verb: 'Wibbling', seconds: 17, tokens: 1300, thinking: true }, '*'],
    ['working-4', working4, { verb: 'Wibbling', seconds: 17, tokens: 1400, thinking: true }, '✢'],
  ])('reads the spinner, the mode and the lines above it on %s', (_name, text, spinner, glyph) => {
    const screen = parseClaudeScreen(ansi(text))
    expect(screen.spinner).toMatchObject(spinner)
    expect(screen.spinner?.raw.startsWith(`${glyph} Wibbling…`)).toBe(true)
    expect(screen.mode).toBe('bypass')
    expect(screen.queued).toBeNull()
    expect(screen.preview.length).toBeGreaterThan(0)
    expect(screen.preview.length).toBeLessThanOrEqual(12)
    // 正文到 spinner 为止：spinner、输入框、状态栏、模式行都不进画面。
    expect(screen.preview.join('\n')).not.toMatch(/Wibbling|❯|bypass permissions|deepseek|\/effort|─{8}/)
  })

  it('keeps the latest content right above the spinner, without the shared indentation', () => {
    const screen = parseClaudeScreen(ansi(working4))
    expect(screen.preview).toContain('● Update(calc.py)')
    expect(screen.preview.at(-2)).toBe('  ⎿  $ python3 -c "import sys; sys.path.insert(0, \'/tmp/herdrx-spike/proj\'); import calc; assert calc.plus(2, 3) == 5;')
    expect(screen.preview.at(-1)).toBe('     assert not hasattr(calc, \'add\')" && echo "VERIFY OK"')
    expect(screen.preview).toContain('  Running 1 shell command…')
  })

  it('treats a frame without a spinner and the finished line as not working', () => {
    for (const text of [working5, working6, idle]) {
      const screen = parseClaudeScreen(ansi(text))
      expect(screen.spinner).toBeNull()
      expect(screen.mode).toBe('bypass')
    }
    // 上一轮的完成行不进画面。
    const done = parseClaudeScreen(ansi(idle))
    expect(done.preview.at(-1)).toBe('  - 验证通过：calc.plus(2, 3) == 5，且 calc 模块中已不存在 add（VERIFY OK）。')
    expect(done.preview.join('\n')).not.toContain('Cooked')
    expect(done.preview.join('\n')).not.toContain('/effort')
    expect(parseClaudeScreen(ansi(working5)).preview.at(-1)).toBe('  -')
  })

  it.each([
    ['plan-dialog', planDialog, 'ctrl+g to edit in Vim · ~/.claude/plans/calc-py-add-jolly-hamming.md'],
    ['plan-feedback', planFeedback, 'ctrl+g to edit in Vim · ~/.claude/plans/calc-py-add-jolly-hamming.md'],
    ['plan-feedback-typed', planFeedbackTyped, 'ctrl+g to edit in Vim · ~/.claude/plans/calc-py-add-jolly-hamming.md'],
    ['question-multi', questionMulti, 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel'],
    ['question-multi-step2', questionMultiStep2, 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel'],
    ['question-multi-submit', questionMultiSubmit, '2. Cancel'],
    ['question-typed', questionTyped, 'Enter to select · ↑/↓ to navigate · ctrl+g to edit in Vim · Esc to cancel'],
    ['question-typesomething', questionTypeSomething, 'Enter to select · ↑/↓ to navigate · ctrl+g to edit in Vim · Esc to cancel'],
    ['trust', trust, 'Enter to confirm · Esc to cancel', 11],
  ])('shows the dialog itself as the live preview on %s', (_name, text, last, count = 12) => {
    const screen = parseClaudeScreen(plain(text))
    // 对话框挡住了输入框和模式行；历史里的完成行、选项里的 ❯ 都不是 spinner 或输入框。
    expect(screen.spinner).toBeNull()
    expect(screen.mode).toBeNull()
    expect(screen.preview).toHaveLength(count)
    expect(screen.preview.at(-1)?.trim()).toBe(last)
  })

  it('does not take a dialog option under a rule for the input box', () => {
    // 光标停在横线下方的 `4. Chat about this` 上时，那一行不是输入框。
    const lines = plain(questionMulti).map((line) => line.replace('❯ 1. pytest', '  1. pytest').replace('  4. Chat about this', '❯ 4. Chat about this'))
    expect(parseClaudeScreen(lines).preview.at(-1)?.trim()).toBe('Enter to select · Tab/Arrow keys to navigate · Esc to cancel')
  })
})

describe('queued messages', () => {
  // 照 2.1.326 的排法合成：排队的整行和 ❯ 同是灰字深底，续行缩进两格；本轮刚提交的提示 ❯ 灰、正文白。
  const gray = '\x1b[0m\x1b[38;2;153;153;153m\x1b[48;2;55;55;55m'
  const queuedRow = (text: string) => `${gray}❯ ${text}\x1b[0m\x1b[48;2;55;55;55m \x1b[0m`
  const queuedMore = (text: string) => `\x1b[0m\x1b[48;2;55;55;55m  \x1b[0m\x1b[38;2;153;153;153m\x1b[48;2;55;55;55m${text}\x1b[0m`
  const submittedRow = (text: string) => `${gray}❯ \x1b[0m\x1b[38;2;255;255;255m\x1b[48;2;55;55;55m${text}\x1b[0m`
  const submittedMore = (text: string) => `\x1b[0m\x1b[48;2;55;55;55m  \x1b[0m\x1b[38;2;255;255;255m\x1b[48;2;55;55;55m${text}\x1b[0m`
  const hint = '\x1b[0m\x1b[38;2;153;153;153m  ⎿  Queued · ctrl+enter to send now\x1b[0m'
  const bottom = ['', '\x1b[0m\x1b[38;2;215;119;87m✻\x1b[0m Determining… (5s)', '', '─'.repeat(40), '❯\xa0\x1b[7mP\x1b[0m\x1b[2mress up to edit queued messages\x1b[0m', '─'.repeat(40), '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt']
  const parse = (raw: string[]) => parseClaudeScreen(raw.map(plainScreenLine), raw)

  it('reads a queued message under the prompt being worked on and leaves both out of the preview', () => {
    const screen = parse(['⏺ 上一轮的回复。', '', submittedRow('先跑一遍测试'), submittedMore('只跑单测'), '', queuedRow('跑完把失败的列出来'), hint, ...bottom])
    expect(screen.spinner).toMatchObject({ verb: 'Determining', seconds: 5 })
    expect(screen.mode).toBe('auto')
    expect(screen.queued).toEqual(['跑完把失败的列出来'])
    expect(screen.preview).toEqual(['⏺ 上一轮的回复。', '❯ 先跑一遍测试', '  只跑单测'])
  })

  it('reads several queued messages in screen order, with blank and wrapped lines', () => {
    const blank = '\x1b[0m\x1b[48;2;55;55;55m   \x1b[0m'
    const screen = parse(['⏺ Bash(sleep 8)', '  ⎿ \xa0Running…', '', queuedRow('排队甲'), '', queuedRow('第一行'), blank, queuedMore('第三行'), '', queuedRow('一条很长的消息'), queuedMore('折到第二行'), hint, ...bottom])
    expect(screen.queued).toEqual(['排队甲', '第一行\n\n第三行', '一条很长的消息\n折到第二行'])
    expect(screen.preview).toEqual(['⏺ Bash(sleep 8)', '  ⎿ \xa0Running…'])
  })

  it('reads the queue right above the input box while Claude streams text without a spinner', () => {
    // 去掉 spinner 行就是输出正文时的样子。
    const screen = parse(['⏺ 一', '  二', '  三', '', queuedRow('排队甲'), hint, ...bottom.slice(2)])
    expect(screen.spinner).toBeNull()
    expect(screen.queued).toEqual(['排队甲'])
    // 正文的续行同样缩进两格，不算进排队的消息。
    expect(screen.preview).toEqual(['⏺ 一', '  二', '  三'])
  })

  it('only takes the whole hint right above the spinner or the input box', () => {
    expect(parse([queuedRow('Queued · ctrl+enter to send now 是什么意思'), hint, ...bottom]).queued).toEqual(['Queued · ctrl+enter to send now 是什么意思'])
    // 工具输出也用 ⎿；提示和 spinner 或输入框之间夹着别的内容、两样都没有，都不算排队。
    expect(parse(['⏺ Bash(jobs)', '  ⎿  Queued · 3 jobs', ...bottom]).queued).toBeNull()
    expect(parse([queuedRow('排队甲'), hint, '⏺ 新的输出', ...bottom]).queued).toBeNull()
    expect(parse([queuedRow('排队甲'), hint, '⏺ 新的输出', '', '─'.repeat(40), '❯ ', '─'.repeat(40)]).queued).toBeNull()
    expect(parse([queuedRow('排队甲'), hint]).queued).toBeNull()
  })

  it('reports a queue it cannot read as empty and keeps those lines in the preview', () => {
    const lines = ['⏺ 好的。', '', queuedRow('排队甲'), hint, ...bottom]
    // 只有纯文本时分不出排队的消息和刚提交的提示。
    const screen = parseClaudeScreen(lines.map(plainScreenLine))
    expect(screen.queued).toEqual([])
    expect(screen.preview).toEqual(['⏺ 好的。', '❯ 排队甲'])
    expect(parse(['⏺ 好的。', '', submittedRow('排队甲'), hint, ...bottom]).queued).toEqual([])
  })
})

describe('parseSpinner', () => {
  it('accepts every glyph and any missing segment', () => {
    expect(parseSpinner('✶ Herding…')).toEqual({ verb: 'Herding', thinking: false, raw: '✶ Herding…' })
    expect(parseSpinner('✳ Compacting conversation… (esc to interrupt)')).toMatchObject({ verb: 'Compacting conversation', thinking: false })
    expect(parseSpinner('  · Pondering… (1m 5s · ↑ 300 tokens)  ')).toMatchObject({ verb: 'Pondering', seconds: 65, tokens: 300, thinking: false, raw: '· Pondering… (1m 5s · ↑ 300 tokens)' })
    expect(parseSpinner('✻ Clauding… (1h 2m 3s · 2.5m tokens · thinking)')).toMatchObject({ seconds: 3723, tokens: 2_500_000, thinking: true })
    expect(parseSpinner('✢ Wibbling... (9s)')).toMatchObject({ verb: 'Wibbling', seconds: 9 })
  })

  it('rejects finished lines, message bullets and ordinary text', () => {
    expect(parseSpinner('✻ Cooked for 18s · done 3:11')).toBeNull()
    expect(parseSpinner('✻ Sautéed for 3s · done 3:14')).toBeNull()
    expect(parseSpinner('● Running 1 shell command…')).toBeNull()
    expect(parseSpinner('● Thinking for 1s…')).toBeNull()
    expect(parseSpinner('     · 要不要加类型注解？ → 要')).toBeNull()
    expect(parseSpinner('Wibbling… (15s)')).toBeNull()
  })

  it('only looks for the spinner near the input box', () => {
    const lines = ['* loading...', ...Array.from({ length: 13 }, (_, index) => `line ${index}`), '─'.repeat(20), '❯ ', '─'.repeat(20)]
    expect(parseClaudeScreen(lines).spinner).toBeNull()
    lines.splice(1, 0, '✻ Herding… (3s)')
    expect(parseClaudeScreen(lines).spinner).toBeNull()
    lines.splice(15, 0, '✻ Herding… (4s)')
    expect(parseClaudeScreen(lines).spinner).toMatchObject({ seconds: 4 })
  })
})

describe('parseMode', () => {
  it.each([
    ['⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents', 'bypass'],
    ['⏵⏵ auto mode on (shift+tab to cycle)', 'auto'],
    ['⏸ manual mode on', 'manual'],
    ['⏵⏵ accept edits on (shift+tab to cycle)', 'acceptEdits'],
    ['⏸ plan mode on (shift+tab to cycle)', 'plan'],
    // Claude Code 2.1.311 以 --permission-mode dontAsk 启动时实测的模式行。
    ["⏵⏵ don't ask on (shift+tab to cycle) · ← for agents", 'dontAsk'],
  ])('reads %s', (line, mode) => {
    expect(parseMode(['content', '─'.repeat(20), '❯ ', '─'.repeat(20), `  ${line}`, ''])).toBe(mode)
  })

  it('treats a Claude input box without a mode line as the default mode', () => {
    expect(parseClaudeScreen(['● 完成。', '─'.repeat(20), '❯ ', '─'.repeat(20), '  ? for shortcuts']).mode).toBe('default')
    // 对话框挡住输入框时认不出模式。
    expect(parseClaudeScreen(plain(questionMulti)).mode).toBeNull()
  })

  it('ignores other bottom lines and mode text far above the bottom', () => {
    expect(parseMode(['? for shortcuts'])).toBeNull()
    expect(parseMode(['⏸ plan mode on', 'a', 'b', 'c', 'd', 'e', 'f'])).toBeNull()
  })
})

describe('screenPreview', () => {
  it('drops finished lines and spinner lines', () => {
    expect(screenPreview(['a', '✻ Cooked for 18s · done 3:11', '✶ Worked for 1m 3s', '· Herding… (2s)', 'b'])).toEqual(['a', 'b'])
    expect(screenPreview(['✻ Cooked dinner for 2 people'])).toEqual(['✻ Cooked dinner for 2 people'])
  })

  it('limits the line count and drops rules and right-aligned hints', () => {
    const lines = ['    a', '', '    b', '──────────', `${' '.repeat(60)}↓`, '      c', `${' '.repeat(30)}deep code`]
    expect(screenPreview(lines)).toEqual(['a', 'b', '  c', `${' '.repeat(26)}deep code`])
    expect(screenPreview(lines, lines.length - 1, 2)).toEqual(['b', '  c'])
    expect(screenPreview([])).toEqual([])
  })
})
