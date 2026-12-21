import { Schema } from 'effect'

import { createKubernetesClient, type KubernetesClient } from '../../kube-types'

const jobSpec = Schema.Struct({
  template: Schema.Struct({
    spec: Schema.Struct({
      volumes: Schema.Array(
        Schema.Struct({ name: Schema.String, configMap: Schema.optionalKey(Schema.Struct({ name: Schema.String })) }),
      ),
    }),
  }),
})
const publisher = Schema.Struct({
  metadata: Schema.Struct({ uid: Schema.String }),
  spec: Schema.Struct({ jobTemplate: Schema.Struct({ spec: jobSpec }), suspend: Schema.optionalKey(Schema.Boolean) }),
})
const publications = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      metadata: Schema.Struct({
        ownerReferences: Schema.optionalKey(
          Schema.Array(Schema.Struct({ uid: Schema.String, controller: Schema.optionalKey(Schema.Boolean) })),
        ),
      }),
      spec: jobSpec,
      status: Schema.optionalKey(
        Schema.Struct({
          completionTime: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.Date, Schema.DateFromString]))),
        }),
      ),
    }),
  ),
})
const shortName = Schema.String.pipe(Schema.check(Schema.isMaxLength(120)))
const knowledge = Schema.Struct({
  dataSource: Schema.Literal('agents-db-next'),
  ruleTag: Schema.Literal('agents canonical rule'),
  rules: Schema.Array(
    Schema.Struct({ name: shortName, description: Schema.String.pipe(Schema.check(Schema.isMaxLength(4000))) }),
  ).pipe(Schema.check(Schema.isMaxLength(50))),
  customAnalyses: Schema.Array(Schema.Struct({ name: shortName })).pipe(Schema.check(Schema.isMaxLength(50))),
})
const bundleName = (spec: typeof jobSpec.Type) =>
  spec.template.spec.volumes.find((volume) => volume.name === 'knowledge')?.configMap?.name

export const ontologyKnowledge = async (
  kube: Pick<KubernetesClient, 'get' | 'list'> = createKubernetesClient(),
  fetcher: typeof fetch = fetch,
) => {
  const cron = Schema.decodeUnknownSync(publisher)(await kube.get('cronjob', 'auto-ontology-sync', 'agents'))
  const name = bundleName(cron.spec.jobTemplate.spec)
  if (!name || !/^agents-auto-ontology-knowledge-[a-z0-9]{10}$/.test(name))
    throw new Error('Missing versioned knowledge bundle')
  const config = Schema.decodeUnknownSync(
    Schema.Struct({ data: Schema.Struct({ 'agents-knowledge.json': Schema.String }) }),
  )(await kube.get('configmap', name, 'agents'))
  const bundle = Schema.decodeUnknownSync(knowledge)(JSON.parse(config.data['agents-knowledge.json']))
  const jobs = Schema.decodeUnknownSync(publications)(
    await kube.list('jobs.batch', 'agents', 'app.kubernetes.io/name=auto-ontology-sync'),
  )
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
