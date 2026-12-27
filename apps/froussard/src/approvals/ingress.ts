import { Schema } from 'effect'
import { logger } from '@/logger'
import {
  ApprovalCommandSchema,
  approvalObjectKey,
  approvalServiceName,
  approvalSignaturePayload,
  riskServiceName,
  riskSignaturePayload,
  type ApprovalCommand,
} from './contracts'

const ReceiptSchema = Schema.Struct({
  invocationId: Schema.String.check(Schema.isMinLength(1)),
  status: Schema.Literals(['Accepted', 'PreviouslyAccepted']),
})

interface Delivery {
  command: ApprovalCommand
  ingressOrigin: string
  sign: (text: string) => Promise<string>
  fetchImplementation?: (input: URL, init: RequestInit) => Promise<Response>
}

export const enqueueApproval = (options: Delivery) =>
  enqueue(options, approvalServiceName, 'approve', approvalSignaturePayload)
export const enqueueRiskReview = (options: Delivery) =>
  enqueue(options, riskServiceName, 'assess', riskSignaturePayload)

const enqueue = async (
  options: Delivery,
  service: string,
  handler: string,
  payload: (command: ApprovalCommand) => string,
): Promise<void> => {
  const command = Schema.decodeUnknownSync(ApprovalCommandSchema, { onExcessProperty: 'error' })(options.command)
  const origin = new URL(options.ingressOrigin)
  if (
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    origin.pathname !== '/'
  )
    throw new Error('Restate ingress must be an HTTP origin without credentials or a path')
  const response = await (options.fetchImplementation ?? fetch)(
    new URL(`/${service}/${encodeURIComponent(approvalObjectKey(command))}/${handler}/send`, origin),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': command.deliveryId },
      body: JSON.stringify({ ...command, signature: await options.sign(payload(command)) }),
      signal: AbortSignal.timeout(10_000),
    },
  )
  if (response.status !== 202) throw new Error(`Restate rejected ${handler} delivery with HTTP ${response.status}`)
  const receipt = Schema.decodeUnknownSync(ReceiptSchema)(await response.json())
  logger.info(
    {
      repository: command.repositoryFullName,
      pullNumber: command.pullNumber,
      deliveryId: command.deliveryId,
      invocationId: receipt.invocationId,
    },
    handler === 'approve' ? 'ready approval durably enqueued' : 'risk review durably enqueued',
  )
}
