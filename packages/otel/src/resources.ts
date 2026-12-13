export type ResourceAttributes = Record<string, string | number | boolean>

export const kubernetesPodAttributes = (pod: {
  namespace?: string
  name?: string
  uid?: string
}): ResourceAttributes => ({
  ...(pod.namespace ? { 'k8s.namespace.name': pod.namespace } : {}),
  ...(pod.name ? { 'k8s.pod.name': pod.name } : {}),
  ...(pod.uid ? { 'k8s.pod.uid': pod.uid } : {}),
})

export class Resource {
  readonly attributes: ResourceAttributes

  constructor(attributes: ResourceAttributes = {}) {
    this.attributes = { ...attributes }
  }

  static default(): Resource {
    return new Resource({})
  }

  merge(other: Resource): Resource {
    return new Resource({ ...this.attributes, ...other.attributes })
  }
}
