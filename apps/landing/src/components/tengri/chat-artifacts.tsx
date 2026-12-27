'use client'

import { useContext, useState, type ReactNode } from 'react'
import {
  Download,
  FileArchive,
  FileCode2,
  FileText,
  FileSpreadsheet,
  FileImage,
  FileMusic,
  FileVideo,
  Play,
  Eye,
  ChevronUp,
} from 'lucide-react'
import type { ExtraProps } from 'react-markdown'
import { artifactURL, isDownloadPath, playableType } from '@/lib/tengri/artifact-path'
import { WorkspaceAgentContext, WorkspaceFileLinkContext } from './workspace-file-context'
import { WorkspaceFileLink } from './workspace-file-link'
import { parseWorkspaceFileLink } from './workspace-file-link-model'
import styles from './chat-artifacts.module.css'

function artifact(href: unknown) {
  const file = typeof href === 'string' ? parseWorkspaceFileLink(href) : null
  return file && !file.line && isDownloadPath(file.path) ? file.path : null
}

export function ChatLink({ children, href }: { children?: ReactNode; href?: string }) {
  const agent = useContext(WorkspaceAgentContext)
  const path = artifact(href)
  if (!agent || !path) return <WorkspaceFileLink href={href}>{children}</WorkspaceFileLink>
  return (
    <a
      href={artifactURL(agent, path)}
      target="_blank"
      rel="noopener noreferrer"
      title={'Download ' + path.split('/').at(-1)}
    >
      {children}
      <Download className={styles.inline} aria-hidden />
    </a>
  )
}

type DocumentItem = { path: string; label: string }

// Preserve in-sentence links. Only turn a paragraph into a file tray when all
// its content is simple download links, including reference-style Markdown.
export function ChatParagraph({ children, node }: ExtraProps & { children?: ReactNode }) {
  const agent = useContext(WorkspaceAgentContext)
  const items: DocumentItem[] = []
  const plain = <p>{children}</p>
  if (!agent || !node) return plain
  for (const child of node.children) {
    if (child.type === 'text' && !child.value.trim()) continue
    if (child.type === 'element' && child.tagName === 'br') continue
    if (child.type !== 'element' || child.tagName !== 'a' || child.children.some((n) => n.type !== 'text')) return plain
    const path = artifact(child.properties.href)
    if (!path || items.length >= 12) return plain
    items.push({
      path,
      label: child.children
        .map((n) => (n.type === 'text' ? n.value : ''))
        .join('')
        .trim(),
    })
  }
  return items.length ? <ArtifactList items={items} /> : plain
}

export function ArtifactList({ items }: { items: DocumentItem[] }) {
  const agent = useContext(WorkspaceAgentContext)
  return (
    <div className={styles.list}>
      {items.map(({ path, label }, i) =>
        agent && isDownloadPath(path) ? (
          <Artifact key={path + i} agent={agent} path={path} label={label} />
        ) : (
          <span key={path + i}>{label}</span>
        ),
      )}
    </div>
  )
}

function Artifact({ agent, path, label }: DocumentItem & { agent: string }) {
  const open = useContext(WorkspaceFileLinkContext)
  const [playing, setPlaying] = useState(false)
  const [failed, setFailed] = useState(false)
  const name = path.split('/').at(-1)!
  const ext = name.includes('.') ? name.split('.').at(-1)!.toLowerCase() : ''
  const type = playableType(path)
  const isVideo = type.startsWith('video/')
  const Icon = type
    ? isVideo
      ? FileVideo
      : FileMusic
    : /^(csv|xlsx?|ods|tsv)$/.test(ext)
      ? FileSpreadsheet
      : /^(zip|gz|7z|tar)$/.test(ext)
        ? FileArchive
        : /^(png|webp|jpg|jpeg|svg)$/.test(ext)
          ? FileImage
          : /^(json|html|ts|js|py|ipynb)$/.test(ext)
            ? FileCode2
            : FileText
  const previewable =
    /^(txt|md|mdx|markdown|csv|tsv|yaml|yml|py|ts|js|json|html|css|ini|toml|sql|png|webp|jpe?g)$/.test(ext)
  const source = artifactURL(agent, path, true)
  return (
    <section className={styles.artifact} aria-label={name} data-open={playing || undefined}>
      <div className={styles.row}>
        <a
          className={styles.link}
          href={artifactURL(agent, path)}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={'Download ' + name}
          title={'Download ' + name}
        >
          <Icon size={21} aria-hidden />
          <span>
            <strong>{label || name}</strong>
            <small>{label && label !== name ? name : ext.toUpperCase() || 'File'}</small>
          </span>
          <Download aria-hidden size={15} />
        </a>
        {type ? (
          <button
            type="button"
            title={playing ? 'Close player' : 'Show player'}
            aria-expanded={playing}
            aria-label={(playing ? 'Close player for ' : 'Show player for ') + name}
            onClick={() => {
              setFailed(false)
              setPlaying(!playing)
            }}
          >
            {playing ? <ChevronUp aria-hidden /> : <Play aria-hidden />}
          </button>
        ) : previewable && open ? (
          <button type="button" title="Preview file" aria-label={'Preview ' + name} onClick={() => open({ path })}>
            <Eye aria-hidden />
          </button>
        ) : null}
      </div>
      {playing &&
        (failed ? (
          <p role="status">Playback unavailable. Download the file to open it locally.</p>
        ) : isVideo ? (
          <video src={source} controls playsInline aria-label={label || name} onError={() => setFailed(true)} />
        ) : (
          <audio src={source} controls aria-label={label || name} onError={() => setFailed(true)} />
        ))}
    </section>
  )
}
