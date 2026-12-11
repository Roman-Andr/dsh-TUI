/**
 * One-line summary of a compact activity run (the render-local decoration in
 * MessageList), plus a single error line when the run failed:
 *
 *   ▸ Thinking 12s · Read ×3 · Bash npm test · Edit ×2 · click to expand
 *   └ Bash · exit 1 · AssertionError: expected 3…
 *
 * The glyph carries the live state (`⏸` approval, `◐` running), the fold
 * state (`▸`/`▾`) otherwise. Failures stay loud while folded: the `✗ N
 * failed` chip and the error line never fold away. The line is clickable
 * (the ordinary per-row expand gesture; Ctrl+O expands every run) and
 * brightens on hover. It never grows a third line: segments are capped and
 * the whole line truncates in cells.
 */
import React from 'react'
import { Box, Text, useTerminalSize } from '../../ui.js'
import { t } from '../../i18n.js'
import { formatDuration } from '../../terminal-utils/format.js'
import { cleanRenderText } from '../../channel/sanitize.js'
import { isMinimalUiMode } from '../../minimalUiMode.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { truncateToWidth } from '../../ink/truncateToWidth.js'
import type { ActivityRun } from './activityRuns.js'
import { toolDisplayName } from './toolIdentity.js'

/** One summary chip: the text plus the color that carries its meaning. */
type Chip = { key: string; text: string; color: 'warning' | 'error' | undefined }

/** Segments the summary may spend on reasoning/tools; the rest collapse into
 *  `+N`. Narrow terminals get fewer so the failure/approval chips survive. */
function segmentBudget(columns: number): number {
  return columns >= 100 ? 4 : columns >= 60 ? 3 : 2
}

/** Take chips in order until `limit` cells; the last one may be truncated.
 *  The caller has already subtracted the reserved failure/approval width, so
 *  a truncation here can never push those chips off the line. */
function fitChips(chips: readonly Chip[], limit: number): Chip[] {
  const shown: Chip[] = []
  let used = 0
  for (const chip of chips) {
    const separator = shown.length === 0 ? 0 : 3
    const width = stringWidth(chip.text)
    if (used + separator + width <= limit) {
      shown.push(chip)
      used += separator + width
      continue
    }
    const remaining = limit - used - separator
    if (remaining >= 12) {
      shown.push({ ...chip, text: `${truncateToWidth(chip.text, remaining - 1)}…` })
      used = limit
    }
    break
  }
  return shown
}

export function ActivityRunHeader({ run, folded, approvalPending, selected = false, onToggle }: {
  run: ActivityRun
  folded: boolean
  approvalPending: boolean
  selected?: boolean
  onToggle?(): void
}): React.ReactNode {
  const minimalUi = isMinimalUiMode()
  const [hovered, setHovered] = React.useState(false)
  const { columns } = useTerminalSize()
  const clickable = onToggle !== undefined
  const awaitingApproval = approvalPending && run.running > 0
  const glyph = awaitingApproval ? '⏸' : run.running > 0 ? '◐' : folded ? '▸' : '▾'
  const chipColor = (color: Chip['color']): Chip['color'] => minimalUi ? undefined : color

  const segments: Chip[] = []
  if (run.reasoningCount > 0) {
    const label = t('thinking-label')
    const duration = run.reasoningMs > 0 ? formatDuration(run.reasoningMs) : undefined
    segments.push({
      key: 'thinking',
      text: duration === undefined
        ? t('activity-run-thinking', { label, count: run.reasoningCount })
        : t('activity-run-thinking-duration', { label, count: run.reasoningCount, duration }),
      color: undefined,
    })
  }
  for (const group of run.toolGroups) {
    const text = group.category === 'exec' && group.title !== undefined
      ? `${toolDisplayName(group.name, group.displayKey)} ${group.title}`
      : toolDisplayName(group.name, group.displayKey)
    segments.push({ key: `tool:${group.name}:${group.title ?? ''}`, text: t('activity-run-tool', { text, count: group.count }), color: undefined })
  }
  const candidates = segments.slice(0, segmentBudget(columns))
  // Failure and approval are the two chips that must survive any truncation:
  // reserve their cells (and the separator before the first one) up front,
  // then fit the activity segments into what is left.
  const fixed: Chip[] = []
  if (run.failed > 0) fixed.push({ key: 'failed', text: `✗ ${t('jobs-group-failed', { count: run.failed })}`, color: chipColor('error') })
  if (awaitingApproval) fixed.push({ key: 'approval', text: t('activity-run-approval'), color: chipColor('warning') })
  const fixedWidth = fixed.reduce((sum, chip) => sum + stringWidth(chip.text), 0) + fixed.length * 3
  const available = Math.max(0, columns - 2 - fixedWidth) // glyph + gap
  let shown = fitChips(candidates, available)
  let overflow = segments.length - shown.length
  if (overflow > 0) {
    // Reserve a `+N` chip (up to 7 cells incl. separator) and refit; the
    // reservation is what keeps the fixed chips on screen.
    shown = fitChips(candidates, Math.max(0, available - 8))
    overflow = segments.length - shown.length
  }
  const chips: Chip[] = [...shown]
  if (overflow > 0 && available >= 8) chips.push({ key: 'more', text: `+${overflow}`, color: undefined })
  chips.push(...fixed)

  // The mouse affordance: a folded line always teaches the way back in; an
  // open run only says it while hovered (its ▾ already carries the hint).
  const hint = folded
    ? t('jobs-group-hint-expand')
    : hovered && clickable ? t('jobs-group-hint-fold') : undefined

  const failure = run.firstError
  const failureParts: string[] = []
  if (failure !== undefined) {
    failureParts.push(toolDisplayName(failure.name, failure.displayKey) + (failure.title === undefined ? '' : ` ${failure.title}`))
    if (failure.exitCode !== undefined) failureParts.push(t('tool-tip-exit', { code: failure.exitCode }))
    if (failure.signal !== undefined) failureParts.push(t('tool-tip-signal', { name: failure.signal }))
    if (failure.errorPreview !== undefined) failureParts.push(cleanRenderText(failure.errorPreview, 160))
  }

  return (
    <Box flexDirection="column" backgroundColor={selected ? 'messageActionsBackground' : undefined}>
      <Box
        flexDirection="row"
        onClick={clickable ? onToggle : undefined}
        onMouseEnter={clickable ? (): void => setHovered(true) : undefined}
        onMouseLeave={clickable ? (): void => setHovered(false) : undefined}
      >
        <Box width={2} flexShrink={0}>
          <Text color={minimalUi ? undefined : hovered && clickable ? 'accent' : awaitingApproval ? 'warning' : 'inactive'}>
            {glyph}
          </Text>
        </Box>
        <Text
          wrap="truncate-end"
          color={hovered && clickable ? 'text' : undefined}
          dimColor={!(hovered && clickable)}
        >
          {chips.map((chip, index) => (
            <React.Fragment key={chip.key}>
              {index > 0 && <Text color="inactive"> · </Text>}
              <Text color={chip.color}>{chip.text}</Text>
            </React.Fragment>
          ))}
          {hint !== undefined && (
            <React.Fragment>
              <Text color="inactive"> · </Text>
              <Text color={folded ? 'inactive' : 'accent'}>{hint}</Text>
            </React.Fragment>
          )}
        </Text>
      </Box>
      {failure !== undefined && failureParts.length > 0 && (
        <Box paddingLeft={2}>
          <Text wrap="truncate-end" color={minimalUi ? undefined : 'error'}>
            └ {failureParts.join(' · ')}
          </Text>
        </Box>
      )}
    </Box>
  )
}
