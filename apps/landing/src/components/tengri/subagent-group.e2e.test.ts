import { expect, test } from '@playwright/test'
import { agentMessage, codexEvent, codexHistory, codexParams, completedTurn } from './codex.fixture'
import { composerInput, desktopWindow, emitCodexEvent, mockTengri } from './tengri-desktop.fixture'

test('restores named subagents outside command output and updates a live wait in place', async ({ page }) => {
  const start = {
    type: 'subAgentActivity',
    id: 'start',
    kind: 'started',
    agentPath: '/root/layout',
    agentThreadId: 'child-1',
  }
  const task = {
    type: 'collabAgentToolCall',
    id: 'task',
    tool: 'spawnAgent',
    status: 'completed',
    receiverThreadIds: ['child-1'],
    prompt: 'Check the desktop on a small display',
  }
  await mockTengri(page, {
    savedThread: 'thread-1',
    resumeThreadRawJson: codexHistory([
      completedTurn('turn-1', [
        { id: 'command', type: 'commandExecution', command: 'bun test' },
        task,
        start,
        agentMessage('after', 'Review in progress.'),
      ]),
    ]),
  })
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  await expect(composerInput(win)).toBeVisible()
  await expect(win.getByRole('button', { name: 'Ran commands' })).toHaveAttribute('aria-expanded', 'false')
  const first = win.getByRole('button', { name: /Subagent · layout.*Started/ })
  await first.focus()
  await page.keyboard.press('Space')
  await expect(win.getByText(task.prompt)).toBeVisible()
  await expect(win.getByText(/child-1/)).toHaveCount(0)
  const item = { type: 'collabAgentToolCall', id: 'wait', tool: 'wait', receiverThreadIds: ['child-1'] }
  const send = (done: boolean, sequence: number) =>
    emitCodexEvent(
      page,
      codexEvent({
        sequence,
        threadId: 'thread-1',
        turnId: 'turn-2',
        itemId: 'wait',
        method: done ? 'item/completed' : 'item/started',
        kind: done ? 'tool-output' : 'tool-call',
        rawJson: codexParams({
          item: {
            ...item,
            status: done ? 'completed' : 'inProgress',
            agentsStates: {
              'child-1': done
                ? { status: 'completed', message: 'Ready at 365 px. <b>Results</b>' }
                : { status: 'running' },
            },
          },
        }),
      }),
    )
  await send(false, 51)
  const live = win.getByRole('button', { name: /Subagent · layout.*In progress/ })
  await live.click()
  await expect(win.getByText('Running', { exact: true })).toBeVisible()
  await send(true, 52)
  await expect(win.getByText('Ready at 365 px. <b>Results</b>')).toBeVisible()
  await send(false, 53)
  await expect(win.getByRole('button', { name: /Subagent · layout.*Completed/ })).toHaveAttribute(
    'aria-expanded',
    'true',
  )
  await expect(win.getByText('Wait for results')).toHaveCount(1)
  await expect(win.getByText('Running', { exact: true })).toHaveCount(0)
  await win
    .getByRole('button', { name: /Subagent · layout.*Completed/ })
    .locator('..')
    .getByText('Activity', { exact: true })
    .click()
  await expect(win.getByText('Wait for results')).toBeVisible()
  await expect(first).toHaveAttribute('aria-expanded', 'true')
})

test('keeps one row for each subagent when a result is repeated and a sibling is still running', async ({ page }) => {
  const start = {
    type: 'subAgentActivity',
    id: 'start',
    kind: 'started',
    agentPath: '/root/style',
    agentThreadId: 'child-1',
  }
  const item = {
    type: 'collabAgentToolCall',
    tool: 'wait',
    status: 'completed',
    receiverThreadIds: ['child-1', 'child-2'],
    agentsStates: { 'child-1': { status: 'completed', message: 'Looks clear.' }, 'child-2': { status: 'running' } },
  }
  await mockTengri(page, {
    savedThread: 'thread-1',
    resumeThreadRawJson: codexHistory([
      completedTurn('turn-1', [start, { ...item, id: 'first' }, { ...item, id: 'second' }]),
    ]),
  })
  await page.goto('/')
  const win = desktopWindow(page, 'Tengri')
  await expect(composerInput(win)).toBeVisible()
  const group = win.getByRole('button', { name: /2 subagents · style, Agent 2.*Running/ })
  await group.click()
  const agents = win.getByRole('list', { name: 'Subagent activity' })
  await expect(agents.getByRole('listitem')).toHaveCount(2)
  await expect(agents.getByText('Looks clear.')).toHaveCount(1)
  await expect(win.getByText(/child-[12]/)).toHaveCount(0)
})
