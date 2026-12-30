const normalizeOptionalText = (value: string | undefined): string | null => {
  if (!value) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export const buildAuthenticatedGitArgs = (args: string[]): string[] => {
  const token = normalizeOptionalText(process.env.GITHUB_TOKEN) ?? normalizeOptionalText(process.env.GH_TOKEN)
  if (!token) return args
  const credentials = Buffer.from(`x-access-token:${token}`).toString('base64')
  return ['-c', `http.extraheader=Authorization: Basic ${credentials}`, ...args]
}

export const runGitFetchWithPublicFallback = async <T extends { exitCode: number | null }>(
  fetchArgs: string[],
  runGit: (args: string[], allowFailure?: boolean) => Promise<T>,
): Promise<T> => {
  const authenticatedArgs = buildAuthenticatedGitArgs(fetchArgs)
  if (authenticatedArgs.length > fetchArgs.length) {
    const authenticatedResult = await runGit(authenticatedArgs, true)
    if (authenticatedResult.exitCode === 0) return authenticatedResult
  }
  return runGit(fetchArgs)
}
