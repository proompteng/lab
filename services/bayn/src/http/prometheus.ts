export type PrometheusMetricType = 'gauge' | 'counter'

export type PrometheusMetricValue = number | string

export interface PrometheusLabeledSample {
  readonly labels: Readonly<Record<string, string>>
  readonly value: PrometheusMetricValue
}

export type PrometheusMetricDescriptor =
  | {
      readonly kind: 'scalar'
      readonly name: string
      readonly help: string
      readonly type: PrometheusMetricType
      readonly value: PrometheusMetricValue
    }
  | {
      readonly kind: 'labeled'
      readonly name: string
      readonly help: string
      readonly type: PrometheusMetricType
      readonly samples: readonly PrometheusLabeledSample[]
    }

export const prometheusLabel = (value: string): string =>
  value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('"', '\\"')

export const prometheusNumber = (value: number): string => (Number.isFinite(value) ? String(value) : '0')

export const microsToPrometheusDollars = (micros: string): string => {
  const value = BigInt(micros)
  const absolute = value < 0n ? -value : value
  const whole = absolute / 1_000_000n
  const fraction = (absolute % 1_000_000n).toString().padStart(6, '0')
  return `${value < 0n ? '-' : ''}${whole}.${fraction}`
}

export const epochSeconds = (instant: string | null | undefined): number =>
  instant === null || instant === undefined ? 0 : Date.parse(instant) / 1_000

export const gauge = (name: string, help: string, value: PrometheusMetricValue): PrometheusMetricDescriptor => ({
  kind: 'scalar',
  name,
  help,
  type: 'gauge',
  value,
})

export const counter = (name: string, help: string, value: PrometheusMetricValue): PrometheusMetricDescriptor => ({
  kind: 'scalar',
  name,
  help,
  type: 'counter',
  value,
})

export const booleanGauge = (name: string, help: string, value: boolean | null): PrometheusMetricDescriptor =>
  gauge(name, help, value === true ? 1 : 0)

export const secondsGauge = (name: string, help: string, millis: number): PrometheusMetricDescriptor =>
  gauge(name, help, prometheusNumber(millis / 1_000))

export const optionalSecondsGauge = (
  name: string,
  help: string,
  millis: number | null | undefined,
): readonly PrometheusMetricDescriptor[] =>
  millis === null || millis === undefined ? [] : [secondsGauge(name, help, millis)]

export const timestampGauge = (
  name: string,
  help: string,
  instant: string | null | undefined,
): PrometheusMetricDescriptor => gauge(name, help, prometheusNumber(epochSeconds(instant)))

export const optionalTimestampGauge = (
  name: string,
  help: string,
  instant: string | null | undefined,
): readonly PrometheusMetricDescriptor[] =>
  instant === null || instant === undefined ? [] : [timestampGauge(name, help, instant)]

export const microsDollarsGauge = (name: string, help: string, micros: string): PrometheusMetricDescriptor =>
  gauge(name, help, microsToPrometheusDollars(micros))

export const optionalMicrosDollarsGauge = (
  name: string,
  help: string,
  micros: string | null | undefined,
): readonly PrometheusMetricDescriptor[] =>
  micros === null || micros === undefined ? [] : [microsDollarsGauge(name, help, micros)]

export const labeledGauge = (
  name: string,
  help: string,
  samples: readonly PrometheusLabeledSample[],
): PrometheusMetricDescriptor => ({
  kind: 'labeled',
  name,
  help,
  type: 'gauge',
  samples,
})

export const infoGauge = (
  name: string,
  help: string,
  labels: Readonly<Record<string, string>>,
): PrometheusMetricDescriptor => labeledGauge(name, help, [{ labels, value: 1 }])

export const oneHotGauge = <T extends string>(
  name: string,
  help: string,
  labelName: string,
  candidates: readonly T[],
  isActive: (candidate: T) => boolean,
  toLabel: (candidate: T) => string = (candidate) => candidate,
): PrometheusMetricDescriptor =>
  labeledGauge(
    name,
    help,
    candidates.map((candidate) => ({
      labels: { [labelName]: toLabel(candidate) },
      value: isActive(candidate) ? 1 : 0,
    })),
  )

const formatLabels = (labels: Readonly<Record<string, string>>): string =>
  Object.entries(labels)
    .map(([key, value]) => `${key}="${prometheusLabel(value)}"`)
    .join(',')

export const formatPrometheusDescriptors = (descriptors: readonly PrometheusMetricDescriptor[]): string => {
  const lines: string[] = []
  for (const descriptor of descriptors) {
    lines.push(`# HELP ${descriptor.name} ${descriptor.help}`)
    lines.push(`# TYPE ${descriptor.name} ${descriptor.type}`)
    if (descriptor.kind === 'scalar') {
      lines.push(`${descriptor.name} ${descriptor.value}`)
    } else {
      for (const sample of descriptor.samples) {
        lines.push(`${descriptor.name}{${formatLabels(sample.labels)}} ${sample.value}`)
      }
    }
  }
  return `${lines.join('\n')}\n`
}
