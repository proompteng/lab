import { z } from 'zod'

// A rolling deployment can leave either side without version metadata. Keep
// unknown values distinct from matches and expose only the immutable identifiers.
const revision = z
  .string()
  .regex(/^[0-9a-f]{40}$/i)
  .toLowerCase()
  .nullable()
  .catch(null)
const digest = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .nullable()
  .catch(null)

export function sourceRevision(value: unknown) {
  return revision.parse(value)
}

export const workspaceVersionsSchema = z.object({
  desktopRevision: revision,
  controllerRevision: revision,
  assignedGuestSha256: digest,
  defaultGuestSha256: digest,
  guestReady: z.boolean().nullable(),
  activeRunPin: z.boolean().nullable(),
})

export type WorkspaceVersions = z.infer<typeof workspaceVersionsSchema>

export function readWorkspaceVersions(desktopRevision: unknown, versions?: Record<string, unknown> | null) {
  return workspaceVersionsSchema.parse({
    desktopRevision,
    controllerRevision: versions?.controllerRevision,
    assignedGuestSha256: versions?.assignedGuestSha256,
    defaultGuestSha256: versions?.defaultGuestSha256,
    guestReady: versions?.guestReady ?? null,
    activeRunPin: versions?.activeRunPin ?? null,
  })
}
