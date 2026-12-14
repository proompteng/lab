export const user = {
  id: '424242',
  name: 'Ada Lovelace',
  email: 'ada@example.test',
  image: null,
}

export const readyAgent = {
  id: 'microvm-ada',
  displayName: 'Tengri',
  phase: 'ready',
  architecture: 'amd64',
  cpuMillis: 4_000,
  memoryMib: 8_192,
  workspaceGib: 32,
  uid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  runtimeEpoch: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  policyVersion: '1',
  power: { idleTimeoutMinutes: 60 },
  nodeName: 'ryzen',
  message: '',
  createdAt: '2026-08-26T12:00:00.000Z',
  readyAt: '2026-08-26T12:00:08.000Z',
  lastActivityAt: '2026-08-26T12:30:00.000Z',
  idleDeadline: '2026-08-26T13:30:00.000Z',
  conditions: [
    { type: 'Ready', status: 'True', reason: 'GuestReady', message: '', lastTransitionAt: '2026-08-26T12:00:08.000Z' },
  ],
}
