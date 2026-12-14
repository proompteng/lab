'use client'

import { fromJson } from '@bufbuild/protobuf'
import { zodResolver } from '@hookform/resolvers/zod'
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldLabel,
  Input,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@proompteng/design/ui'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Controller, useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { z } from 'zod'
import { startSignIn } from '@/lib/platform/auth-client'
import { PlatformClientError, readPlatformResponse } from '@/lib/platform/client'
import {
  isForbiddenHumanPrincipal,
  principalBindingReasonSchema,
  principalBindingWriteSchema,
  RESERVED_CONTROL_PLANE_PRINCIPALS,
  type PrincipalBindingWrite,
} from '@/lib/platform/principal-bindings'
import {
  ListPrincipalBindingsResponseSchema,
  PutPrincipalBindingResponseSchema,
  type GetPlatformWorkspaceResponse,
  type PrincipalBinding,
} from '@/lib/tengri/generated/proompteng/authz/v1/platform_pb'
import { SettingsSelect } from './settings-select'

const formSchema = z
  .object({
    issuerNamespace: z.enum(['kubernetes', 'oidc']),
    principal: z
      .string()
      .trim()
      .min(1, 'Enter an external principal')
      .max(256)
      .regex(/^[\x21-\x7e]+$/, 'Use printable ASCII characters without spaces')
      .refine(
        (value) => !RESERVED_CONTROL_PLANE_PRINCIPALS.has(value),
        'Reserved control-plane service accounts cannot be bound',
      ),
    humanId: z.string().regex(/^[0-9a-f]{64}$/, 'Choose a workspace person'),
    enabled: z.boolean(),
    reason: principalBindingReasonSchema,
  })
  .superRefine((data, ctx) => {
    if (data.enabled && isForbiddenHumanPrincipal(data.principal)) {
      ctx.addIssue({
        code: 'custom',
        path: ['principal'],
        message: 'Shared service accounts and generic admin principals cannot be bound to a personal human identity',
      })
    }
  })

type Form = z.infer<typeof formSchema>

function usePrincipalBindingMutation(workspaceId: string, humanId: string, onChanged: () => void) {
  const storageKey = `platform-principal-binding:${humanId}:${workspaceId}`
  const inFlight = useRef(false)
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const [ready, setReady] = useState(false)
  const [pending, setPending] = useState<PrincipalBindingWrite>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error>()
  const [receipt, setReceipt] = useState('')
  useEffect(() => {
    setReady(false)
    setPending(undefined)
    try {
      const saved = sessionStorage.getItem(storageKey)
      if (saved) setPending(principalBindingWriteSchema.parse(JSON.parse(saved)))
      setReady(true)
    } catch {
      setError(new Error('The saved principal binding change could not be read. Keep this tab open and retry.'))
    }
  }, [storageKey])
  const save = async (request: PrincipalBindingWrite) => {
    if (inFlight.current || !active.current) return
    inFlight.current = true
    setBusy(true)
    setError(undefined)
    try {
      const saved = sessionStorage.getItem(storageKey)
      if (
        saved &&
        JSON.stringify(principalBindingWriteSchema.parse(JSON.parse(saved))) !==
          JSON.stringify(principalBindingWriteSchema.parse(request))
      ) {
        throw new Error('Reconcile the saved binding change before submitting a different operation.')
      }
      const body = saved || JSON.stringify(principalBindingWriteSchema.parse(request))
      sessionStorage.setItem(storageKey, body)
      setPending(request)
      const response = await fetch('/api/platform/principal-bindings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      const result = fromJson(PutPrincipalBindingResponseSchema, await readPlatformResponse(response))
      if (!result.decision?.allowed || !result.decision.auditReceiptId) {
        throw new Error('The principal binding change is unconfirmed. Retry the saved binding.')
      }
      sessionStorage.removeItem(storageKey)
      setPending(undefined)
      setReceipt(result.decision.auditReceiptId)
      toast.success('Principal binding updated')
      if (active.current) onChanged()
    } catch (cause) {
      if (
        cause instanceof PlatformClientError &&
        ((cause.commandRejected && ![401, 428].includes(cause.status)) ||
          (cause.status < 500 && ![401, 403, 408, 428, 429, 499].includes(cause.status)))
      ) {
        sessionStorage.removeItem(storageKey)
        setPending(undefined)
      }
      setError(cause instanceof Error ? cause : new Error('The principal binding change could not be confirmed.'))
    } finally {
      inFlight.current = false
      if (active.current) setBusy(false)
    }
  }
  return { save, ready, pending, busy, error, receipt }
}

function BindingMutationStatus({ mutation }: { mutation: ReturnType<typeof usePrincipalBindingMutation> }) {
  const status = mutation.error instanceof PlatformClientError ? mutation.error.status : 0
  const verify = status === 428 || status === 401
  const [verifying, setVerifying] = useState(false)
  const [verificationError, setVerificationError] = useState<Error>()
  const verifyIdentity = async () => {
    setVerifying(true)
    setVerificationError(undefined)
    try {
      await startSignIn(status === 428 ? 'step-up' : 'login')
    } catch (cause) {
      setVerificationError(cause instanceof Error ? cause : new Error('Verification could not start.'))
      setVerifying(false)
    }
  }
  return (
    <div className="space-y-2 text-sm">
      {mutation.error ? (
        <p role="alert" className="text-red-300">
          {mutation.error.message}
        </p>
      ) : null}
      {mutation.pending ? (
        <div className="space-y-2 rounded-lg border border-zinc-800 p-3">
          <p className="text-zinc-400">
            {verify
              ? 'Verify your identity to apply this principal binding.'
              : 'A saved principal binding change is waiting for confirmation.'}
          </p>
          <p className="text-xs text-zinc-400">
            {mutation.pending.issuerNamespace}:{mutation.pending.principal} — {mutation.pending.reason}
          </p>
          <Button
            size="sm"
            disabled={mutation.busy || verifying}
            onClick={() => {
              if (verify) void verifyIdentity()
              else if (mutation.pending) void mutation.save(mutation.pending)
            }}
          >
            {verifying
              ? 'Opening verification…'
              : mutation.busy
                ? 'Saving…'
                : verify
                  ? 'Verify & continue'
                  : 'Retry saved binding'}
          </Button>
          {verificationError ? (
            <p role="alert" className="text-red-300">
              {verificationError.message}
            </p>
          ) : null}
        </div>
      ) : null}
      {mutation.receipt ? (
        <div className="text-zinc-400">
          <p className="text-zinc-200">Principal binding updated.</p>
          <details className="mt-1 text-xs">
            <summary className="cursor-pointer">View receipt</summary>
            <p className="mt-1 break-all">{mutation.receipt}</p>
          </details>
        </div>
      ) : null}
    </div>
  )
}

export function PrincipalBindings({
  workspaceId,
  humanId,
  members,
}: {
  workspaceId: string
  humanId: string
  members: GetPlatformWorkspaceResponse['members']
}) {
  const id = useId()
  const [bindings, setBindings] = useState<PrincipalBinding[]>()
  const [restricted, setRestricted] = useState(false)
  const [loadError, setLoadError] = useState<Error>()
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<PrincipalBinding>()
  const [refresh, setRefresh] = useState(0)
  const admittedMembers = members.filter((member) => member.admitted)
  const form = useForm<Form>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      issuerNamespace: 'kubernetes',
      principal: '',
      humanId: admittedMembers[0]?.humanId ?? '',
      enabled: true,
      reason: '',
    },
  })
  const reload = useCallback(() => setRefresh((value) => value + 1), [])
  const mutation = usePrincipalBindingMutation(workspaceId, humanId, () => {
    setOpen(false)
    setEditing(undefined)
    reload()
  })
  useEffect(() => {
    const controller = new AbortController()
    setLoadError(undefined)
    setRestricted(false)
    void fetch('/api/platform/principal-bindings', { signal: controller.signal, cache: 'no-store' })
      .then(readPlatformResponse)
      .then((json) => {
        if (!controller.signal.aborted) {
          setBindings(fromJson(ListPrincipalBindingsResponseSchema, json).bindings)
        }
      })
      .catch((cause) => {
        if (controller.signal.aborted) return
        if (cause instanceof PlatformClientError && cause.status === 403) {
          setRestricted(true)
          setBindings([])
          return
        }
        setLoadError(cause instanceof Error ? cause : new Error('Principal bindings could not be loaded.'))
      })
    return () => controller.abort()
  }, [refresh])

  const blocked = !mutation.ready || mutation.busy || Boolean(mutation.pending)
  const openDialog = (binding?: PrincipalBinding) => {
    setEditing(binding)
    form.reset({
      issuerNamespace: binding?.issuerNamespace === 'oidc' ? 'oidc' : 'kubernetes',
      principal: binding?.principal ?? '',
      humanId: binding?.humanId || admittedMembers[0]?.humanId || '',
      enabled: binding ? binding.enabled : true,
      reason: '',
    })
    setOpen(true)
  }

  const submit = form.handleSubmit(async (value) => {
    if (blocked) return
    await mutation.save({
      operationId: crypto.randomUUID(),
      issuerNamespace: value.issuerNamespace,
      principal: value.principal,
      humanId: value.humanId,
      enabled: value.enabled,
      reason: value.reason,
    })
  })

  const personLabel = (targetHumanId: string) => {
    const member = members.find((entry) => entry.humanId === targetHumanId)
    if (member) return member.displayName || `GitHub ${member.githubId}`
    return `${targetHumanId.slice(0, 12)}…`
  }

  return (
    <section className="space-y-4 border-t border-zinc-800 pt-6" aria-label="External principal bindings">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-medium">External principal bindings</h2>
          <p className="mt-1 text-sm text-zinc-400">
            Map verified Kubernetes or OIDC principals to admitted platform people for provider authorization.
          </p>
        </div>
        {!restricted ? (
          <Button size="sm" disabled={blocked || !admittedMembers.length} onClick={() => openDialog()}>
            Bind principal
          </Button>
        ) : null}
      </div>
      {restricted ? (
        <p className="text-sm text-zinc-400">External principal bindings require platform administrator access.</p>
      ) : null}
      {loadError ? (
        <p role="alert" className="text-sm text-red-300">
          {loadError.message}{' '}
          <Button type="button" size="sm" variant="ghost" onClick={reload}>
            Retry
          </Button>
        </p>
      ) : null}
      {!restricted && !bindings && !loadError ? (
        <Skeleton aria-label="Loading principal bindings" className="h-24" />
      ) : null}
      {!restricted && bindings ? (
        <div className="overflow-x-auto rounded-lg border border-zinc-800">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Principal</TableHead>
                <TableHead>Person</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {bindings.map((binding) => (
                <TableRow key={`${binding.issuerNamespace}:${binding.principal}`}>
                  <TableCell className="break-all">
                    <p className="font-mono text-xs">{binding.principal}</p>
                    <p className="mt-1 text-xs text-zinc-400">{binding.issuerNamespace}</p>
                  </TableCell>
                  <TableCell>{personLabel(binding.humanId)}</TableCell>
                  <TableCell>{binding.enabled ? 'Enabled' : 'Disabled'}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={blocked}
                      aria-label={`Edit binding ${binding.issuerNamespace}:${binding.principal}`}
                      onClick={() => openDialog(binding)}
                    >
                      Edit
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {!bindings.length ? (
                <TableRow>
                  <TableCell colSpan={4} className="py-8 text-center text-zinc-400">
                    No external principal bindings configured.
                  </TableCell>
                </TableRow>
              ) : null}
            </TableBody>
          </Table>
        </div>
      ) : null}
      {!open ? <BindingMutationStatus mutation={mutation} /> : null}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!mutation.busy) {
            setOpen(next)
            if (!next) setEditing(undefined)
          }
        }}
      >
        <DialogContent className="tengri-theme font-geist max-h-[calc(100dvh-2rem)] overflow-y-auto border border-zinc-800 bg-zinc-950 text-zinc-100 sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editing ? 'Edit principal binding' : 'Bind external principal'}</DialogTitle>
            <DialogDescription>
              Associate a verified Kubernetes or OIDC principal with an admitted platform person. Fresh verification is
              required.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={submit} className="space-y-4">
            <Field>
              <FieldLabel htmlFor={`${id}-issuer`}>Issuer namespace</FieldLabel>
              <Controller
                name="issuerNamespace"
                control={form.control}
                render={({ field }) => (
                  <SettingsSelect
                    {...field}
                    id={`${id}-issuer`}
                    onValueChange={field.onChange}
                    disabled={blocked || Boolean(editing)}
                    options={[
                      { value: 'kubernetes', label: 'Kubernetes' },
                      { value: 'oidc', label: 'OIDC' },
                    ]}
                  />
                )}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-principal`}>External principal</FieldLabel>
              <Input
                id={`${id}-principal`}
                {...form.register('principal')}
                autoComplete="off"
                placeholder="oidc:username"
                className="text-base sm:text-sm"
                disabled={blocked || Boolean(editing)}
              />
              <FieldError errors={[form.formState.errors.principal]} />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-human`}>Platform person</FieldLabel>
              <Controller
                name="humanId"
                control={form.control}
                render={({ field }) => (
                  <SettingsSelect
                    {...field}
                    id={`${id}-human`}
                    onValueChange={field.onChange}
                    disabled={blocked}
                    options={admittedMembers.map((member) => ({
                      value: member.humanId,
                      label: member.displayName || `GitHub ${member.githubId}`,
                    }))}
                  />
                )}
              />
              <FieldError errors={[form.formState.errors.humanId]} />
            </Field>
            <Field>
              <label className="flex items-center gap-3 text-sm">
                <Controller
                  name="enabled"
                  control={form.control}
                  render={({ field }) => (
                    <Checkbox checked={field.value} onCheckedChange={field.onChange} disabled={blocked} />
                  )}
                />
                Binding enabled
              </label>
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-reason`}>Reason</FieldLabel>
              <Input
                id={`${id}-reason`}
                {...form.register('reason')}
                placeholder="Why is this binding needed?"
                className="text-base sm:text-sm"
                disabled={blocked}
              />
              <FieldError errors={[form.formState.errors.reason]} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={blocked}
                onClick={() => {
                  setOpen(false)
                  setEditing(undefined)
                }}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={blocked}>
                {mutation.busy ? 'Saving…' : 'Save binding'}
              </Button>
            </div>
            <BindingMutationStatus mutation={mutation} />
          </form>
        </DialogContent>
      </Dialog>
    </section>
  )
}
