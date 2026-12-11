/**
 * 紧凑活动组成组回归（settings `dsh-tui.activityGroups: compact | cards`）。
 *
 * 一层纯数据（scripts 直测 src/components/messages/activityRuns.ts）：
 *   - 连续 reasoning/tool 行（≥2）成一个 run；assistant 文本、user、notice、
 *     interrupt、job/subagent、present/files、图片结果、sendMessage、question、
 *     source-folded 与 thinkingFold=full 的 reasoning 都是硬边界
 *     （仅 `⏵` 进度叙述的 assistant 行随组折叠，有正文仍是边界）；
 *   - 聚合：思考次数/时长、工具按名（exec 按名+命令）、running/failed、
 *     第一个失败的 exit/signal/错误首行；
 *   - 折叠决策：默认折、Ctrl+O/expandedRows、approval 强制展开带存活成员的
 *     run，selection/seek/failureHint 指向被隐藏成员时强制展开；当前轮末尾的
 *     新失败保持展开，继续下一个工具或下一条用户消息后收回。
 *
 * 一层真终端（headless xterm，MessageList 真渲染）：
 *   - compact 折叠成一行摘要，成员卡隐藏；点摘要 / expandedRows / Ctrl+O 展开；
 *   - 失败数与错误行留在折叠摘要上；approval 强制展开运行中的工具卡；
 *   - present 交付卡、assistant 文本、user prompt 不被藏；
 *   - cards 模式逐字节保持旧行为；冻结行（resume/replay 形状）不崩；
 *   - 40 列窄宽度摘要不换行；loadOlder 形状（前插行）后照常成组；
 *   - Chat 的 channel.activityGroups 真的传到 MessageList。
 *
 * 渲染走真终端 + 真鼠标 SGR 事件，断言读视口文本。
 * 画面预览：DSH_TUI_DUMP_FRAMES=1 会把每个场景的终屏打出来。
 *
 * 运行：node --import tsx/esm scripts/verify-activity-runs.tsx
 */
process.env.DSH_TUI_LANG = 'en'
process.env.FORCE_COLOR = '3'

// 家目录隔离（Chat 的输入历史/设置快照落点）：DATA_DIR 在模块加载时定死，
// 所以先切临时目录再 import 任何仓库运行时模块。
const { mkdtempSync, mkdirSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join: joinPath } = await import('node:path')
const isolatedHome = mkdtempSync(joinPath(tmpdir(), 'dshtui-activity-runs-'))
process.env.HOME = isolatedHome
process.env.USERPROFILE = isolatedHome
mkdirSync(joinPath(isolatedHome, '.dsh-tui'), { recursive: true })

import type { ChatRow } from '../src/dsh-adapter/channel.js'

const [React, uiMod, listMod, runsMod, identityMod, termTest, displayPrefsMod] = await Promise.all([
  import('react'),
  import('../src/ui.js'),
  import('../src/components/MessageList.js'),
  import('../src/components/messages/activityRuns.js'),
  import('../src/components/messages/toolIdentity.js'),
  import('./lib/term-test.mjs'),
  import('../src/tuiDisplayPrefs.js'),
])
const { Writable, PassThrough } = await import('node:stream')
const { Terminal: XTerm } = (await import('@xterm/headless')) as unknown as {
  Terminal: typeof import('@xterm/headless').Terminal
}

const { render, AlternateScreen, useInput } = uiMod as unknown as {
  render: typeof import('../src/ui.js').render
  AlternateScreen: React.ComponentType<{ children?: React.ReactNode }>
  useInput: (handler: (input: string, key: unknown) => void, options?: { isActive?: boolean }) => void
}
const { MessageList } = listMod as unknown as { MessageList: React.ComponentType<Record<string, unknown>> }
const { collectActivityRuns, activityRunFolded, activityFailureAtTail, isActivityMember, isActivityBoundary, isNarrationOnlyAssistant } = runsMod
const { toolDisplayName, toolCategory, toolFailure } = identityMod
const { normalizeActivityGroups } = displayPrefsMod
const { settled, sleep, viewportLines, findText } = termTest as unknown as {
  settled(pred: () => boolean, opts?: { timeoutMs?: number }): Promise<boolean>
  sleep: (ms: number) => Promise<void>
  viewportLines(term: InstanceType<typeof XTerm>, rows?: number): string[]
  findText(term: InstanceType<typeof XTerm>, text: string): { col: number; row: number } | null
}

let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '  (' + extra + ')' : ''))
  if (!ok) failed += 1
}

const COLS = 110
const ROWS = 32
const DUMP = process.env.DSH_TUI_DUMP_FRAMES === '1'

class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  constructor(private term: InstanceType<typeof XTerm>, cols = COLS) {
    super()
    this.columns = cols
  }
  _write(chunk: unknown, _encoding: unknown, callback: () => void): void {
    this.term.write(String(chunk), callback)
  }
}
class Input extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}

interface Frame {
  screen(): string
  lines(): string[]
  rerender(node: React.ReactNode): void
  stdin: Input
  term: InstanceType<typeof XTerm>
}

async function withTerminal(
  make: () => React.ReactNode,
  run: (frame: Frame) => Promise<void>,
  cols = COLS,
): Promise<void> {
  const term = new XTerm({ cols, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(term, cols) as unknown as NodeJS.WriteStream
  const stdin = new Input()
  const instance = await render(make(), {
    stdout,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  const lines = (): string[] => viewportLines(term, ROWS)
  const frame: Frame = {
    screen: () => lines().join('\n'),
    lines,
    rerender: node => { instance.rerender(node) },
    stdin,
    term,
  }
  try {
    await run(frame)
    if (DUMP) console.log('--- frame ---\n' + frame.screen().replace(/\n+$/, '') + '\n-------------')
  } finally {
    await instance.unmount()
    term.dispose()
  }
}

/** MessageList 自己不用键盘；注入鼠标事件前必须有人在 raw mode 装着
 *  stdin 的 readable 监听（见 verify-jobs-transcript-group.tsx 的说明）。 */
function RawMode(): null {
  useInput((): void => {}, { isActive: true })
  return null
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------
const NOW = Date.now()

function reasoningRow(id: number, text: string, extra: { durationMs?: number; streaming?: boolean; folded?: boolean } = {}): ChatRow {
  return {
    id,
    kind: 'reasoning',
    text,
    streaming: extra.streaming === true,
    ...(extra.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
    ...(extra.folded === true ? { folded: true } : {}),
  }
}

interface ToolFixtureOptions {
  status?: 'running' | 'ok' | 'error'
  card?: 'generic' | 'terminal' | 'read' | 'files'
  title?: string
  exitCode?: number
  signal?: string
  errorText?: string
  durationMs?: number
  files?: Array<{ path: string; description?: string }>
}

function toolRow(id: number, name: string, options: ToolFixtureOptions = {}): ChatRow {
  const card = options.card ?? (name === 'bash' ? 'terminal' : 'generic')
  const title = options.title ?? (card === 'read' ? `Read src/${id}.ts` : card === 'terminal' ? 'npm test' : `${name} ${id}`)
  const callView = card === 'files'
    ? { card: 'files' as const, files: options.files ?? [{ path: '/tmp/demo/report.md' }] }
    : card === 'read'
      ? { card: 'generic' as const, title }
      : card === 'terminal'
        ? { card: 'terminal' as const, title }
        : { card: 'generic' as const, title }
  const resultView = card === 'files'
    ? { card: 'files' as const, files: options.files ?? [{ path: '/tmp/demo/report.md' }] }
    : card === 'read'
      ? { card: 'read' as const, title, path: `src/${id}.ts`, content: [{ type: 'text' as const, text: 'content' }] }
      : card === 'terminal'
        ? {
            card: 'terminal' as const,
            title,
            output: '',
            ...(options.exitCode === undefined ? {} : { exitCode: options.exitCode }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          }
        : { card: 'generic' as const, title }
  return {
    id,
    kind: 'tool',
    text: '',
    tool: {
      callId: `call-${id}`,
      name,
      argsText: '{}',
      argsFull: '{}',
      status: options.status ?? 'ok',
      startedAt: NOW - 1000,
      callView,
      ...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
      ...(options.errorText === undefined ? {} : { errorText: options.errorText }),
      resultView,
    },
  }
}

const userRow = (id: number, text: string): ChatRow => ({ id, kind: 'user', text })
const textRow = (id: number, text: string): ChatRow => ({ id, kind: 'assistant', text, streaming: false })
const narrationRow = (id: number, text = '⏵ working'): ChatRow => ({ id, kind: 'assistant', text, streaming: false })
const noticeRow = (id: number, text: string): ChatRow => ({ id, kind: 'notice', text })
const jobRow = (id: number): ChatRow => ({
  id,
  kind: 'job',
  text: 'job',
  job: { id: `job-${id}`, kind: 'pwsh', label: 'run', status: 'completed', startedAt: NOW - 1000, finishedAt: NOW, outputLines: [] } as never,
})

/** A run of two reads plus a reasoning block (ids are passed so scenarios
 *  can address the run head explicitly). */
function readRun(headId: number): ChatRow[] {
  return [
    reasoningRow(headId, 'weighing the options', { durationMs: 12_000 }),
    toolRow(headId + 1, 'read', { card: 'read', title: `Read src/${headId + 1}.ts` }),
    toolRow(headId + 2, 'read', { card: 'read', title: `Read src/${headId + 2}.ts` }),
  ]
}

function listProps(rows: Array<Record<string, unknown>>, opts: {
  activityGroups?: 'compact' | 'cards'
  approvalPending?: boolean
  thinkingFold?: 'preview' | 'full'
  expanded?: boolean
  expandedRows?: number[]
  selectedId?: number | null
  forceMountRowId?: number | null
  failureHintRowId?: number | null
  onToggleRow?: (rowId: number) => void
} = {}): Record<string, unknown> {
  return {
    rows,
    activityGroups: opts.activityGroups ?? 'compact',
    approvalPending: opts.approvalPending === true,
    thinkingFold: opts.thinkingFold ?? 'preview',
    expanded: opts.expanded === true,
    expandedRows: new Set(opts.expandedRows ?? []),
    selectedId: opts.selectedId ?? null,
    forceMountRowId: opts.forceMountRowId ?? null,
    failureHintRowId: opts.failureHintRowId ?? null,
    failureHint: opts.failureHintRowId == null ? undefined : 'FAILURE-HINT',
    onToggleRow: opts.onToggleRow ?? ((): void => {}),
    model: 'deepseek-chat',
    showAll: true,
  }
}
const renderList = (rows: ChatRow[], opts: Parameters<typeof listProps>[1] = {}): React.ReactNode =>
  React.createElement(MessageList, listProps(rows as Array<Record<string, unknown>>, opts))

// ===========================================================================
// A — pure grouping/aggregation
// ===========================================================================
console.log('--- A1: contiguous reasoning/tool rows form runs; text breaks them ---')
{
  const rows = [
    userRow(1, 'go'),
    ...readRun(2),
    textRow(5, 'first answer'),
    toolRow(6, 'grep'),
    toolRow(7, 'grep'),
    noticeRow(8, 'notice'),
    jobRow(9),
    toolRow(10, 'read'),
  ] as ChatRow[]
  const runs = collectActivityRuns(rows, { thinkingFold: 'preview' })
  check('A1 两个 run：思考+两次读取 / 两次搜索', runs.length === 2, JSON.stringify(runs.map(run => run.members.map(member => member.id))))
  check('A1 第一个 run 头=2、成员=3、思考 1 次、工具 2 次',
    runs[0]?.head === 2 && runs[0]?.count === 3 && runs[0]?.reasoningCount === 1 && runs[0]?.toolCount === 2, JSON.stringify(runs[0]))
  check('A1 assistant 文本与 user 行是硬边界（单行 read 不成组）', runs[1]?.head === 6 && runs[1]?.count === 2)
  check('A1 单成员 run 不返回', !runs.some(run => run.count < 2))
}

console.log('--- A1b: narration-only progress is transparent inside a run ---')
{
  const rows = [
    userRow(1, 'go'),
    narrationRow(2, '⏵ checking cwd'),
    toolRow(3, 'bash', { card: 'terminal', title: 'pwd' }),
    narrationRow(4, '⏵ checking git'),
    toolRow(5, 'bash', { card: 'terminal', title: 'git status' }),
    textRow(6, 'done'),
  ] as ChatRow[]
  const runs = collectActivityRuns(rows, { thinkingFold: 'preview' })
  check('A1b narration 不切断工具组（2 个工具，head 是首个 narration）',
    runs.length === 1 && runs[0]?.head === 2 && runs[0]?.count === 2 && runs[0]?.toolCount === 2,
    JSON.stringify(runs[0]))
  check('A1b narration 是成员但不计为活动步骤',
    runs[0]?.members.filter(member => member.kind === 'narration').length === 2, JSON.stringify(runs[0]?.members))
  check('A1b narration-only assistant 不是硬边界，真实回答仍是',
    !isActivityBoundary(rows[1]!) && isActivityBoundary(textRow(20, 'real answer')))
  check('A1b narration 后有正文的 assistant 仍是硬边界且不是 narration-only',
    !isNarrationOnlyAssistant(textRow(21, '⏵ step\n\nreal answer')) && isActivityBoundary(textRow(21, '⏵ step\n\nreal answer')))
  const loneTool = collectActivityRuns([narrationRow(30), toolRow(31, 'bash')], { thinkingFold: 'preview' })
  check('A1b 单个工具 + narration 不折成组', loneTool.length === 0, JSON.stringify(loneTool))
}

console.log('--- A2: hard breaks never fold into a run ---')
{
  const rows = [
    toolRow(1, 'bash'),
    toolRow(2, 'present', { card: 'files', files: [{ path: '/tmp/demo/out.md' }] }),
    toolRow(3, 'bash'),
    toolRow(4, 'SendMessage'),
    toolRow(5, 'bash'),
    toolRow(6, 'ask_user_question'),
    toolRow(7, 'bash'),
    { ...toolRow(8, 'bash'), folded: true },
    toolRow(9, 'bash'),
  ] as ChatRow[]
  const runs = collectActivityRuns(rows, { thinkingFold: 'preview' })
  check('A2 present/files、SendMessage、question、folded 行切开一切', runs.length === 0, JSON.stringify(runs.map(run => run.head)))
  check('A2 硬边界识别', isActivityBoundary(rows[1]!) && isActivityBoundary(rows[3]!) && isActivityBoundary(rows[5]!) && isActivityBoundary(rows[7]!))
  check('A2 图片结果行是硬边界', isActivityBoundary({ ...toolRow(20, 'bash'), images: [{ id: 'img', width: 1, height: 1, read: async () => new Uint8Array() }] }))
  check('A2 folded(replay 占位) reasoning 是硬边界', isActivityBoundary(reasoningRow(32, 't', { folded: true })))
  check('A2 thinkingFold=full 时 reasoning 不是成员', !isActivityMember(reasoningRow(30, 't'), { thinkingFold: 'full' }))
  check('A2 thinkingVisible=false 时 reasoning 不是成员', !isActivityMember(reasoningRow(31, 't'), { thinkingFold: 'preview', thinkingVisible: false }))
  const hiddenReasoning = collectActivityRuns([toolRow(40, 'read'), toolRow(41, 'read')], { thinkingFold: 'preview' })
  check('A2 隐藏思考过滤后的相邻工具仍成组', hiddenReasoning.length === 1 && hiddenReasoning[0]?.count === 2)
}

console.log('--- A3: aggregation of thinking, tools, failure facts ---')
{
  const rows = [
    reasoningRow(1, 'plan', { durationMs: 8000 }),
    reasoningRow(2, 'plan again', { durationMs: 4000 }),
    toolRow(3, 'read', { card: 'read', title: 'Read a.ts' }),
    toolRow(4, 'read', { card: 'read', title: 'Read b.ts' }),
    toolRow(5, 'bash', { card: 'terminal', title: 'npm test', status: 'error', exitCode: 1, errorText: 'AssertionError: expected 3\nsecond line', durationMs: 2000 }),
    toolRow(6, 'bash', { card: 'terminal', title: 'npm test', exitCode: 2 }),
  ] as ChatRow[]
  const run = collectActivityRuns(rows, { thinkingFold: 'preview' })[0]!
  check('A3 思考时长求和', run.reasoningCount === 2 && run.reasoningMs === 12_000, String(run.reasoningMs))
  check('A3 工具组顺序与 exec 按命令分组',
    JSON.stringify(run.toolGroups.map(group => [group.name, group.title ?? '', group.count])) ===
      JSON.stringify([['read', '', 2], ['bash', 'npm test', 2]]), JSON.stringify(run.toolGroups))
  check('A3 失败 2 次（状态 error + 非零退出）', run.failed === 2, String(run.failed))
  check('A3 首个失败保留 exit、目标与错误首行',
    run.firstError?.name === 'bash' && run.firstError.title === 'npm test' && run.firstError.exitCode === 1 && run.firstError.errorPreview === 'AssertionError: expected 3', JSON.stringify(run.firstError))
  check('A3 运行中计数为 0', run.running === 0)
  const live = collectActivityRuns([toolRow(10, 'bash', { card: 'terminal', status: 'running' }), toolRow(11, 'read')], { thinkingFold: 'preview' })[0]!
  check('A3 存活成员计入 running', live.running === 1)
}

console.log('--- A4: fold decision + force-opens ---')
{
  const run = collectActivityRuns(readRun(1), { thinkingFold: 'preview' })[0]!
  check('A4 默认折叠', activityRunFolded(run, { expanded: false, expandedRows: new Set() }))
  check('A4 expandedRows 含组头 → 展开', !activityRunFolded(run, { expanded: false, expandedRows: new Set([1]) }))
  check('A4 Ctrl+O 展开', !activityRunFolded(run, { expanded: true, expandedRows: new Set() }))
  check('A4 selection 指向隐藏成员 → 展开', !activityRunFolded(run, { expanded: false, expandedRows: new Set(), selectionId: 3 }))
  check('A4 selection 指向组头 → 不展开（摘要已高亮）', activityRunFolded(run, { expanded: false, expandedRows: new Set(), selectionId: 1 }))
  check('A4 seek/failureHint 指向组头 → 展开（组头卡同样被摘要替换）', !activityRunFolded(run, { expanded: false, expandedRows: new Set(), forceOpenIds: [1] }))
  const live = collectActivityRuns([toolRow(1, 'bash', { status: 'running' }), toolRow(2, 'read')], { thinkingFold: 'preview' })[0]!
  check('A4 无 approval 时运行中的 run 仍折叠', activityRunFolded(live, { expanded: false, expandedRows: new Set() }))
  check('A4 approval + 存活成员 → 强制展开', !activityRunFolded(live, { expanded: false, expandedRows: new Set(), approvalPending: true }))
  check('A4 approval 但全落定 → 不强制展开', activityRunFolded(collectActivityRuns(readRun(1), { thinkingFold: 'preview' })[0]!, { expanded: false, expandedRows: new Set(), approvalPending: true }))
  const failed = collectActivityRuns([
    toolRow(20, 'read'),
    toolRow(21, 'bash', { card: 'terminal', status: 'error', exitCode: 1 }),
  ], { thinkingFold: 'preview' })[0]!
  const continued = collectActivityRuns([
    toolRow(20, 'read'),
    toolRow(21, 'bash', { card: 'terminal', status: 'error', exitCode: 1 }),
    toolRow(22, 'read'),
  ], { thinkingFold: 'preview' })[0]!
  check('A4 当前轮末尾失败 → frontier', activityFailureAtTail(failed))
  check('A4 失败后继续工具 → 不再是 frontier', !activityFailureAtTail(continued))
  check('A4 当前轮末尾失败自动展开', !activityRunFolded(failed, { expanded: false, expandedRows: new Set(), failedOpen: activityFailureAtTail(failed) }))
  check('A4 失败后继续工具仍折叠', activityRunFolded(continued, { expanded: false, expandedRows: new Set(), failedOpen: activityFailureAtTail(continued) }))
  check('A4 历史失败保持折叠（错误摘要仍在）', activityRunFolded(failed, { expanded: false, expandedRows: new Set(), failedOpen: false }))
}

console.log('--- A5: tool identity shared with the card ---')
{
  check('A5 展示名本地化', toolDisplayName('read') === 'Read' && toolDisplayName('mystery') === 'Mystery')
  check('A5 分类：read/exec/mutate/other',
    toolCategory('Read') === 'read' && toolCategory('bash') === 'exec' && toolCategory('edit') === 'mutate' && toolCategory('webfetch') === 'other')
  const failed = toolFailure(toolRow(1, 'bash', { card: 'terminal', exitCode: 3, errorText: 'nope\nmore' }).tool!)
  check('A5 非零退出算失败并取错误首行', failed?.failed === true && failed.exitCode === 3 && failed.errorPreview === 'nope', JSON.stringify(failed))
  check('A5 成功调用没有失败事实', toolFailure(toolRow(2, 'read', { card: 'read' }).tool!) === undefined)
}

console.log('--- A6: the settings value normalizes safely ---')
{
  check('A6 compact/cards 原样接受', normalizeActivityGroups('compact') === 'compact' && normalizeActivityGroups('cards') === 'cards')
  check('A6 缺省/垃圾值回落到 cards', normalizeActivityGroups(undefined) === 'cards' && normalizeActivityGroups('nope') === 'cards' && normalizeActivityGroups(1) === 'cards')
}

// ===========================================================================
// R — rendered transcript
// ===========================================================================
console.log('--- R1: compact folds a run into one summary line ---')
{
  const rows: ChatRow[] = [userRow(1, 'please look'), ...readRun(2), textRow(5, 'assistant answer stays visible')]
  await withTerminal(() => renderList(rows), async frame => {
    check('R1 摘要行出现（思考时长 + 读取 ×2）',
      await settled(() => frame.screen().includes('Thinking 12s') && frame.screen().includes('Read ×2')), frame.lines().slice(0, 8).join('|'))
    check('R1 折叠行给出点击提示', frame.screen().includes('click to expand'))
    check('R1 成员卡隐藏（两张读取都不在屏上）', !frame.screen().includes('src/3.ts') && !frame.screen().includes('src/4.ts'))
    check('R1 user prompt 与 assistant 文本保持可见', frame.screen().includes('please look') && frame.screen().includes('assistant answer stays visible'))
    check('R1 摘要只占一行（组头 2 不在两行里重复）', frame.lines().filter(line => line.includes('Thinking 12s')).length === 1)
    // expandedRows（点击/Enter 产出的同一状态）展开。
    frame.rerender(renderList(rows, { expandedRows: [2] }))
    check('R1 expandedRows 展开后成员卡回归', await settled(() => frame.screen().includes('src/3.ts') && frame.screen().includes('src/4.ts')))
    check('R1 展开后摘要仍在（×3）', frame.screen().includes('Thinking 12s') && frame.screen().includes('Read ×2'))
    // Ctrl+O 全局展开。
    frame.rerender(renderList(rows, { expanded: true }))
    check('R1 Ctrl+O 展开', await settled(() => frame.screen().includes('src/3.ts')))
    // cards 模式：逐字节回到旧行为（无摘要、两张卡都在）。
    frame.rerender(renderList(rows, { activityGroups: 'cards' }))
    check('R1 cards 模式无摘要行', await settled(() => !frame.screen().includes('click to expand') && !frame.screen().includes('Read ×2')))
    check('R1 cards 模式两张卡都在', frame.screen().includes('src/3.ts') && frame.screen().includes('src/4.ts'))
  })
}

console.log('--- R1b: narration folds with the run and returns on expand ---')
{
  const rows: ChatRow[] = [
    userRow(1, 'go'),
    narrationRow(2, '⏵ checking cwd'),
    toolRow(3, 'bash', { card: 'terminal', title: 'pwd' }),
    narrationRow(4, '⏵ checking git'),
    toolRow(5, 'bash', { card: 'terminal', title: 'git status' }),
    textRow(6, 'done'),
  ]
  await withTerminal(() => renderList(rows), async frame => {
    check('R1b 两个工具 + narration 折成一行摘要',
      await settled(() => frame.screen().includes('Bash pwd') && frame.screen().includes('Bash git status')),
      frame.lines().slice(0, 10).join('|'))
    check('R1b 折叠时 narration 隐藏', !frame.screen().includes('checking cwd') && !frame.screen().includes('checking git'))
    check('R1b 最终回答与用户消息仍可见', frame.screen().includes('done') && frame.screen().includes('go'))
    frame.rerender(renderList(rows, { expandedRows: [2] }))
    check('R1b 展开后 narration 与工具卡回归',
      await settled(() => frame.screen().includes('checking cwd') && frame.screen().includes('checking git') && frame.screen().includes('pwd')),
      frame.lines().slice(0, 16).join('|'))
  })
}

console.log('--- R2: a click on the summary expands the run ---')
{
  const rows = readRun(1)
  const toggled = new Set<number>()
  let frameRef: Frame | null = null
  const view = (): React.ReactNode => React.createElement(
    AlternateScreen,
    null,
    React.createElement(RawMode, null),
    renderList(rows, {
      expandedRows: [...toggled],
      onToggleRow: (rowId: number): void => {
        if (toggled.has(rowId)) toggled.delete(rowId)
        else toggled.add(rowId)
        // 第一次点击后必须连 AlternateScreen 一起重建：只 rerender 列表会让
        // 整棵树脱离鼠标跟踪（dispatchClick 在非 alt-screen 下直接跳过）。
        frameRef?.rerender(view())
      },
    }),
  )
  await withTerminal(view, async frame => {
    frameRef = frame
    check('R2 点击前折叠', await settled(() => frame.screen().includes('Read ×2') && !frame.screen().includes('src/2.ts')), frame.lines().slice(0, 6).join('|'))
    const hit = findText(frame.term, 'Read ×2')
    check('R2 摘要可在屏上定位', hit !== null)
    if (hit !== null) {
      const click = async (col: number, row: number): Promise<void> => {
        const seq = (final: string): string => '\x1b[<0;' + (col + 1) + ';' + (row + 1) + final
        frame.stdin.write(seq('M'))
        await sleep(30) // 固定窗:pacing press→release 步间
        frame.stdin.write(seq('m'))
      }
      await click(hit.col, hit.row)
      check('R2 点击摘要展开整组', await settled(() => frame.screen().includes('src/2.ts')), 'toggled=' + JSON.stringify([...toggled]) + ' | ' + frame.lines().slice(0, 8).join('|'))
      check('R2 点击落在组头 row id 上', toggled.has(1), JSON.stringify([...toggled]))
      // 展开后摘要少了 hover 提示，列位会变；点另一段文字也避开 ink 的
      // 500ms 多击窗口。
      const again = findText(frame.term, 'Thinking 12s') ?? hit
      await sleep(550) // 固定窗:墙钟 多击窗口过期
      await click(again.col, again.row)
      check('R2 再点一次收组', await settled(() => !frame.screen().includes('src/2.ts') && frame.screen().includes('Read ×2')),
        'toggled=' + JSON.stringify([...toggled]) + ' | ' + frame.lines().slice(0, 6).join('|'))
    }
  })
}

console.log('--- R3: failures stay loud and open on a force-open ---')
{
  const rows = [
    ...readRun(1),
    toolRow(4, 'bash', { card: 'terminal', title: 'npm test', status: 'error', exitCode: 1, errorText: 'AssertionError: expected 3\nsecond line' }),
  ]
  await withTerminal(() => renderList(rows), async frame => {
    check('R3 折叠摘要保留失败数', await settled(() => frame.screen().includes('✗ 1 failed')), frame.lines().slice(0, 8).join('|'))
    check('R3 错误行给出工具、退出码与错误首行',
      frame.screen().includes('└ Bash npm test · exit 1 · AssertionError: expected 3'), frame.lines().slice(0, 8).join('|'))
    check('R3 错误第二行不外泄', !frame.screen().includes('second line'))
    check('R3 失败卡本身仍隐藏', !frame.screen().includes('Bash(npm test)'))
  })
  const hinted = [...readRun(1), toolRow(4, 'bash', { card: 'terminal', status: 'error', exitCode: 1, errorText: 'boom' })]
  await withTerminal(() => renderList(hinted, { failureHintRowId: 4 }), async frame => {
    check('R3 failureHint 指向隐藏成员 → 强制展开该组', await settled(() => frame.screen().includes('FAILURE-HINT')), frame.lines().slice(0, 10).join('|'))
    check('R3 强制展开后失败卡可见', frame.screen().includes('npm test'))
  })
}

console.log('--- R4: a waiting approval force-opens live runs ---')
{
  const rows = [
    ...readRun(1),
    textRow(4, 'between the runs'),
    toolRow(5, 'bash', { card: 'terminal', title: 'rm -rf dist', status: 'running' }),
    toolRow(6, 'read', { card: 'read', title: 'Read src/6.ts' }),
  ]
  await withTerminal(() => renderList(rows), async frame => {
    check('R4 无 approval 时两组都折叠',
      await settled(() => frame.screen().includes('Read ×2') && !frame.screen().includes('Bash(rm -rf dist)')),
      frame.lines().slice(0, 10).join('|'))
    check('R4 运行中的组摘要仍报命令', frame.screen().includes('Bash rm -rf dist'))
    check('R4 落定组成员仍被摘要隐藏', !frame.screen().includes('src/2.ts'))
  })
  await withTerminal(() => renderList(rows, { approvalPending: true }), async frame => {
    check('R4 approval 待决 → 带存活成员的 run 展开', await settled(() => frame.screen().includes('Bash(rm -rf dist)')), frame.lines().slice(0, 10).join('|'))
    check('R4 摘要标出等待授权', frame.screen().includes('waiting for approval'))
    check('R4 摘要字形为 ⏸', frame.lines().some(line => line.includes('⏸')))
    check('R4 其他已落定 run 不受影响', !frame.screen().includes('src/2.ts'))
  })
}

console.log('--- R4b: a fresh failure stays open until the next user turn ---')
{
  const rows: ChatRow[] = [
    userRow(1, 'run the tests'),
    toolRow(2, 'read', { card: 'read', title: 'Read src/2.ts' }),
    toolRow(3, 'bash', { card: 'terminal', title: 'npm test', status: 'error', exitCode: 1, errorText: 'AssertionError: expected 3\nsecond line' }),
  ]
  await withTerminal(() => renderList(rows), async frame => {
    check('R4b 当前轮失败组自动展开', await settled(() => frame.screen().includes('Bash(npm test)')), frame.lines().slice(0, 12).join('|'))
    check('R4b 摘要失败数与错误行仍在',
      frame.screen().includes('✗ 1 failed') && frame.screen().includes('└ Bash npm test · exit 1 · AssertionError: expected 3'),
      frame.lines().slice(0, 12).join('|'))
    frame.rerender(renderList([...rows, userRow(4, 'next'), textRow(5, 'working on it')]))
    check('R4b 下一条用户消息后失败组折叠、错误行保留',
      await settled(() => !frame.screen().includes('Bash(npm test)') && frame.screen().includes('✗ 1 failed') && frame.screen().includes('└ Bash npm test · exit 1')),
      frame.lines().slice(0, 12).join('|'))
  })
}

console.log('--- R4c: a failure folds again when the loop continues ---')
{
  const base: ChatRow[] = [
    userRow(1, 'run the tests'),
    toolRow(2, 'read', { card: 'read', title: 'Read src/2.ts' }),
    toolRow(3, 'bash', { card: 'terminal', title: 'npm test', status: 'error', exitCode: 1, errorText: 'AssertionError: expected 3' }),
  ]
  const continued: ChatRow[] = [...base, toolRow(4, 'read', { card: 'read', title: 'Read src/4.ts' })]
  await withTerminal(() => renderList(base), async frame => {
    check('R4c 失败在末尾时展开', await settled(() => frame.screen().includes('Bash(npm test)')), frame.lines().slice(0, 12).join('|'))
    frame.rerender(renderList(continued))
    check('R4c 继续下一个工具后折叠、错误行保留',
      await settled(() => !frame.screen().includes('Bash(npm test)') && frame.screen().includes('✗ 1 failed') && frame.screen().includes('└ Bash npm test · exit 1')),
      frame.lines().slice(0, 12).join('|'))
  })
}

console.log('--- R5: present/files stays visible; single rows keep their card ---')
{
  const rows: ChatRow[] = [
    ...readRun(1),
    toolRow(4, 'present', { card: 'files', files: [{ path: '/tmp/demo/report.md', description: 'final report' }] }),
    toolRow(5, 'read', { card: 'read', title: 'Read src/5.ts' }),
    toolRow(6, 'read', { card: 'read', title: 'Read src/6.ts' }),
  ]
  await withTerminal(() => renderList(rows), async frame => {
    check('R5 两个 run 各自成组', await settled(() => frame.screen().includes('Read ×2')), frame.lines().slice(0, 10).join('|'))
    check('R5 present 交付卡保持可见', frame.screen().includes('report.md') && frame.screen().includes('/tmp/demo/'), frame.lines().slice(0, 10).join('|'))
  })
  const single: ChatRow[] = [reasoningRow(1, 'only one', { durationMs: 2000 }), textRow(2, 'answer')]
  await withTerminal(() => renderList(single), async frame => {
    check('R5 单成员不透支成摘要', await settled(() => frame.screen().includes('Thinking')), frame.lines().slice(0, 6).join('|'))
    check('R5 单成员没有组摘要提示', !frame.screen().includes('click to expand'))
  })
}

console.log('--- R6: selection force-opens a hidden member ---')
{
  const rows = readRun(1)
  await withTerminal(() => renderList(rows, { selectedId: 3 }), async frame => {
    check('R6 selectedId 指向隐藏成员 → 组展开', await settled(() => frame.screen().includes('src/3.ts')), frame.lines().slice(0, 10).join('|'))
    check('R6 展开态摘要仍在', frame.screen().includes('Read ×2'))
  })
  await withTerminal(() => renderList(rows, { forceMountRowId: 1 }), async frame => {
    check('R6 seek 指向组头 → 组头卡展开', await settled(() => frame.screen().includes('src/2.ts')), frame.lines().slice(0, 8).join('|'))
  })
}

console.log('--- R7: frozen replay rows do not crash or mutate ---')
{
  const rows = readRun(1).map(row => Object.freeze({ ...row }))
  Object.freeze(rows)
  await withTerminal(() => renderList(rows as ChatRow[]), async frame => {
    check('R7 冻结行照常折叠', await settled(() => frame.screen().includes('Read ×2')), frame.lines().slice(0, 8).join('|'))
    check('R7 冻结行未长出渲染字段', rows.every(row => !('activityRun' in row)))
  })
}

console.log('--- R8: thinkingFold=full keeps reasoning out of runs ---')
{
  const rows: ChatRow[] = [toolRow(1, 'read', { card: 'read', title: 'Read src/1.ts' }), reasoningRow(2, 'full reasoning text'), toolRow(3, 'read', { card: 'read', title: 'Read src/3.ts' })]
  await withTerminal(() => renderList(rows, { thinkingFold: 'full' }), async frame => {
    check('R8 full 思考把两侧工具切成单卡', await settled(() => frame.screen().includes('src/1.ts') && frame.screen().includes('src/3.ts')), frame.lines().slice(0, 10).join('|'))
    check('R8 full 思考以独立卡片出现（不并入摘要）', frame.screen().includes('Thinking ·') || frame.screen().includes('⚓ Thinking'))
    check('R8 不出现摘要行', !frame.screen().includes('Read ×2') && !frame.screen().includes('click to expand'))
  })
}

console.log('--- R9: 40-column summary stays on one line ---')
{
  const rows = readRun(1)
  await withTerminal(() => renderList(rows), async frame => {
    check('R9 40 列下摘要仍出现', await settled(() => frame.screen().includes('Read ×2')), frame.lines().slice(0, 8).join('|'))
    check('R9 40 列下成员卡仍隐藏', !frame.screen().includes('src/2.ts'))
    check('R9 40 列下摘要不折成两行', frame.lines().filter(line => line.includes('Read ×2')).length === 1)
  }, 40)
}

console.log('--- R10: loadOlder-style prepend regroups cleanly ---')
{
  const rows = readRun(2)
  await withTerminal(() => renderList(rows), async frame => {
    check('R10 初始折叠', await settled(() => frame.screen().includes('Read ×2')))
    const withOlder: ChatRow[] = [noticeRow(0, 'older loaded context'), ...rows]
    frame.rerender(renderList(withOlder))
    check('R10 前插历史行后新行可见', await settled(() => frame.screen().includes('older loaded context')), frame.lines().slice(0, 8).join('|'))
    check('R10 前插后仍折叠同一 run', frame.screen().includes('Read ×2') && !frame.screen().includes('src/3.ts'))
  })
}

console.log('--- R14: a narrow failure still shows the failure chip ---')
{
  const rows: ChatRow[] = [
    ...readRun(1),
    toolRow(4, 'bash', { card: 'terminal', title: 'npm run build -- --production --verbose', status: 'error', exitCode: 1, errorText: 'Build failed' }),
  ]
  await withTerminal(() => renderList(rows), async frame => {
    check('R14 40 列下失败数仍在屏上', await settled(() => frame.screen().includes('✗ 1 failed')), frame.lines().slice(0, 6).join('|'))
    check('R14 40 列下错误行仍在屏上', frame.screen().includes('└ Bash npm run build'), frame.lines().slice(0, 6).join('|'))
    check('R14 40 列下摘要不折行', frame.lines().filter(line => line.includes('✗ 1 failed')).length === 1)
  }, 40)
}

console.log('--- R12: long runs cap segments and keep the rest in +N ---')
{
  const rows: ChatRow[] = [
    reasoningRow(1, 'long run', { durationMs: 9000 }),
    toolRow(2, 'read', { card: 'read', title: 'Read a.ts' }),
    toolRow(3, 'grep', { title: 'needle' }),
    toolRow(4, 'edit', { title: 'Edit a.ts' }),
    toolRow(5, 'bash', { card: 'terminal', title: 'npm run lint' }),
    toolRow(6, 'bash', { card: 'terminal', title: 'npm test' }),
    toolRow(7, 'write', { title: 'Write b.ts' }),
  ]
  await withTerminal(() => renderList(rows), async frame => {
    check('R12 摘要出现', await settled(() => frame.screen().includes('Thinking 9s')), frame.lines().slice(0, 8).join('|'))
    check('R12 超预算段落收进 +N', /\+\d/u.test(frame.screen()), frame.lines().slice(0, 8).join('|'))
    check('R12 摘要仍只有一行', frame.lines().filter(line => line.includes('Thinking 9s')).length === 1)
    check('R12 成员卡全部隐藏', !frame.screen().includes('npm run lint') && !frame.screen().includes('Write b.ts'))
  })
}

console.log('--- R13: a question call stays a first-class card ---')
{
  const rows: ChatRow[] = [
    toolRow(1, 'read', { card: 'read', title: 'Read a.ts' }),
    toolRow(2, 'read', { card: 'read', title: 'Read b.ts' }),
    toolRow(3, 'ask_user_question', { title: 'ask_user_question 3' }),
    toolRow(4, 'read', { card: 'read', title: 'Read c.ts' }),
    toolRow(5, 'read', { card: 'read', title: 'Read d.ts' }),
  ]
  await withTerminal(() => renderList(rows), async frame => {
    check('R13 两侧工具各自成组', await settled(() => frame.screen().includes('Read ×2')), frame.lines().slice(0, 10).join('|'))
    check('R13 问题调用卡片不被摘要吞掉', frame.screen().includes('ask_user_question 3'), frame.lines().slice(0, 10).join('|'))
  })
}

console.log('--- R11: Chat wires channel.activityGroups through ---')
{
  const { Chat } = await import('../src/screens/Chat.js')
  const { QuestionStore } = await import('../src/dsh-adapter/questions.js')
  const chatRows = readRun(2)
  const makeChannel = (mode: 'compact' | 'cards'): Record<string, unknown> => ({
    version: 0,
    rows: chatRows,
    status: 'idle',
    sessionTitle: 'activity groups probe',
    agentId: 'probe',
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    tokens: { input: 0, output: 0 },
    cwd: '/tmp/demo',
    displayCwd: '/tmp/demo',
    working: false,
    spinnerMode: 'idle',
    responseChars: 0,
    activeToolCount: 0,
    mode: { id: 'default', plan: false },
    modeIndex: 0,
    cycleMode(): void {},
    turnStart: NOW,
    lastUserText: '',
    pending: [],
    commandList: [],
    commandCompletions: () => [],
    notifications: [],
    activityEnabled: false,
    activityFrames: [],
    backgroundJobs: [],
    jobControl: { kill: () => true },
    activityGroups: mode,
    subscribe: () => () => {},
    submit: (): void => {},
    cancel: (): void => {},
    clear: (): void => {},
    notify: (): void => {},
    listModels: () => Promise.resolve([]),
    listSessions: () => [],
    setResumeTarget: (): void => {},
    stageImage: () => Promise.resolve(''),
    listSubagents: () => Promise.resolve([]),
    lastUsage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    contextWindow: 1_000_000,
    contextSegments: { system: 0, prompt: 0, assistant: 0, thinking: 0, tools: 0 },
    tps: undefined,
    tpsSamples: [],
    reasoningEffort: 'high',
    agentPreset: 'standard',
  })
  const renderChat = (mode: 'compact' | 'cards'): React.ReactNode =>
    React.createElement(Chat, {
      channel: makeChannel(mode) as never,
      questionStore: new QuestionStore() as never,
      onExit: (): void => {},
      fullscreen: true,
      trajectorySeen: true,
    })
  await withTerminal(() => renderChat('compact'), async frame => {
    check('R11 Chat compact 档传下去后成组', await settled(() => frame.screen().includes('Read ×2')), frame.lines().filter(line => line.trim() !== '').slice(0, 6).join('|'))
  })
  await withTerminal(() => renderChat('cards'), async frame => {
    check('R11 Chat cards 档两张卡都在', await settled(() => frame.screen().includes('src/3.ts') && frame.screen().includes('src/4.ts')))
    check('R11 Chat cards 档没有摘要', !frame.screen().includes('Read ×2'))
  })
}

// ---------------------------------------------------------------------------
console.log(failed === 0 ? 'verify-activity-runs: all checks passed' : `verify-activity-runs: ${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
