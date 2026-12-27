import { connectMcpGateway } from './mcp-gateway'

const gateway = new URL('http://agents-auto-ontology-mcp-gateway.agents.svc.cluster.local:8080/mcp')

export const connectAutoOntology = (tokenPath: string, url = gateway) =>
  connectMcpGateway({ name: 'auto_ontology', tokenPath, url })
