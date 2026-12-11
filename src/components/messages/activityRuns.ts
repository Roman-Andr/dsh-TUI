/**
 * Render-derived grouping of consecutive reasoning/tool rows (settings
 * `dsh-tui.activityGroups: compact | cards`).
 *
 * A run is the maximal stretch of visible `reasoning`/`tool` rows between
 * hard breaks: substantive assistant text, user/notice/interrupt/turn-summary/
 * subagent/job rows, deliverables (`present`/files), image results, question
 * and relay calls, source-folded rows, and reasoning under `thinkingFold=full`.
 * A settled assistant row that is ONLY the `⏵` progress narration is
 * transparent (it folds with the run) so the normal narrated tool loop can
 * compact; any real answer after the narration stays a hard break.
 * A run with two or more activity steps renders as one summary line (plus
 * one error line when it failed); a lone tool or reasoning row keeps its
 * card untouched.
 *
 * Pure data on purpose: no React, no expansion state, no mutation of the
 * channel rows (the session projection delivers frozen rows; the transcript
 * decorates them in a render-local map). `MessageList` calls this module and
 * the same rules are exercised by scripts/verify-activity-runs.tsx. A failure
 * at the current tail of the latest turn opens until the loop continues or
 * the next user row arrives, then falls back to the summary + error line.
 */
import type { ChatRow } from '../../dsh-adapter/channel.js'
import type { ActivityGroupMode } from '../../adapter/ports/channel-display.js'
import { stripNarration } from '../../utils/narration.js'
import { toolCategory, toolDisplayTarget, toolFailure } from './toolIdentity.js'

export type { ActivityGroupMode }

/** One member of a run. Only the id is used at render time (expansion,
 *  force-open checks); the aggregate facts live on {@link ActivityRun} so a
 *  member is not a second copy of the row. */
export interface ActivityRunMember {
  readonly id: number
  /** Narration rows are folded with the run but do not count as activity
   *  steps: they are the `⏵` progress line the model emits before a tool. */
  readonly kind: 'reasoning' | 'tool' | 'narration'
}

/** Tools aggregated by what the summary can name: exec calls by name+target,
 *  everything else by display name alone (a Read/Edit per file would explode
 *  the line; the cards are one click away). First-appearance order. */
export interface ActivityToolGroup {
  readonly name: string
  /** Backend-supplied display key, when the view carries one. */
  readonly displayKey?: string
  readonly title?: string
  readonly category: ReturnType<typeof toolCategory>
  readonly count: number
}

/** The first failing member, kept for the header's second line. */
export interface ActivityRunFailure {
  readonly name: string
  readonly displayKey?: string
  /** One-line target of the failing call (command/file), when known. */
  readonly title?: string
  readonly exitCode?: number
  readonly signal?: string
  readonly errorPreview?: string
}

export interface ActivityRun {
  /** Row id of the first visible member — also the expansion key. */
  readonly head: number
  /** Row id of the last visible member. */
  readonly last: number
  /** Number of activity steps (reasoning + tools); narration is excluded. */
  readonly count: number
  readonly members: readonly ActivityRunMember[]
  readonly toolGroups: readonly ActivityToolGroup[]
  readonly reasoningCount: number
  /** Sum of settled reasoning durations; not wall-clock (parallel tools make
   *  wall-clock double-count). */
  readonly reasoningMs: number
  readonly toolCount: number
  /** Members still live: a running tool or a streaming reasoning block. */
  readonly running: number
  readonly failed: number
  /** Id of the last failed tool; undefined when the run has no failure. */
  readonly lastFailureId?: number
  readonly firstError: ActivityRunFailure | undefined
}

/** Scan options: `thinkingFold=full` makes reasoning a hard break (the user
 *  asked for the full text), and hidden reasoning never reaches the scan. */
export interface ActivityScanOptions {
  readonly thinkingFold: 'preview' | 'full'
  readonly thinkingVisible?: boolean
}

/** A settled assistant row whose whole body is the working-activity `⏵`
 *  progress line. Unlike a real answer it is not a hard break: in the normal
 *  narrated tool loop every call is preceded by one of these, so keeping it
 *  as text would leave compact mode permanently unreachable. It folds with
 *  the run and comes back when the run is expanded. A row that has any real
 *  answer after the narration is still text and still breaks the run. */
export function isNarrationOnlyAssistant(row: ChatRow): boolean {
  if (row.kind !== 'assistant' || row.streaming === true) return false
  if ((row.images?.length ?? 0) > 0) return false
  const text = row.text ?? ''
  if (!text.trimStart().startsWith('⏵')) return false
  return stripNarration(text).trim() === ''
}

/** Intrinsic hard break: rows the summary must never hide. */
export function isActivityBoundary(row: ChatRow): boolean {
  if (row.kind === 'assistant') return !isNarrationOnlyAssistant(row)
  if (row.kind === 'reasoning') return row.folded === true
  if (row.kind !== 'tool' || row.tool === undefined) return true
  if (row.folded === true) return true
  if ((row.images?.length ?? 0) > 0) return true
  const tool = row.tool
  // Deliverables and questions stay first-class surfaces (Antigravity/OpenCode
  // precedent: a permission/question step never disappears into a summary).
  if (tool.callView?.card === 'files' || tool.resultView?.card === 'files') return true
  const name = tool.name.toLowerCase()
  if (name === 'sendmessage' || name === 'send_message') return true
  if (name === 'ask_user_question' || name === 'askuserquestion' || name === 'ask_user' || name === 'question') return true
  return false
}

/** True when the row belongs in a run under the current display options. */
export function isActivityMember(row: ChatRow, options: ActivityScanOptions): boolean {
  if (row.kind === 'assistant') return isNarrationOnlyAssistant(row)
  if (row.kind === 'reasoning') {
    return options.thinkingVisible !== false && options.thinkingFold !== 'full' && !isActivityBoundary(row)
  }
  if (row.kind !== 'tool' || row.tool === undefined) return false
  return !isActivityBoundary(row)
}

/** Maximal runs of two or more visible activity steps, in transcript order. */
export function collectActivityRuns(rows: readonly ChatRow[], options: ActivityScanOptions): ActivityRun[] {
  const runs: ActivityRun[] = []
  let index = 0
  while (index < rows.length) {
    if (!isActivityMember(rows[index]!, options)) {
      index += 1
      continue
    }
    let end = index
    while (end + 1 < rows.length && isActivityMember(rows[end + 1]!, options)) end += 1
    if (end > index) {
      const run = buildRun(rows, index, end)
      // Narration is transparent but never a reason to fold a lone tool: the
      // minimum is two real activity steps.
      if (run.count >= 2) runs.push(run)
    }
    index = end + 1
  }
  return runs
}

/** Fold decision for one run: a manual toggle wins over the default fold;
 *  global Ctrl+O and the safety force-opens always open it. */
export function activityRunFolded(run: ActivityRun, options: {
  readonly expanded: boolean
  readonly expandedRows: ReadonlySet<number>
  readonly approvalPending?: boolean
  /** The run's last activity step failed in the latest turn: show the full
   *  cards until the loop continues or the user sends the next prompt, then
   *  fall back to the summary + error line. */
  readonly failedOpen?: boolean
  /** Arrow-selection target: only a HIDDEN member needs the run to open —
   *  selecting the head already highlights the summary line. */
  readonly selectionId?: number | null
  /** Seek (`forceMountRowId`) and failure-footnote targets: the target may
   *  live in the head card, which a folded run replaces with the summary —
   *  so any member, head included, opens it. */
  readonly forceOpenIds?: readonly (number | null | undefined)[]
}): boolean {
  if (options.expanded) return false
  if (options.expandedRows.has(run.head)) return false
  // Approval v1: the snapshot carries no callId, so open every run that still
  // has a live member — the panel can then point at a card instead of a void.
  if (options.approvalPending === true && run.running > 0) return false
  // A fresh failure stays open through the current turn so the full stack is
  // visible; a new user prompt turns it into the folded summary + error line.
  if (options.failedOpen === true && run.failed > 0) return false
  if (options.selectionId !== undefined && options.selectionId !== null &&
      options.selectionId !== run.head &&
      run.members.some(member => member.id === options.selectionId)) return false
  if (options.forceOpenIds !== undefined) {
    for (const id of options.forceOpenIds) {
      if (id === null || id === undefined) continue
      if (run.members.some(member => member.id === id)) return false
    }
  }
  return true
}

/** Render-local decoration for a member row (never written onto the shared
 *  row objects — the projection freezes them). */
export interface ActivityRunDecoration {
  readonly head: boolean
  readonly last: boolean
  readonly folded: boolean
  /** Open because the latest turn's tail failed. Such a run has no manual
   *  close (the next tool or user turn folds it), so the header must not
   *  advertise a fold gesture that cannot win. */
  readonly autoOpen: boolean
  readonly run: ActivityRun
}

function buildRun(rows: readonly ChatRow[], start: number, end: number): ActivityRun {
  const members: ActivityRunMember[] = []
  const groups: ActivityToolGroup[] = []
  const groupByKey = new Map<string, number>()
  let count = 0
  let reasoningCount = 0
  let reasoningMs = 0
  let toolCount = 0
  let running = 0
  let failed = 0
  let lastFailureId: number | undefined
  let firstError: ActivityRunFailure | undefined
  for (let index = start; index <= end; index++) {
    const row = rows[index]!
    const id = row.id
    if (row.kind === 'assistant') {
      members.push({ id, kind: 'narration' })
      continue
    }
    count += 1
    if (row.kind === 'reasoning') {
      reasoningCount += 1
      if (row.durationMs !== undefined && row.durationMs > 0) reasoningMs += row.durationMs
      if (row.streaming === true) running += 1
      members.push({ id, kind: 'reasoning' })
      continue
    }
    const tool = row.tool!
    toolCount += 1
    const view = tool.resultView ?? tool.callView
    const title = toolDisplayTarget(tool)
    const failure = toolFailure(tool)
    if (failure !== undefined) {
      failed += 1
      lastFailureId = id
      if (firstError === undefined) {
        firstError = {
          name: tool.name,
          ...(view?.displayKey === undefined ? {} : { displayKey: view.displayKey }),
          ...(title === undefined ? {} : { title }),
          ...(failure.exitCode === undefined ? {} : { exitCode: failure.exitCode }),
          ...(failure.signal === undefined ? {} : { signal: failure.signal }),
          ...(failure.errorPreview === undefined ? {} : { errorPreview: failure.errorPreview }),
        }
      }
    }
    if (tool.status === 'running') running += 1
    const category = toolCategory(tool.name, view?.category)
    const key = category === 'exec' && title !== undefined ? `${tool.name}\u0000${title}` : tool.name
    const groupIndex = groupByKey.get(key)
    if (groupIndex === undefined) {
      groupByKey.set(key, groups.length)
      groups.push({
        name: tool.name,
        category,
        count: 1,
        ...(view?.displayKey === undefined ? {} : { displayKey: view.displayKey }),
        ...(category === 'exec' && title !== undefined ? { title } : {}),
      })
    } else {
      const group = groups[groupIndex]!
      groups[groupIndex] = { ...group, count: group.count + 1 }
    }
    members.push({ id, kind: 'tool' })
  }
  return {
    head: rows[start]!.id,
    last: rows[end]!.id,
    count,
    members,
    toolGroups: groups,
    reasoningCount,
    reasoningMs,
    toolCount,
    running,
    failed,
    ...(lastFailureId === undefined ? {} : { lastFailureId }),
    firstError,
  }
}

/** True when the failure is the last real activity step (narration ignored).
 *  A run that is still at the failure frontier opens; once the loop adds
 *  another tool, the failure is no longer the current edge and the run must
 *  fold again — otherwise one early failure keeps the whole rest of the
 *  turn's cards open. */
export function activityFailureAtTail(run: ActivityRun): boolean {
  if (run.lastFailureId === undefined) return false
  for (let index = run.members.length - 1; index >= 0; index--) {
    const member = run.members[index]!
    if (member.kind === 'narration') continue
    return member.id === run.lastFailureId
  }
  return false
}
