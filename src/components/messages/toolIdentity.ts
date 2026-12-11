/**
 * Tool identity shared by the transcript tool card and the compact
 * activity-run summary: display name, category, the one-line target a card
 * titles itself with, and the failure verdict. Pure helpers (i18n is read
 * only for the display name), so the card and the render-derived grouping
 * cannot drift apart.
 */
import { t, tOr, type I18nKey } from '../../i18n.js'
import type { ToolCallView, ToolResultView, ToolRow } from '../../dsh-adapter/channel.js'

/** Tool display names localize through the `tool-name-*` dictionary family
 *  (i18n.ts): DSH emits lowercase tool ids (`bash`), display names resolve
 *  per language — proper nouns (Bash, PowerShell) stay identical in zh.
 *  Unmapped ids (plugins, new upstream tools) fall back to the id with its
 *  first letter uppercased: that is a name, not copy — there is nothing to
 *  translate. Keys appear as literals here, so verify-i18n's dead-key scan
 *  sees them without a DYNAMIC_PREFIXES entry. */
const TOOL_NAME_KEYS: Record<string, I18nKey> = {
  bash: 'tool-name-bash',
  powershell: 'tool-name-powershell',
  read: 'tool-name-read',
  glob: 'tool-name-glob',
  grep: 'tool-name-grep',
  write: 'tool-name-write',
  edit: 'tool-name-edit',
  todo_write: 'tool-name-todo_write',
  present: 'tool-name-present',
  subagent: 'tool-name-subagent',
  web_search: 'tool-name-web_search',
}

/** Localized display name; a backend-supplied `displayKey` wins. */
export function toolDisplayName(name: string, displayKey?: string): string {
  // A backend that names its tools its own way (Claude `Read`, `Bash`)
  // supplies the key with the card view; the raw name is the fallback.
  if (displayKey !== undefined) return tOr(displayKey, name)
  const key = TOOL_NAME_KEYS[name]
  if (key !== undefined) return t(key)
  if (name.length === 0) return name
  return name[0]!.toUpperCase() + name.slice(1)
}

/** The presenter-supplied title a card shows; the `files` card owns its
 *  localized count title instead. */
export function toolViewTitle(view: ToolCallView | ToolResultView | undefined): string | undefined {
  return view === undefined || view.card === 'files' ? undefined : view.title
}

/** The one-line target of a call: a terminal command, a file path, a search
 *  query. Used by the compact run summary; the card keeps the full title. */
export function toolDisplayTarget(tool: Pick<ToolRow, 'callView' | 'resultView'>): string | undefined {
  const title = toolViewTitle(tool.resultView) ?? toolViewTitle(tool.callView)
  if (title === undefined) return undefined
  const line = title.split(/\r?\n/u, 1)[0]!.trim()
  return line === '' ? undefined : line
}

/** Read/search/mutate/exec/other — the summary groups tools by it, and the
 *  tool name colour derives from the same classification. */
export type ToolCategory = 'read' | 'search' | 'mutate' | 'exec' | 'other'

const READ_TOOLS = new Set(['read', 'read_image', 'view_image', 'notebookread'])
const SEARCH_TOOLS = new Set(['grep', 'glob', 'search', 'web_search'])
const MUTATE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit'])
const EXEC_TOOLS = new Set(['bash', 'bashpersistent', 'sh', 'shell', 'terminal', 'pwsh'])

/** Resolve the category: a backend-declared family wins, then the raw id. */
export function toolCategory(name: string, category?: 'mutate' | 'exec' | 'other'): ToolCategory {
  if (category !== undefined) return category
  const n = name.toLowerCase()
  if (MUTATE_TOOLS.has(n)) return 'mutate'
  if (EXEC_TOOLS.has(n)) return 'exec'
  if (READ_TOOLS.has(n)) return 'read'
  if (SEARCH_TOOLS.has(n)) return 'search'
  return 'other'
}

/** One call's failure verdict, only from facts the tool row carries. A
 *  non-zero terminal exit or a signal is a failure even when the status says
 *  `ok`; the raw error text stays raw (v1 never guesses a `denied` label). */
export interface ToolFailure {
  readonly failed: true
  readonly exitCode?: number
  readonly signal?: string
  /** First line of the backend's own error text, when any. */
  readonly errorPreview?: string
}

/** Undefined when the call did not fail. */
export function toolFailure(tool: Pick<ToolRow, 'status' | 'errorText' | 'resultView'>): ToolFailure | undefined {
  const view = tool.resultView
  const exitCode = view?.card === 'terminal' ? view.exitCode : undefined
  const signal = view?.card === 'terminal' ? view.signal : undefined
  const failed = tool.status === 'error' ||
    (exitCode !== undefined && exitCode !== 0) ||
    (signal !== undefined && signal !== '')
  if (!failed) return undefined
  const errorPreview = firstLine(tool.errorText)
  return {
    failed: true,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(signal === undefined || signal === '' ? {} : { signal }),
    ...(errorPreview === undefined ? {} : { errorPreview }),
  }
}

function firstLine(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const line = text.split(/\r?\n/u, 1)[0]!.trim()
  return line === '' ? undefined : line.slice(0, 200)
}
