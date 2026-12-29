import { jevProtocolDescriptor, type JevProtocolDescriptor } from './protocol-registry'

/**
 * Restricts rolling Xenon policy promotions strictly to exact V60 PAPER (`sandboxOnly`)
 * protocol descriptors that enable the Xenon Jev System-1 filter.
 * Never applies to v59, v58, future protocols, or any non-sandbox LIVE protocol.
 */
export const isV60PaperXenonDescriptor = (
  descriptor:
    | {
        readonly schemaVersion: string
        readonly sandboxOnly: boolean
        readonly capabilities: Pick<JevProtocolDescriptor['capabilities'], 'xenon' | 'xenonJevSystemOneFilter'>
      }
    | undefined,
): boolean =>
  descriptor !== undefined &&
  descriptor.schemaVersion === 'bayn.jev.protocol.v60' &&
  descriptor.sandboxOnly === true &&
  descriptor.capabilities.xenon === true &&
  descriptor.capabilities.xenonJevSystemOneFilter === true

export const isV60PaperXenonProtocol = (protocol: { readonly schemaVersion: string } | undefined): boolean => {
  if (protocol === undefined) return false
  return isV60PaperXenonDescriptor(jevProtocolDescriptor(protocol))
}

/**
 * Matches exact registered sandbox-only V60-lineage Xenon PAPER descriptors (v60 or v61).
 * Keeps `isV60PaperXenonDescriptor` / `isV60PaperXenonProtocol` strictly scoped to v60.
 */
export const isXenonV60LineagePaperDescriptor = (
  descriptor:
    | {
        readonly schemaVersion: string
        readonly sandboxOnly: boolean
        readonly capabilities: Pick<JevProtocolDescriptor['capabilities'], 'xenon' | 'xenonJevSystemOneFilter'>
      }
    | undefined,
): boolean =>
  descriptor !== undefined &&
  (descriptor.schemaVersion === 'bayn.jev.protocol.v60' || descriptor.schemaVersion === 'bayn.jev.protocol.v61') &&
  descriptor.sandboxOnly === true &&
  descriptor.capabilities.xenon === true &&
  descriptor.capabilities.xenonJevSystemOneFilter === true

export const isXenonV60LineagePaperProtocol = (protocol: { readonly schemaVersion: string } | undefined): boolean => {
  if (protocol === undefined) return false
  return isXenonV60LineagePaperDescriptor(jevProtocolDescriptor(protocol))
}
