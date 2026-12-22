import { setup } from 'xstate'

export const valkeyConnectionCacheMachine = setup({
  types: {
    events: {} as
      | { readonly type: 'CONNECT_REQUESTED' }
      | { readonly type: 'CONNECTED' }
      | { readonly type: 'COMMAND_STARTED' }
      | { readonly type: 'WAIT_REPLICA_ACK' }
      | { readonly type: 'COMMAND_SUCCEEDED' }
      | { readonly type: 'REPLICA_ACK_TIMEOUT_IDLE_WIRE' }
      | { readonly type: 'TRANSPORT_OR_WIRE_BROKEN' }
      | { readonly type: 'SOCKET_DESTROYED' },
  },
}).createMachine({
  id: 'bayn.valkeyConnectionCache',
  initial: 'Disconnected',
  states: {
    Disconnected: {
      on: {
        CONNECT_REQUESTED: { target: 'Connecting' },
      },
    },
    Connecting: {
      on: {
        CONNECTED: { target: 'Ready' },
        TRANSPORT_OR_WIRE_BROKEN: { target: 'DegradedSocket' },
      },
    },
    Ready: {
      on: {
        COMMAND_STARTED: { target: 'ExecutingCommand' },
        TRANSPORT_OR_WIRE_BROKEN: { target: 'DegradedSocket' },
      },
    },
    ExecutingCommand: {
      on: {
        WAIT_REPLICA_ACK: { target: 'AwaitingReplicaAck' },
        COMMAND_SUCCEEDED: { target: 'Ready' },
        TRANSPORT_OR_WIRE_BROKEN: { target: 'DegradedSocket' },
      },
    },
    AwaitingReplicaAck: {
      on: {
        COMMAND_SUCCEEDED: { target: 'Ready' },
        // Replica lag without an aborted in-flight socket command keeps the healthy socket + tracking alive.
        REPLICA_ACK_TIMEOUT_IDLE_WIRE: { target: 'Ready' },
        TRANSPORT_OR_WIRE_BROKEN: { target: 'DegradedSocket' },
      },
    },
    DegradedSocket: {
      on: {
        SOCKET_DESTROYED: { target: 'Disconnected' },
      },
    },
  },
})
