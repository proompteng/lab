'use client'

import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@proompteng/design/ui'
import { ChevronRight, Infinity as InfinityIcon, RotateCcw, Zap } from 'lucide-react'
import { useRef, useState } from 'react'
import {
  codexOptionsForSelection,
  codexReasoningEffortSchema,
  codexReasoningLabels,
  supportsFastMode,
  type TengriCodexModel,
  type TengriCodexReasoningEffort,
  type TengriCodexSelection,
} from '@/lib/tengri/codex-models'
import type { ThreadContextUsage } from './codex-events'
import styles from './composer-model.module.css'

export const composerSelectMenuClass =
  'font-geist w-64 max-w-[calc(100vw-1.5rem)] rounded-2xl tengri-popover p-1.5 text-zinc-100 ring-white/[0.09] shadow-[0_10px_32px_#0003] motion-reduce:animate-none'
export const composerSelectItemClass =
  'min-h-8 rounded-[10px] px-2.5 py-1 pr-8 text-[13px]/5 pointer-coarse:min-h-10 focus:bg-white/8 focus:text-zinc-100 data-highlighted:bg-white/8 data-highlighted:text-zinc-100 [&>span:first-child]:min-w-0 [&>span:first-child]:truncate'

const tokens = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

function ContextIndicator({ usage }: { usage: ThreadContextUsage | null }) {
  const ratio = usage ? Math.min(1, usage.used / usage.capacity) : 0
  const percent = Math.round(ratio * 100)
  const summary = usage ? percent + '% used (' + (100 - percent) + '% left)' : 'No token count reported yet'
  return (
    <Popover>
      <PopoverTrigger
        type="button"
        openOnHover
        delay={160}
        closeDelay={80}
        aria-label={'Context window, ' + summary}
        className={styles.context}
      >
        <svg width="15" height="15" viewBox="0 0 18 18" aria-hidden="true" fill="none" strokeWidth="2.6">
          <circle cx="9" cy="9" r="6.5" stroke="currentColor" opacity=".24" />
          {ratio > 0 ? (
            <circle
              cx="9"
              cy="9"
              r="6.5"
              pathLength="100"
              stroke="currentColor"
              strokeLinecap="round"
              transform="rotate(-90 9 9)"
              strokeDasharray={ratio * 100 + ' 100'}
            />
          ) : null}
        </svg>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        sideOffset={6}
        initialFocus={false}
        className={'font-geist tengri-popover ' + styles.contextInfo}
      >
        <PopoverTitle>Context window</PopoverTitle>
        <span>{summary}</span>
        {usage ? (
          <span
            title={usage.used.toLocaleString('en-US') + ' of ' + usage.capacity.toLocaleString('en-US') + ' tokens'}
          >
            {tokens.format(usage.used).toLowerCase()} / {tokens.format(usage.capacity).toLowerCase()} tokens used
          </span>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

type PickerProps = {
  disabled: boolean
  error: string
  models: TengriCodexModel[] | null
  onChange: (selection: TengriCodexSelection) => void
  onRetry: () => void
  running: boolean
  selection: TengriCodexSelection
  usage: ThreadContextUsage | null | undefined
}

function modelName(model: TengriCodexModel) {
  return model.displayName.replace(/^(GPT-\d+(?:\.\d+)?)-/, '$1 ')
}

export function CodexModelPicker({
  disabled,
  error,
  models,
  onChange,
  onRetry,
  running,
  selection,
  usage,
}: PickerProps) {
  const [panel, setPanel] = useState<'models' | 'effort' | null>(null)
  const modelLocked = disabled || running
  if (panel && (disabled || (running && panel === 'models'))) setPanel(null)
  const model = models?.find((model) => model.model === selection.model)
  const validSelection = models && codexOptionsForSelection(selection, models)
  const { reasoningEffort: effort, fastMode } = selection
  const name = model
    ? modelName(model)
    : models
      ? selection.model + ' (unavailable)'
      : error
        ? 'Models unavailable'
        : 'Loading…'
  const chooseModel = (id: string | null) => {
    const next = models?.find((m) => m.model === id)
    if (!next) return
    const supported = next.supportedReasoningEfforts.some((option) => option.reasoningEffort === effort)
    onChange({
      model: next.model,
      reasoningEffort: supported ? effort : next.defaultReasoningEffort,
      fastMode: fastMode && supportsFastMode(next),
    })
  }
  const locked = 'Model settings are available when the response and conversation recovery finish.'
  const effortLabel = codexReasoningLabels[effort]
  const slider = useRef<HTMLInputElement>(null)
  return (
    <div className="min-w-0 flex-1 space-y-1">
      <div className={styles.controls}>
        {usage !== undefined && <ContextIndicator usage={usage} />}
        <div className={styles.pill} data-effort={effort}>
          <Select
            disabled={modelLocked || !models?.length}
            onValueChange={chooseModel}
            value={selection.model}
            open={!modelLocked && panel === 'models'}
            onOpenChange={(open) => setPanel((current) => (open ? 'models' : current === 'models' ? null : current))}
          >
            <SelectTrigger
              aria-label="Model"
              title={modelLocked ? locked : model?.description}
              className={styles.model}
            >
              {fastMode && <Zap size={14} aria-hidden="true" fill="currentColor" />}
              <SelectValue
                data-reserve={
                  !models && !error
                    ? selection.model.replace(
                        /^gpt-([\d.]+)-(\w)/,
                        (_, version, first) => 'GPT-' + version + ' ' + first.toUpperCase(),
                      )
                    : undefined
                }
              >
                {name}
              </SelectValue>
            </SelectTrigger>
            <SelectContent
              side="top"
              align="end"
              sideOffset={8}
              alignItemWithTrigger={false}
              className={composerSelectMenuClass}
            >
              <SelectGroup className="p-0">
                <SelectLabel className="px-2.5 py-1 text-[12px]/5 text-zinc-400">Select model</SelectLabel>
                {models?.map((entry) => (
                  <SelectItem
                    key={entry.model}
                    value={entry.model}
                    className={composerSelectItemClass}
                    title={entry.description}
                  >
                    <span className="truncate">{modelName(entry)}</span>
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          <Popover
            open={!disabled && !!model && panel === 'effort'}
            onOpenChange={(open) => setPanel((current) => (open ? 'effort' : current === 'effort' ? null : current))}
          >
            <PopoverTrigger
              type="button"
              className={styles.effort}
              disabled={disabled || !model}
              aria-label={'Reasoning effort, ' + effortLabel}
              aria-description={fastMode ? 'Fast mode on' : 'Standard speed'}
              title={disabled ? locked : 'Reasoning effort and speed'}
            >
              {effortLabel}
            </PopoverTrigger>
            {model ? (
              <PopoverContent
                side="top"
                align="end"
                sideOffset={8}
                initialFocus={slider}
                finalFocus={panel !== 'models'}
                className={'font-geist tengri-popover ' + styles.popup}
              >
                <ReasoningControl
                  key={model.model}
                  model={model}
                  slider={slider}
                  selection={selection}
                  running={running}
                  selectModel={() => setPanel('models')}
                  onChange={onChange}
                />
              </PopoverContent>
            ) : null}
          </Popover>
        </div>
      </div>
      {error ? (
        <p className="text-label-12 text-amber-200/80" role="alert">
          {error}{' '}
          <button
            type="button"
            className="rounded underline outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            onClick={onRetry}
          >
            Retry models
          </button>
        </p>
      ) : models && !validSelection ? (
        <p className="text-label-12 text-amber-200/80" role="alert">
          {!model
            ? 'This model is unavailable for your Codex account. Choose another model or refresh.'
            : fastMode && !supportsFastMode(model)
              ? 'Fast mode is unavailable. Turn it off in reasoning settings or choose another model.'
              : 'Choose a supported reasoning effort.'}{' '}
          <button
            type="button"
            className="rounded underline outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            onClick={onRetry}
          >
            Refresh models
          </button>
        </p>
      ) : null}
    </div>
  )
}

function ReasoningControl({
  model,
  selection,
  running,
  slider,
  selectModel,
  onChange,
}: {
  model: TengriCodexModel
  selection: TengriCodexSelection
  running: boolean
  slider: React.RefObject<HTMLInputElement | null>
  selectModel: () => void
  onChange: (selection: TengriCodexSelection) => void
}) {
  const { reasoningEffort: effort, fastMode } = selection
  const canToggle = fastMode || supportsFastMode(model)
  const speedHint = fastMode
    ? 'Switch to Standard speed'
    : canToggle
      ? 'Turn on Fast mode. Uses more of your allowance.'
      : 'Fast mode is unavailable for this model.'
  const levels = codexReasoningEffortSchema.options.filter((level) =>
    model.supportedReasoningEfforts.some((option) => option.reasoningEffort === level),
  )
  const steps = levels.filter((level) => level !== 'persistent')
  const persistent = effort === 'persistent'
  const defaultStep = steps.find((value) => value === model.defaultReasoningEffort) ?? steps[0]
  const lastStep = useRef(defaultStep)
  const index = steps.findIndex((level) => level === effort)
  const position =
    index >= 0
      ? index
      : persistent
        ? steps.length - 1
        : Math.max(
            0,
            steps.findIndex((level) => level === defaultStep),
          )
  const label = codexReasoningLabels[effort]
  const description = model.supportedReasoningEfforts.find((level) => level.reasoningEffort === effort)?.description
  const resetLabel = 'Reset to ' + codexReasoningLabels[model.defaultReasoningEffort]
  const change = (next: TengriCodexReasoningEffort) => {
    if (next === 'persistent' && !persistent && index >= 0) lastStep.current = steps[index]
    onChange({ ...selection, reasoningEffort: next })
  }
  return (
    <div className={styles.content} data-effort={effort}>
      <div className={styles.heading}>
        <button
          type="button"
          className={styles.fast}
          aria-label="Fast mode"
          aria-pressed={fastMode}
          aria-description={speedHint}
          title={speedHint}
          disabled={!canToggle}
          onClick={() => onChange({ ...selection, fastMode: !fastMode })}
        >
          <Zap size={16} aria-hidden="true" fill={fastMode ? 'currentColor' : 'none'} />
        </button>
        <PopoverTitle title={description}>{label}</PopoverTitle>
        <button
          type="button"
          aria-label={resetLabel}
          title={resetLabel}
          onClick={() => change(model.defaultReasoningEffort)}
        >
          <RotateCcw size={15} aria-hidden="true" />
        </button>
      </div>
      <button type="button" className={styles.choose} onClick={selectModel} disabled={running}>
        <span>{modelName(model)}</span>
        {!running && <ChevronRight size={12} aria-hidden="true" />}
      </button>
      <div className={styles.levels}>
        {steps.length > 1 ? (
          <div className={styles.track}>
            <div className={styles.dots} aria-hidden="true">
              {steps.map((level) => (
                <i key={level} />
              ))}
            </div>
            <input
              type="range"
              aria-label="Reasoning effort"
              title={description}
              aria-valuetext={persistent ? label : codexReasoningLabels[steps[position]!]}
              min={0}
              max={steps.length - 1}
              step={1}
              ref={slider}
              value={position}
              onPointerDown={() => {
                if (persistent || index < 0) change(steps[position]!)
              }}
              onKeyDown={(event) => {
                if (
                  (persistent || index < 0) &&
                  ['Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
                )
                  change(steps[position]!)
              }}
              onChange={(event) => change(steps[event.target.valueAsNumber]!)}
            />
          </div>
        ) : steps[0] ? (
          <button
            className={styles.only}
            type="button"
            aria-pressed={effort === steps[0]}
            onClick={() => change(steps[0]!)}
          >
            {codexReasoningLabels[steps[0]]}
          </button>
        ) : null}
        {levels.includes('persistent') ? (
          <button
            type="button"
            className={styles.persistent}
            aria-pressed={persistent}
            aria-label="Persistent"
            title="Persistent"
            onClick={() => change(persistent && lastStep.current ? lastStep.current : 'persistent')}
          >
            <InfinityIcon aria-hidden="true" size={18} />
          </button>
        ) : null}
      </div>
      {running && <p className={styles.nextTurn}>Applies to your next turn</p>}
    </div>
  )
}
