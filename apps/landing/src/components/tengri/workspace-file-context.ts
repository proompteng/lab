'use client'

import { createContext, useContext } from 'react'
import type { WorkspaceFileTarget as FileTarget } from './workspace-file-link-model'

// Keep provider identities stable when Fast Refresh replaces the sidebar or file views.
export const WorkspaceFileLinkContext = createContext<((file: FileTarget) => void) | null>(null)
export const WorkspaceAgentContext = createContext<string | null>(null)
export const WorkspaceResourcesContext = createContext<{
  agentId: string
  files: FileTarget[]
  pins: FileTarget[]
  activePath: string | null
  storageAvailable: boolean
  openFile: (file: FileTarget) => void
  closeFile: (path: string) => void
  showChat: () => void
  togglePin: (file: FileTarget) => void
} | null>(null)

export function useWorkspaceResources() {
  const context = useContext(WorkspaceResourcesContext)
  if (!context) throw new Error('Workspace resources require their provider')
  return context
}
