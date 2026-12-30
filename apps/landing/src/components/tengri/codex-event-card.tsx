'use client'

import {
  BookOpen,
  ChevronRight,
  FileDiff,
  ListChecks,
  MousePointer2,
  LoaderCircle,
  Search,
  TerminalSquare,
  Wrench,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import * as Dialog from '@radix-ui/react-dialog'
import { memo, useRef, useState, type ReactNode } from 'react'
import { Button, Card, CardContent } from '@proompteng/design/ui'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { remarkWorkspaceImageBudget } from './markdown-image-budget'

import { cn } from '@/lib/utils'
import { splitPreviewComment } from './preview-feedback'
import type { TengriCodexEventKind } from '@/lib/tengri/types'
import type { CodexApprovalDecision } from './codex-events'
import { AgentRunCard } from './agent-run-card'
import { parseAgentRunView } from '@/lib/tengri/agent-runs'
import { CodexCopyButton } from './codex-copy-button'
import { codexAsyncQuestionReplyDisplayText } from './codex-async-questions'
import { codexActivityTitle } from './codex-activity'
import {
  codexImageUrl,
  codexMessageAttachments,
  codexOutputImagePaths,
  type TengriCodexImage,
  type CodexImageGeneration,
} from '@/lib/tengri/codex-images'
import { CodexMermaid } from './codex-mermaid'
import { WorkspaceFileLink, WorkspaceImage } from './workspace-file-link'
import { remarkReplies } from './replies/markdown'
import { replyComponents } from './replies/markdown-view'

type CodexEventCardProps = {
  agentId?: string
  activityTitle?: string
  images?: readonly TengriCodexImage[]
  imageGeneration?: CodexImageGeneration
  approvalDecisions?: readonly CodexApprovalDecision[]
  approvalId?: string
  approvalTitle?: string
  kind: TengriCodexEventKind
  onResolveApproval?: (decision: CodexApprovalDecision) => void
  resolvingApproval?: boolean
  text: string
}

export const CodexEventCard = memo(function CodexEventCard({
  agentId,
  activityTitle,
  images,
  imageGeneration,
  approvalDecisions = ['approve-once', 'approve-session', 'deny'],
  approvalId,
  approvalTitle,
  kind,
  onResolveApproval,
  resolvingApproval = false,
  text,
}: CodexEventCardProps) {
  if (imageGeneration) {
    return (
      <article aria-label="Generated image" className="min-w-0 text-copy-14 text-zinc-300">
        {imageGeneration.status === 'completed' ? (
          <WorkspaceImage src={imageGeneration.path} imageItem={imageGeneration.imageItem} alt="Generated image" />
        ) : imageGeneration.status === 'generating' ? (
          <span role="status" className="inline-flex items-center gap-2 py-3">
            <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            Generating image…
          </span>
        ) : imageGeneration.status === 'failed' ? (
          <p role="alert">Image generation failed: {imageGeneration.message}</p>
        ) : (
          <p role="status">Generated image preview is unavailable.</p>
        )}
      </article>
    )
  }
  if (kind === 'user-message') {
    const attachments = agentId ? codexMessageAttachments(text) : { text, paths: [] }
    const body = images?.length ? attachments.text.replace(/\[Image\]/g, '').trim() : attachments.text
    const selection = splitPreviewComment(body)
    const sources = images?.length
      ? images.map(codexImageUrl)
      : attachments.paths.map((path) => `/api/tengri/attachments?${new URLSearchParams({ agentId: agentId!, path })}`)
    return (
      <article
        aria-label="Your message"
        className="ml-auto w-fit min-w-0 max-w-[min(85%,456px)] rounded-2xl bg-white/[0.04] px-3.5 py-2 text-left text-copy-14 text-zinc-100"
      >
        {sources.length ? (
          <div className={cn('flex flex-wrap justify-end gap-2', body && 'mb-2')} aria-label="Sent images">
            {sources.map((src, index) => (
              <MessageImage key={`${index}:${src}`} src={src} index={index} />
            ))}
          </div>
        ) : null}
        {body ? <Markdown text={codexAsyncQuestionReplyDisplayText(selection?.message ?? body)} /> : null}
        {selection && (
          <details className="group mt-2 max-w-full rounded-lg text-copy-12 text-zinc-300">
            <summary className="flex min-h-7 cursor-default list-none items-center gap-1.5 rounded-lg bg-blue-400/10 px-2 text-blue-200 hover:bg-blue-400/15 focus-visible:outline-2 focus-visible:outline-blue-400 [@media(pointer:coarse)]:min-h-10">
              <MousePointer2 className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{selection.name}</span>
              <span className="shrink-0 text-blue-200/80">· {selection.width}px</span>
              <ChevronRight
                aria-hidden
                className="ml-auto size-3.5 shrink-0 group-open:rotate-90 motion-safe:transition-transform"
              />
            </summary>
            <p className="mt-1.5 wrap-anywhere">{selection.details}</p>
          </details>
        )}
      </article>
    )
  }

  if (kind === 'approval' && approvalId && onResolveApproval) {
    return (
      <Card
        role="article"
        aria-label="Codex approval request"
        size="sm"
        className="w-full max-w-xl bg-zinc-900/40 ring-white/10"
      >
        <CardContent>
          <div className="flex items-start gap-2">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-400/65" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <h3 className="text-label-14 text-zinc-200">{approvalTitle || 'Approval needed'}</h3>
              {approvalTitle ? (
                <>
                  <p className="mt-0.5 text-label-12 text-zinc-400">The agent wants to use your Chrome browser.</p>
                  <details className="group mt-1 text-label-12 text-zinc-400">
                    <summary className="inline-flex min-h-6 cursor-default list-none items-center gap-1 rounded outline-none marker:content-none hover:text-zinc-200 focus-visible:ring-1 focus-visible:ring-blue-400">
                      <ChevronRight className="size-3 group-open:rotate-90" aria-hidden="true" />
                      Request details
                    </summary>
                    <pre className="mt-1 whitespace-pre-wrap break-words text-copy-13-mono">{text}</pre>
                  </details>
                </>
              ) : (
                <p className="mt-0.5 whitespace-pre-wrap break-words text-copy-14 text-zinc-300">
                  {text || 'Codex is requesting approval.'}
                </p>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-1">
                {approvalDecisions.includes('approve-once') ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    disabled={resolvingApproval}
                    onClick={() => onResolveApproval('approve-once')}
                  >
                    Approve once
                  </Button>
                ) : null}
                {approvalDecisions.includes('approve-session') ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={resolvingApproval}
                    onClick={() => onResolveApproval('approve-session')}
                  >
                    Approve for session
                  </Button>
                ) : null}
                {approvalDecisions.includes('approve-exec-policy-amendment') ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={resolvingApproval}
                    onClick={() => onResolveApproval('approve-exec-policy-amendment')}
                  >
                    Apply command policy
                  </Button>
                ) : null}
                {approvalDecisions.includes('approve-network-policy-amendment') ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={resolvingApproval}
                    onClick={() => onResolveApproval('approve-network-policy-amendment')}
                  >
                    Apply network policy
                  </Button>
                ) : null}
                {approvalDecisions.includes('deny') ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={resolvingApproval}
                    onClick={() => onResolveApproval('deny')}
                  >
                    Deny
                  </Button>
                ) : null}
                {approvalDecisions.length === 0 ? (
                  <span className="px-1 text-label-12 text-zinc-400" role="status">
                    No supported response is available.
                  </span>
                ) : null}
                {resolvingApproval ? (
                  <span className="inline-flex items-center gap-1 px-1 text-label-12 text-zinc-400" role="status">
                    <LoaderCircle className="size-3 animate-spin" aria-hidden="true" /> Resolving…
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>
    )
  }

  if (kind === 'reasoning-summary') {
    return (
      <details className="group text-copy-14 text-zinc-400">
        <summary className="flex min-h-8 cursor-default list-none items-center gap-2 rounded-lg px-1 text-label-14 outline-none marker:content-none transition-colors hover:text-zinc-200 focus-visible:ring-2 focus-visible:ring-blue-400 motion-reduce:transition-none">
          <ChevronRight
            className="size-3.5 transition-transform group-open:rotate-90 motion-reduce:transition-none"
            aria-hidden="true"
          />
          Reasoning summary
        </summary>
        <div className="mt-2 pl-6 text-copy-14 text-zinc-400">
          <Markdown text={text} />
        </div>
      </details>
    )
  }

  if (kind === 'tool-output') {
    const run = parseAgentRunView(text)
    if (run) return <AgentRunCard key={text} initial={run} agentId={agentId} />
  }

  if (kind === 'tool-call' || kind === 'tool-output' || kind === 'file-diff') {
    const presentation = {
      'file-diff': { label: 'Changes', icon: FileDiff },
      'tool-call': { label: 'Activity', icon: Wrench },
      'tool-output': { label: 'Output', icon: TerminalSquare },
    }[kind]
    const outputImages = kind === 'tool-output' || kind === 'tool-call' ? codexOutputImagePaths(text) : []
    const title = codexActivityTitle(activityTitle ? 'tool-call' : kind, activityTitle || text)
    const Icon =
      kind === 'file-diff'
        ? FileDiff
        : { file: BookOpen, search: Search, terminal: TerminalSquare, tool: Wrench }[title.icon]
    const preview = title.text
    return (
      <article aria-label={`Codex ${presentation.label.toLowerCase()}`} className="min-w-0 text-copy-14">
        <details className="group/activity-row min-w-0">
          <summary className="flex min-h-6 cursor-default list-none items-center gap-2 rounded px-1 py-0.5 text-zinc-400 outline-none marker:content-none transition-colors hover:text-zinc-200 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-blue-400 motion-reduce:transition-none">
            <Icon className="size-3.5 shrink-0 opacity-80" aria-hidden="true" />
            <span className="min-w-0 truncate text-label-14">{preview}</span>
            <ChevronRight
              className="size-3 shrink-0 opacity-0 transition-[opacity,transform] group-hover/activity-row:opacity-100 group-focus-within/activity-row:opacity-100 group-open/activity-row:rotate-90 group-open/activity-row:opacity-100 motion-reduce:transition-none"
              aria-hidden="true"
            />
          </summary>
          <pre className="tengri-chat-scrollbar mt-1 mb-2 ml-6 max-h-80 overflow-auto rounded-md bg-zinc-900/40 px-3 py-2 text-copy-13-mono whitespace-pre text-zinc-300">
            {kind === 'file-diff'
              ? text.split('\n').map((line, index) => (
                  <span
                    key={index}
                    className={cn(
                      'block',
                      line.startsWith('+') && !line.startsWith('+++') && 'text-emerald-300',
                      line.startsWith('-') && !line.startsWith('---') && 'text-red-300',
                      line.startsWith('@@') && 'text-blue-300',
                    )}
                  >
                    {line || '\u00a0'}
                  </span>
                ))
              : text}
          </pre>
        </details>
        {outputImages.map((path, index) => (
          <WorkspaceImage key={`${index}:${path}`} src={path} />
        ))}
      </article>
    )
  }

  if (kind === 'plan') {
    return (
      <article aria-label="Codex plan" className="px-1 py-2 text-copy-14 text-zinc-300">
        <div className="mb-2 flex items-center gap-2 text-label-12 text-zinc-400 uppercase">
          <ListChecks className="size-3.5" aria-hidden="true" />
          Plan
        </div>
        <Markdown text={text} />
      </article>
    )
  }

  if (kind === 'warning' || kind === 'error') {
    return (
      <article
        className={cn('text-copy-14', kind === 'error' ? 'text-red-300' : 'text-zinc-400')}
        role={kind === 'error' ? 'alert' : 'status'}
      >
        {text || (kind === 'error' ? 'Codex reported an error.' : 'Codex reported a warning.')}
      </article>
    )
  }

  if (!text || kind === 'thread-state' || kind === 'unknown' || kind === 'usage') return null
  return (
    <article aria-label="Codex response" className="min-w-0 text-left text-copy-14 text-zinc-200">
      <Markdown text={text} rich={kind === 'assistant-text'} />
    </article>
  )
})

function MessageImage({ src, index }: { src: string; index: number }) {
  const [failed, setFailed] = useState(false)
  const [zoom, setZoom] = useState(false)
  const label = 'Attached image ' + (index + 1)
  return failed ? (
    <span role="status" className="text-label-12 text-zinc-400">
      Image {index + 1} unavailable
    </span>
  ) : (
    <Dialog.Root onOpenChange={() => setZoom(false)}>
      <Dialog.Trigger
        aria-label={'View attached image ' + (index + 1)}
        className="max-w-full cursor-zoom-in overflow-hidden rounded-xl bg-black/15 outline-none ring-1 ring-inset ring-white/10 hover:brightness-110 focus-visible:ring-2 focus-visible:ring-blue-400 motion-safe:transition-[scale,filter] motion-safe:active:scale-[.985]"
      >
        <img
          src={src}
          alt={label}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="max-h-64 max-w-full object-contain"
          onError={() => setFailed(true)}
        />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[6800] bg-black/75 backdrop-blur-md" />
        <Dialog.Content
          data-tengri-modal="true"
          aria-describedby={undefined}
          className="fixed inset-0 z-[6801] m-auto flex h-[92dvh] w-[94vw] flex-col items-center gap-2 text-white outline-none"
        >
          <div className="flex w-full items-center justify-end gap-2">
            <Dialog.Title className="mr-auto text-label-14">{label}</Dialog.Title>
            <button
              type="button"
              className="grid size-10 place-items-center rounded-full bg-white/10 hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-blue-400"
              aria-label={zoom ? 'Fit image' : 'View actual size'}
              onClick={() => setZoom(!zoom)}
            >
              {zoom ? <ZoomOut aria-hidden className="size-5" /> : <ZoomIn aria-hidden className="size-5" />}
            </button>
            <Dialog.Close
              aria-label="Close image"
              className="grid size-10 place-items-center rounded-full bg-white/10 hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-blue-400"
            >
              <X aria-hidden className="size-5" />
            </Dialog.Close>
          </div>
          <div className="flex min-h-0 w-full flex-1 overflow-auto overscroll-contain rounded-xl">
            <img
              src={src}
              alt={label}
              referrerPolicy="no-referrer"
              className={cn('m-auto shrink-0 rounded-lg', zoom ? 'max-w-none' : 'max-h-full max-w-full object-contain')}
            />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function Markdown({ text, rich = false }: { text: string; rich?: boolean }) {
  return (
    <div className="min-w-0 break-words [&>p+p]:mt-3.5 [&_a]:text-blue-300 [&_a]:underline [&_a]:decoration-blue-300/40 [&_a]:underline-offset-4 [&_blockquote]:my-3.5 [&_blockquote]:border-l-2 [&_blockquote]:border-zinc-600 [&_blockquote]:pl-4 [&_blockquote]:text-zinc-400 [&_:not(pre)>code]:rounded-md [&_:not(pre)>code]:bg-zinc-800/90 [&_:not(pre)>code]:px-1.5 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-copy-13-mono [&_h1]:mb-3 [&_h1]:text-heading-20 [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-heading-16 [&_h3]:mt-4 [&_h3]:mb-2 [&_h3]:text-heading-14 [&_li+li]:mt-1.5 [&_ol]:my-3.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:my-3.5 [&_ul]:list-disc [&_ul]:pl-5 [&_input]:mr-2 [&_input]:accent-blue-500 [&_hr]:my-5 [&_hr]:border-zinc-800">
      <ReactMarkdown
        components={rich ? responseComponents : markdownComponents}
        remarkPlugins={
          rich ? [remarkGfm, remarkWorkspaceImageBudget, remarkReplies] : [remarkGfm, remarkWorkspaceImageBudget]
        }
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}

function CodeBlock({ children }: { children: ReactNode }) {
  const codeRef = useRef<HTMLPreElement | null>(null)
  return (
    <div className="my-4 overflow-hidden rounded-xl border border-white/[0.08] bg-zinc-950/50">
      <div className="flex items-center justify-between border-b border-zinc-800/90 bg-zinc-900/40 px-3 py-1.5 text-label-12 text-zinc-400">
        <span className="text-label-12 text-zinc-400 uppercase">Code</span>
        <CodexCopyButton label="Copy code block" value={() => codeRef.current?.textContent || ''} />
      </div>
      <pre ref={codeRef} className="overflow-auto p-3.5 text-copy-13-mono text-zinc-200">
        {children}
      </pre>
    </div>
  )
}

const markdownComponents: Components = {
  input: ({ checked, type }) => (
    <input aria-label={checked ? 'Completed task' : 'Incomplete task'} checked={checked} disabled type={type} />
  ),
  a: ({ children, href }) => <WorkspaceFileLink href={href}>{children}</WorkspaceFileLink>,
  img: ({ src, alt }) => <WorkspaceImage src={typeof src === 'string' ? src : undefined} alt={alt} />,
  pre: ({ children, node }) => {
    const code = node?.children[0]
    const fallback = <CodeBlock>{children}</CodeBlock>
    if (
      code?.type === 'element' &&
      code.tagName === 'code' &&
      Array.isArray(code.properties.className) &&
      code.properties.className.includes('language-mermaid')
    ) {
      const source = code.children.map((child) => (child.type === 'text' ? child.value : '')).join('')
      return <CodexMermaid source={source}>{fallback}</CodexMermaid>
    }
    return fallback
  },
  table: ({ children }) => (
    <div className="my-4 overflow-x-auto rounded-xl border border-zinc-700/50">
      <table className="w-full border-collapse text-left text-copy-14 [&_td]:border-t [&_td]:border-zinc-800 [&_td]:px-3 [&_td]:py-2 [&_th]:bg-zinc-800/60 [&_th]:px-3 [&_th]:py-2 [&_th]:font-medium [&_th]:text-zinc-200">
        {children}
      </table>
    </div>
  ),
}

const responseComponents: Components = { ...markdownComponents, ...replyComponents }
