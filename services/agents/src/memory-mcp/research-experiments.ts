import { z } from 'zod'

const pgText = z.string().refine((value) => !value.includes('\0') && value.isWellFormed())
const nonEmptyText = pgText.trim().min(1)
const probability = z.number().min(0).max(1).nullable()
const correlation = z.number().min(-1).max(1).nullable()
const hex = (length: number) =>
  z
    .string()
    .length(length)
    .regex(/^[a-fA-F0-9]+$/)
    .toLowerCase()
const costKey = pgText.regex(/\S/)
const costTier = z
  .record(costKey, z.union([z.number(), pgText, z.null()]))
  .refine((metrics) => Object.keys(metrics).length > 0)
  .meta({ minProperties: 1 })

const measured = (metrics: Record<string, unknown>) =>
  Object.values(metrics).some((metric) => typeof metric === 'number')
const developmentEvidence = z.object({
  evidence_scope: z.literal('development'),
  dev_metrics: costTier.refine(measured),
  failure_modes: z.array(nonEmptyText).min(1),
})

export const structuredResearchNotes = (notes: string | null | undefined): Record<string, unknown> | undefined => {
  if (!notes?.startsWith('{')) return undefined
  try {
    return JSON.parse(notes)
  } catch {
    return undefined
  }
}

// Match the Python ExperimentRecord, with a full commit SHA and the optional S3 reference from its store adapter.
const experimentFields = {
  experiment_id: nonEmptyText.max(64).refine((value) => Buffer.byteLength(value) <= 64),
  date: z.iso.date().refine((value) => !value.startsWith('0000-')),
  git_commit: hex(40),
  hypothesis: nonEmptyText,
  universe: z.array(nonEmptyText).min(1),
  compute_target: nonEmptyText,
  dev_cpcv_pbo: probability,
  dev_dsr: probability,
  corr_vs_b0: correlation,
  corr_vs_macro_v3: correlation,
  verdict: z.enum(['PROMOTED', 'NO_PROMOTION']),
  holdout_cost_surface: z
    .record(costKey, costTier)
    .describe(
      'Measured holdout metrics by cost tier. Use {} only for a development-only NO_PROMOTION with structured notes.',
    ),
  artifact_s3_uri: pgText
    .trim()
    .regex(/^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\/[^\s?#]+$/)
    .optional(),
  artifact_sha256: hex(64),
  notes: nonEmptyText
    .nullish()
    .describe(
      'For an empty holdout, supply JSON text with evidence_scope "development", dev_metrics including a finite number, and nonempty failure_modes.',
    ),
}

export const researchExperimentSchema = z.strictObject(experimentFields).refine((record) => {
  const evidence = structuredResearchNotes(record.notes)
  const tiers = Object.values(record.holdout_cost_surface)
  if (tiers.length === 0) return record.verdict === 'NO_PROMOTION' && developmentEvidence.safeParse(evidence).success
  if (evidence?.evidence_scope === 'development') return false
  return record.verdict !== 'PROMOTED' || tiers.some(measured)
})

type ResearchExperiment = z.output<typeof researchExperimentSchema>
export type ResearchExperimentUpsert = (record: ResearchExperiment) => Promise<void>

export const createResearchExperimentUpsert =
  (query: (text: string, values: unknown[]) => Promise<unknown>): ResearchExperimentUpsert =>
  async (record) => {
    await query(
      `SELECT public.upsert_research_experiment(
        $1::text, $2::date, $3::text, $4::text[], $5::text,
        $6::double precision, $7::double precision, $8::double precision, $9::double precision,
        $10::text, $11::jsonb, $12::text, $13::text, $14::text, $15::text
      )`,
      [
        record.experiment_id,
        record.date,
        record.hypothesis,
        record.universe,
        record.compute_target,
        record.dev_cpcv_pbo,
        record.dev_dsr,
        record.corr_vs_b0,
        record.corr_vs_macro_v3,
        record.verdict,
        JSON.stringify(record.holdout_cost_surface),
        record.artifact_s3_uri ?? null,
        record.artifact_sha256,
        record.git_commit,
        record.notes ?? null,
      ],
    )
  }
