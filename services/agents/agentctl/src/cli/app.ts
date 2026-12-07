import { Command } from 'effect/cli'
import * as Effect from 'effect/Effect'
import { getVersion } from '../runtime'
import { makeAuthCommand } from './commands/auth'
import {
  makeCompletionCommand,
  makeConfigCommand,
  makeDiagnoseCommand,
  makeExamplesCommand,
  makeFleetCommand,
  makeHelpCommand,
  makeQuickstartCommand,
  makeStatusCommand,
  makeVersionCommand,
} from './commands/core'
import { makeCreateCommand } from './commands/create'
import { makeInitCommand } from './commands/init'
import { makeRunCommand } from './commands/run'
import { makeInspectCommand, makeSteerCommand } from './commands/steering'
import { makeSwarmCommand } from './commands/swarm'
import {
  makeApplyCommand,
  makeDeleteCommand,
  makeDescribeCommand,
  makeExplainCommand,
  makeGetCommand,
  makeListCommand,
  makeWatchCommand,
} from './commands/verbs'
import { globalOptions } from './global-flags'
import { renderShortHelp } from './help'

export const makeApp = () => {
  const getRoot = (): Command.Command.Any => root
  const help = makeHelpCommand()
  const examples = makeExamplesCommand()
  const quickstart = makeQuickstartCommand()
  const version = makeVersionCommand()
  const config = makeConfigCommand()
  const completion = makeCompletionCommand(getRoot)
  const auth = makeAuthCommand()
  const create = makeCreateCommand()
  const init = makeInitCommand()
  const status = makeStatusCommand()
  const diagnose = makeDiagnoseCommand()
  const get = makeGetCommand()
  const describe = makeDescribeCommand()
  const list = makeListCommand()
  const watch = makeWatchCommand()
  const apply = makeApplyCommand()
  const del = makeDeleteCommand()
  const explain = makeExplainCommand()
  const run = makeRunCommand()

  const root = Command.make('agentctl', {}, () =>
    Effect.sync(() => {
      console.log(renderShortHelp(getVersion()))
    }),
  ).pipe(
    Command.withGlobalFlags(globalOptions),
    Command.withDescription('Operate Agents resources and AgentRuns from Kubernetes or gRPC.'),
    Command.withSubcommands([
      help,
      examples,
      quickstart,
      version,
      auth,
      config,
      completion,
      status,
      diagnose,
      makeFleetCommand(),
      get,
      describe,
      list,
      watch,
      apply,
      del,
      explain,
      create,
      init,
      run,
      makeInspectCommand(),
      makeSteerCommand(),
      makeSwarmCommand(),
    ]),
  )

  return root
}
