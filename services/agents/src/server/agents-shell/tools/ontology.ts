import { z } from 'zod'

import { createKubernetesClient, type KubernetesClient } from '../../kube-types'

const jobSpec = z.object({
  template: z.object({
    spec: z.object({
      volumes: z.array(z.object({ name: z.string(), configMap: z.object({ name: z.string() }).optional() })),
    }),
  }),
})
const publisher = z.object({
  metadata: z.object({ uid: z.string() }),
  spec: z.object({ jobTemplate: z.object({ spec: jobSpec }), suspend: z.boolean().optional() }),
})
const publications = z.object({
  items: z.array(
    z.object({
      metadata: z.object({
        ownerReferences: z.array(z.object({ uid: z.string(), controller: z.boolean().optional() })).optional(),
      }),
      spec: jobSpec,
      status: z.object({ completionTime: z.coerce.date().nullish() }).optional(),
    }),
  ),
})
const knowledge = z.object({
  dataSource: z.literal('agents-db-next'),
  ruleTag: z.literal('agents canonical rule'),
  rules: z.array(z.object({ name: z.string().max(120), description: z.string().max(4000) })).max(50),
  customAnalyses: z.array(z.object({ name: z.string().max(120) })).max(50),
})
const bundleName = (spec: z.infer<typeof jobSpec>) =>
  spec.template.spec.volumes.find((volume) => volume.name === 'knowledge')?.configMap?.name

export const ontologyKnowledge = async (
  kube: Pick<KubernetesClient, 'get' | 'list'> = createKubernetesClient(),
  fetcher: typeof fetch = fetch,
) => {
  const cron = publisher.parse(await kube.get('cronjob', 'auto-ontology-sync', 'agents'))
  const name = bundleName(cron.spec.jobTemplate.spec)
  if (!name || !/^agents-auto-ontology-knowledge-[a-z0-9]{10}$/.test(name))
    throw new Error('Missing versioned knowledge bundle')
  const config = z
    .object({ data: z.object({ 'agents-knowledge.json': z.string() }) })
    .parse(await kube.get('configmap', name, 'agents'))
  const bundle = knowledge.parse(JSON.parse(config.data['agents-knowledge.json']))
  const jobs = publications.parse(await kube.list('jobs.batch', 'agents', 'app.kubernetes.io/name=auto-ontology-sync'))
  const last = jobs.items
    .filter(
      (job) =>
        job.status?.completionTime &&
        job.metadata.ownerReferences?.some((owner) => owner.controller && owner.uid === cron.metadata.uid),
    )
    .sort((a, b) => Number(b.status?.completionTime) - Number(a.status?.completionTime))[0]
  const gatewayHealthy = await fetcher('http://agents-auto-ontology-mcp-gateway.agents.svc.cluster.local:8080/readyz', {
    signal: AbortSignal.timeout(3000),
    redirect: 'error',
  }).then(
    (response) => response.ok,
    () => false,
  )
  return {
    gatewayHealthy,
    syncSuspended: cron.spec.suspend ?? false,
    lastSuccessfulSync: last?.status?.completionTime?.toISOString() ?? null,
    currentBundleSynced: !!last && bundleName(last.spec) === name,
    reviewedBundle: name,
    rules: bundle.rules,
    analyses: bundle.customAnalyses.map((item) => item.name),
  }
}
