import { jevProtocolDescriptor, type JevProtocolDescriptor } from './protocol-registry'

/**
 * Restricts exact V60 PAPER (`sandboxOnly`) protocol descriptors that enable the Xenon Jev System-1 filter.
 * Never applies to v59, v58, v61, or any non-sandbox LIVE protocol.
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
 * Matches V60 and V61 PAPER (`sandboxOnly`) Xenon System-1 descriptors sharing V60 order-flow,
 * basket, rolling conviction, and triple-risk sizing semantics.
 */
export const isPaperXenonV60OrNewerDescriptor = (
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

export const isPaperXenonV60OrNewerProtocol = (protocol: { readonly schemaVersion: string } | undefined): boolean => {
  if (protocol === undefined) return false
  return isPaperXenonV60OrNewerDescriptor(jevProtocolDescriptor(protocol))
}
