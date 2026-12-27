import { expect, test } from 'bun:test'

import { loadProductionFiles, productionPaths, validateProductionContent } from './validate-production'

test('accepts the committed Hermes production surfaces', async () => {
  expect(validateProductionContent(await loadProductionFiles())).toEqual([])
})

test('rejects redirecting the Hermes mirror destination', async () => {
  const files = await loadProductionFiles()
  const reference = 'TARGET_REF: registry.ide-newton.ts.net/lab/hermes-agent:v1.0.6-amd64'
  files.mirrorWorkflow = files.mirrorWorkflow.replace(
    reference,
    reference.replace('lab/hermes-agent', 'lab/wrong-agent'),
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.mirrorWorkflow}: missing production invariant ${JSON.stringify(reference)}`,
  )
})

test('rejects a source-index digest that disagrees with the reviewed Hermes release', async () => {
  const files = await loadProductionFiles()
  const assignment = 'SOURCE_INDEX_DIGEST: sha256:31757ca295c4f050a47c2712bf9f2dcb5bc5d0ce3478c9709aa730d81388638b'
  files.mirrorWorkflow = files.mirrorWorkflow.replace(assignment, `SOURCE_INDEX_DIGEST: sha256:${'0'.repeat(64)}`)

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.mirrorWorkflow}: missing production invariant ${JSON.stringify(assignment)}`,
  )
})

test('rejects Kubernetes write verbs in the Hermes ClusterRole', async () => {
  const files = await loadProductionFiles()
  files.rbac = files.rbac.replace('verbs: [get, list, watch]', 'verbs: [get, list, watch, create]')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.rbac}: every RBAC rule must contain only get, list, and watch`,
  )
})

test('rejects Kubernetes Secret access in the Hermes ClusterRole', async () => {
  const files = await loadProductionFiles()
  files.rbac = files.rbac.replace('      - services\n', '      - services\n      - secrets\n')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.rbac}: contains forbidden production term "      - secrets"`,
  )
})

test('rejects disabling the gateway service-account token', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    '      automountServiceAccountToken: true',
    '      automountServiceAccountToken: false',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: missing production invariant "automountServiceAccountToken: true"`,
  )
})

test('rejects a mutable kubectl image volume', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    /registry\.k8s\.io\/kubectl@sha256:[a-f0-9]+/,
    'registry.k8s.io/kubectl:latest',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: kubectl must use exactly one immutable Kubernetes 1.35 OCI volume`,
  )
})

test('rejects a mutable Hermes toolchain image volume', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    /registry\.ide-newton\.ts\.net\/lab\/hermes-toolchain@sha256:[a-f0-9]+/,
    'registry.ide-newton.ts.net/lab/hermes-toolchain:latest',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: Lab tools must use exactly one immutable Hermes toolchain OCI volume`,
  )
})

test('derives the Hermes toolchain reference from the StatefulSet manifest', async () => {
  const files = await loadProductionFiles()
  const currentReference = files.statefulSet.match(
    /(?<=reference: )registry\.ide-newton\.ts\.net\/lab\/hermes-toolchain@sha256:[a-f0-9]{64}/,
  )?.[0]
  expect(currentReference).toBeDefined()

  files.statefulSet = files.statefulSet.replace(
    currentReference!,
    currentReference!.replace(/[a-f0-9]{64}$/, 'f'.repeat(64)),
  )

  expect(validateProductionContent(files)).toEqual([])
})

test('rejects a concrete Hermes toolchain digest in release documentation', async () => {
  const files = await loadProductionFiles()
  files.readme = files.readme.replace(
    'Kargo-managed StatefulSet reference',
    `Kargo-managed StatefulSet reference registry.ide-newton.ts.net/lab/hermes-toolchain@sha256:${'a'.repeat(64)}`,
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.readme}: contains forbidden production pattern "a concrete Hermes toolchain digest"`,
  )
})

test('rejects omitting the Hermes toolchain bin mount from one container', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    '              mountPath: /opt/lab-toolchain/bin\n              subPath: bin',
    '              mountPath: /opt/lab-toolchain-disabled/bin\n              subPath: bin',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: init, gateway, and dashboard must mount the immutable toolchain bin facade read-only`,
  )
})

test('rejects omitting the Hermes toolchain closure mount from one container', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    '              mountPath: /nix/store\n              subPath: nix/store',
    '              mountPath: /nix/store-disabled\n              subPath: nix/store',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: init, gateway, and dashboard must mount the immutable Nix closure read-only`,
  )
})

test('rejects a container without the immutable native web SDK path', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace('name: PYTHONPATH', 'name: DISABLED_PYTHONPATH')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: missing production invariant "name: PYTHONPATH\\n              value: /opt/lab-toolchain/python"`,
  )
})

test('rejects a container without the native web SDK mount', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    'mountPath: /opt/lab-toolchain/python',
    'mountPath: /opt/disabled-python',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: missing production invariant "name: lab-toolchain-image\\n              mountPath: /opt/lab-toolchain/python\\n              subPath: python\\n              readOnly: true"`,
  )
})

test('rejects omitting the native web SDK from the immutable toolchain image', async () => {
  const files = await loadProductionFiles()
  files.toolchainImage = files.toolchainImage.replace('    pythonDependencies\n', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.toolchainImage}: missing production invariant "    pythonDependencies\\n"`,
  )
})

test('rejects bootstrap without the native web SDK import check', async () => {
  const files = await loadProductionFiles()
  files.bootstrap = files.bootstrap.replace('import exa_py; ', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.bootstrap}: missing production invariant "import exa_py; import importlib.metadata as m; print(m.version(\\"exa-py\\"))"`,
  )
})

test('rejects bootstrap without exact Hermes toolchain version checks', async () => {
  const files = await loadProductionFiles()
  files.bootstrap = files.bootstrap.replace(
    'check_tool_version node v24.11.1 "$toolchain_bin/node" --version',
    '"$toolchain_bin/node" --version',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.bootstrap}: missing production invariant "check_tool_version node v24.11.1 \\"$toolchain_bin/node\\" --version"`,
  )
})

test('rejects expanding the curated Hermes toolchain package set', async () => {
  const files = await loadProductionFiles()
  files.toolchainImage = files.toolchainImage.replace('    pkgs.jq\n', '    pkgs.jq\n    pkgs.docker-client\n')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.toolchainImage}: contains forbidden production term "    pkgs.docker-client\\n"`,
  )
})

test('rejects a gateway working directory above the lab checkout', async () => {
  const files = await loadProductionFiles()
  files.config = files.config.replace('  cwd: /opt/data/workspace/tuslagch/lab', '  cwd: /opt/data/workspace/tuslagch')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: missing production invariant "terminal:\\n  backend: local\\n  cwd: /opt/data/workspace/tuslagch/lab"`,
  )
})

test('rejects exposing code execution outside the approved terminal path', async () => {
  const files = await loadProductionFiles()
  const invariant = 'disabled_toolsets: [delegation, cronjob, code_execution, kanban]'
  files.config = files.config.replace(invariant, 'disabled_toolsets: [delegation, cronjob, kanban]')
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: missing production invariant ${JSON.stringify(invariant)}`,
  )
})

test('rejects a gateway container started outside the lab checkout', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    '          workingDir: /opt/data/workspace/tuslagch/lab',
    '          workingDir: /opt/hermes',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: missing production invariant "workingDir: /opt/data/workspace/tuslagch/lab"`,
  )
})

test('rejects restoring the blanket kubectl command deny', async () => {
  const files = await loadProductionFiles()
  files.config = files.config.replace('  deny:\n', '  deny:\n    - "*kubectl*"\n')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: contains forbidden production term "    - \\"*kubectl*\\""`,
  )
})

test('rejects omitting the translated Kubernetes API endpoints', async () => {
  const files = await loadProductionFiles()
  files.networkPolicy = files.networkPolicy.replace('            cidr: 100.100.244.141/32\n', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.networkPolicy}: missing production invariant "cidr: 100.100.244.141/32"`,
  )
})

test('rejects omitting the private Hermes Tailscale Ingress from the rendered application', async () => {
  const files = await loadProductionFiles()
  files.kustomization = files.kustomization.replace('  - tailscale-ingress.yaml\n', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.kustomization}: missing production invariant "- tailscale-ingress.yaml"`,
  )
})

test('rejects changing the Hermes Tailscale TLS or routing hostname', async () => {
  const files = await loadProductionFiles()
  files.tailscaleIngress = files.tailscaleIngress.replaceAll('hermes.ide-newton.ts.net', 'hermes-public.example.com')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.tailscaleIngress}: TLS and routing must use only the Hermes MagicDNS hostname`,
  )
})

test.each(['/', '/v1', '/health'])('rejects routing %s to another backend', async (path) => {
  const files = await loadProductionFiles()
  const port = path === '/' ? 'dashboard' : 'api'
  const route = `path: ${path}\n            pathType: Prefix\n            backend:\n              service:\n                name: hermes\n                port:\n                  name: ${port}`
  files.tailscaleIngress = files.tailscaleIngress.replace(route, route.replace('name: hermes', 'name: other'))
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.tailscaleIngress}: missing production invariant ${JSON.stringify(route)}`,
  )
})

test('rejects enabling public Funnel access for Hermes', async () => {
  const files = await loadProductionFiles()
  files.tailscaleIngress = files.tailscaleIngress.replace(
    '    tailscale.com/tags: tag:k8s',
    '    tailscale.com/funnel: "true"',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.tailscaleIngress}: contains forbidden production term "tailscale.com/funnel"`,
  )
})

test('rejects widening Hermes ingress beyond its exact Tailscale proxy', async () => {
  const files = await loadProductionFiles()
  files.networkPolicy = files.networkPolicy.replace(
    '        - namespaceSelector:\n            matchLabels:\n              kubernetes.io/metadata.name: tailscale',
    '        - namespaceSelector: {}\n        - namespaceSelector:\n            matchLabels:\n              kubernetes.io/metadata.name: tailscale',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.networkPolicy}: contains forbidden production term "        - namespaceSelector: {}"`,
  )
})

test('rejects a tailnet isolation check that depends on cluster DNS', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace('--resolve "${service_host}:8642:${HERMES_SERVICE_IP}"', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "--resolve \\"\${service_host}:8642:\${HERMES_SERVICE_IP}\\""`,
  )
})

test('rejects treating arbitrary tailnet probe failures as policy denial', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace('if [ "$curl_status" -ne 28 ]; then', 'if [ "$curl_status" -eq 0 ]; then')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "if [ \\"$curl_status\\" -ne 28 ]; then"`,
  )
})

test('rejects restoring a domain-only Squid egress allowlist', async () => {
  const files = await loadProductionFiles()
  files.squidConfig = files.squidConfig.replace(
    'http_access allow CONNECT\n',
    'http_access allow CONNECT allowed_github\n',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.squidConfig}: contains forbidden production term "http_access allow CONNECT allowed_"`,
  )
})

test('rejects allowing public HTTPS before private destinations are denied', async () => {
  const files = await loadProductionFiles()
  files.squidConfig = files.squidConfig.replace(
    'http_access deny blocked_private_v4\nhttp_access deny blocked_private_v6\nhttp_access allow CONNECT\n',
    'http_access allow CONNECT\nhttp_access deny blocked_private_v4\nhttp_access deny blocked_private_v6\n',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.squidConfig}: Squid must deny non-HTTPS and private destinations before allowing public HTTPS`,
  )
})

test('rejects persisting a service-account token in the kubeconfig', async () => {
  const files = await loadProductionFiles()
  files.bootstrap = files.bootstrap.replace(
    '      tokenFile: /var/run/secrets/kubernetes.io/serviceaccount/token',
    '      token: ${SERVICE_ACCOUNT_TOKEN}',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.bootstrap}: contains forbidden production term "token: \${"`,
  )
})

test('rejects touching GitHub auth after the final bootstrap step', async () => {
  const files = await loadProductionFiles()
  files.bootstrap = files.bootstrap.replace(
    'exec /bin/sh /opt/bootstrap/bootstrap-github.sh',
    "exec /bin/sh /opt/bootstrap/bootstrap-github.sh\nprintf 'post-bootstrap command\\n'",
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.bootstrap}: GitHub auth must be the final bootstrap step`,
  )
})

test('rejects a mutable Hermes runtime image', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    /registry\.ide-newton\.ts\.net\/lab\/hermes-agent@sha256:[a-f0-9]+/,
    'registry.ide-newton.ts.net/lab/hermes-agent:latest',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: the bootstrap, gateway, and dashboard containers must use the mirrored immutable amd64 digest`,
  )
})

test('rejects release evidence that does not enforce the mirrored digest', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'test "$mirror_digest" = sha256:0da3703087b4e8d8382b02259be16d0741dcadd8427fb0cfa7c85370a9fb0a80',
    'printf \'%s\\n\' "$mirror_digest"',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "test \\"$mirror_digest\\" = sha256:0da3703087b4e8d8382b02259be16d0741dcadd8427fb0cfa7c85370a9fb0a80"`,
  )
})

test('rejects a Hermes config that is not pre-migrated to schema 59', async () => {
  const files = await loadProductionFiles()
  files.config = files.config.replace('_config_version: 59', '_config_version: 46')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: missing production invariant "_config_version: 59"`,
  )
})

test('rejects changing the Qwen Flamingo model during the runtime upgrade', async () => {
  const files = await loadProductionFiles()
  files.config = files.config.replace('default: qwen38-flash-next-flamingo', 'default: replacement-model')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: missing production invariant "model:\\n  default: qwen38-flash-next-flamingo\\n  provider: flamingo\\n  context_length: 262144"`,
  )
})

test('rejects rollout evidence that permits an Argo revision mismatch', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace('test "$hermes_revision" = "$kargo_revision"', 'true')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "test \\"$hermes_revision\\" = \\"$kargo_revision\\""`,
  )
})

test('rejects disabling Discord after the cutover', async () => {
  const files = await loadProductionFiles()
  files.config = files.config.replace('discord:\n    enabled: true', 'discord:\n    enabled: false')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: missing production invariant "discord:\\n    enabled: true"`,
  )
})

test('rejects a Discord token without a matching gateway SecretKeyRef', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace('- name: DISCORD_BOT_TOKEN\n', '- name: DISCORD_BOT_TOKEN_DISABLED\n')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: DISCORD_BOT_TOKEN must have exactly one matching hermes-discord-auth SecretKeyRef`,
  )
})

test('rejects a GitHub token without a matching sealed SecretKeyRef', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace('- name: GH_TOKEN\n', '- name: GH_TOKEN_DISABLED\n')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: only the bootstrap init container may receive the sealed GitHub token`,
  )
})

test('rejects exposing the GitHub token in the gateway environment', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    '            - name: GIT_CONFIG_NOSYSTEM\n',
    '            - name: GITHUB_TOKEN\n              value: plaintext\n            - name: GIT_CONFIG_NOSYSTEM\n',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: contains forbidden production term "name: GITHUB_TOKEN"`,
  )
})

test('rejects persisting GitHub CLI auth on the Hermes data volume', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replaceAll('/opt/github-auth', '/opt/data/home/.config/gh')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: contains forbidden production term "value: /opt/data/home/.config/gh"`,
  )
})

test('rejects a terminal login profile that omits the production tools path', async () => {
  const files = await loadProductionFiles()
  const expectedExport =
    "export PATH='/opt/tools:/opt/lab-toolchain/bin:/opt/hermes/bin:/opt/hermes/.venv/bin:/opt/data/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'"
  files.terminalProfile = files.terminalProfile.replace(expectedExport, "export PATH='/usr/local/bin:/usr/bin:/bin'")

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.terminalProfile}: missing production invariant ${JSON.stringify(expectedExport)}`,
  )
})

test('rejects a gateway that shadows the release-bundled Node with the terminal toolchain', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    '/opt/tools:/opt/hermes/bin:/opt/hermes/.venv/bin:/opt/data/.local/bin:/usr/local/sbin:/usr/local/bin:/opt/lab-toolchain/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    '/opt/tools:/opt/lab-toolchain/bin:/opt/hermes/bin:/opt/hermes/.venv/bin:/opt/data/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: the gateway must use the release-bundled Node before the Lab terminal toolchain`,
  )
})

test('rejects a gateway that does not mount the immutable terminal login profile', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    'mountPath: /etc/profile.d/hermes-tools.sh',
    'mountPath: /etc/profile.d/hermes-tools-disabled.sh',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: the gateway must mount exactly one immutable terminal login profile`,
  )
})

test('rejects terminal sessions that do not source the immutable tools profile', async () => {
  const files = await loadProductionFiles()
  const expectedShellInit = 'shell_init_files:\n    - /etc/profile.d/hermes-tools.sh'
  files.config = files.config.replace(expectedShellInit, 'auto_source_bashrc: true')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: missing production invariant ${JSON.stringify(expectedShellInit)}`,
  )
})

test('rejects a GitHub rollout check that bypasses the Hermes login-shell boundary', async () => {
  const files = await loadProductionFiles()
  const expectedLoginProof =
    'kubectl -n hermes exec hermes-0 -c hermes -- /usr/bin/bash -lc \'\n     set -eu\n     test "$(command -v gh)" = /opt/tools/gh'
  files.runbook = files.runbook.replace(
    expectedLoginProof,
    'kubectl -n hermes exec hermes-0 -c hermes -- sh -c \'\n     set -eu\n     test "$(command -v gh)" = /opt/tools/gh',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant ${JSON.stringify(expectedLoginProof)}`,
  )
})

test('rejects plaintext GitHub credentials', async () => {
  const files = await loadProductionFiles()
  files.githubSealedSecret = files.githubSealedSecret.replace(
    '  encryptedData:',
    '  stringData:\n    GH_TOKEN: gho_plaintext\n  encryptedData:',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.githubSealedSecret}: contains forbidden production term "\\n  stringData:"`,
  )
})

test('rejects a broadly scoped GitHub SealedSecret', async () => {
  const files = await loadProductionFiles()
  files.githubSealedSecret += '\n    sealedsecrets.bitnami.com/cluster-wide: "true"\n'

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.githubSealedSecret}: contains forbidden production term "sealedsecrets.bitnami.com/cluster-wide"`,
  )
})

test('rejects API sessions without the terminal toolset', async () => {
  const files = await loadProductionFiles()
  files.config = files.config.replace(
    '  api_server: [file, memory, session_search, terminal, todo, web, skills]',
    '  api_server: [file, memory, session_search, todo, web, skills]',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: missing production invariant "platform_toolsets:\\n  cli: [file, memory, session_search, terminal, todo, web, skills]\\n  api_server: [file, memory, session_search, terminal, todo, web, skills]\\n  discord: [file, memory, session_search, terminal, todo, web, skills]"`,
  )
})

test('rejects duplicate platform toolset keys', async () => {
  const files = await loadProductionFiles()
  files.config = files.config.replace(
    '  discord: [file, memory, session_search, terminal, todo, web, skills]\n',
    '  discord: [file, memory, session_search, terminal, todo, web, skills]\n  discord: [file, memory, session_search, terminal, todo, web, skills]\n',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: discord must have exactly one production web and terminal toolset`,
  )
})

test('rejects a gateway without the Exa SecretKeyRef', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    '                  name: hermes-exa-auth',
    '                  name: missing-exa-auth',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: the gateway must receive exactly one Exa SecretKeyRef`,
  )
})

test('rejects an unverified GitHub CLI archive', async () => {
  const files = await loadProductionFiles()
  files.githubBootstrap = files.githubBootstrap.replace(
    '83d5c2ccad5498f58bf6368acb1ab32588cf43ab3a4b1c301bf36328b1c8bd60',
    '03d5c2ccad5498f58bf6368acb1ab32588cf43ab3a4b1c301bf36328b1c8bd60',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.githubBootstrap}: missing production invariant "GH_CLI_ARCHIVE_SHA256:-83d5c2ccad5498f58bf6368acb1ab32588cf43ab3a4b1c301bf36328b1c8bd60"`,
  )
})

test('rejects a Discord allowlist missing from the SealedSecret', async () => {
  const files = await loadProductionFiles()
  files.discordSealedSecret = files.discordSealedSecret.replace(
    '    DISCORD_ALLOWED_USERS:',
    '    DISCORD_ALLOWED_USERS_DISABLED:',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.discordSealedSecret}: encryptedData must contain exactly the Discord token and allowlist`,
  )
})

test('rejects Discord fields in the API ExternalSecret', async () => {
  const files = await loadProductionFiles()
  files.externalSecret += '\n    - secretKey: DISCORD_BOT_TOKEN\n'

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.externalSecret}: contains forbidden production term "DISCORD_BOT_TOKEN"`,
  )
})

test('rejects an Exa ExternalSecret outside the infra vault', async () => {
  const files = await loadProductionFiles()
  files.exaExternalSecret = files.exaExternalSecret.replace('name: onepassword-infra', 'name: onepassword-media')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.exaExternalSecret}: missing production invariant "name: onepassword-infra"`,
  )
})

test('rejects a duplicate Exa API key mapping', async () => {
  const files = await loadProductionFiles()
  files.exaExternalSecret +=
    '\n    - secretKey: EXA_API_KEY\n      remoteRef:\n        key: hermes-runtime/EXA_API_KEY\n'

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.exaExternalSecret}: EXA_API_KEY must have exactly one 1Password mapping`,
  )
})

test('rejects Exa MCP tools with mutation or agent authority', async () => {
  const files = await loadProductionFiles()
  files.config += '\nagent_run: enabled\n'

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: contains forbidden production term "agent_run"`,
  )
})

test('rejects an additional MCP server', async () => {
  const files = await loadProductionFiles()
  files.config = files.config.replace(
    'mcp_servers: {}',
    'mcp_servers:\n  unreviewed:\n    url: "https://example.com/mcp"',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: native Exa web tools must be the only web integration`,
  )
})

test('rejects a broadly scoped Discord SealedSecret', async () => {
  const files = await loadProductionFiles()
  files.discordSealedSecret += '\n    sealedsecrets.bitnami.com/namespace-wide: "true"\n'

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.discordSealedSecret}: contains forbidden production term "sealedsecrets.bitnami.com/namespace-wide"`,
  )
})

test('rejects a cutover that leaves the OpenClaw VM running', async () => {
  const files = await loadProductionFiles()
  files.openClawVirtualMachine = files.openClawVirtualMachine.replace('runStrategy: Halted', 'runStrategy: Always')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.openClawVirtualMachine}: missing production invariant "runStrategy: Halted"`,
  )
})

test('rejects the deprecated KubeVirt running field', async () => {
  const files = await loadProductionFiles()
  files.openClawVirtualMachine = files.openClawVirtualMachine.replace('runStrategy: Halted', 'running: false')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.openClawVirtualMachine}: contains forbidden production term "running: false"`,
  )
})

test('rejects retaining OpenClaw cluster-admin authority', async () => {
  const files = await loadProductionFiles()
  files.openClawRbac += '\nroleRef:\n  name: cluster-admin\n'

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.openClawRbac}: contains forbidden production term "name: cluster-admin"`,
  )
})

test('rejects whole-application pruning during OpenClaw cutover', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'argocd app sync openclaw --prune \\\n       --resource rbac.authorization.k8s.io:ClusterRoleBinding:openclaw-vm-cluster-admin',
    'argocd app sync openclaw --prune=true',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: contains forbidden production term "argocd app sync openclaw --prune=true"`,
  )
})

test('rejects non-idempotent cluster-admin pruning during OpenClaw cutover', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace('if [ -n "$openclaw_cluster_admin_binding" ]; then', 'if true; then')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant ${JSON.stringify('if [ -n "$openclaw_cluster_admin_binding" ]; then')}`,
  )
})

test('rejects a cluster-admin lookup that masks API errors during OpenClaw cutover', async () => {
  const files = await loadProductionFiles()
  const failClosedLookup =
    'openclaw_cluster_admin_binding=$(kubectl -n openclaw get clusterrolebinding openclaw-vm-cluster-admin --ignore-not-found -o name)'
  files.runbook = files.runbook.replace(
    failClosedLookup,
    'openclaw_cluster_admin_binding=$(kubectl -n openclaw get clusterrolebinding openclaw-vm-cluster-admin -o name 2>/dev/null || true)',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: cutover cluster-admin lookups must distinguish NotFound from API errors`,
  )
})

test('rejects an OpenClaw sync without an admission-safe runStrategy transition', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    '-p=\'[{"op":"test","path":"/spec/running","value":true},{"op":"remove","path":"/spec/running"},{"op":"add","path":"/spec/runStrategy","value":"Halted"}]\'',
    '-p=\'[{"op":"add","path":"/spec/runStrategy","value":"Halted"}]\'',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "-p='[{\\"op\\":\\"test\\",\\"path\\":\\"/spec/running\\",\\"value\\":true},{\\"op\\":\\"remove\\",\\"path\\":\\"/spec/running\\"},{\\"op\\":\\"add\\",\\"path\\":\\"/spec/runStrategy\\",\\"value\\":\\"Halted\\"}]'"`,
  )
})

test('rejects stopping the source before the sealed credentials match', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    '   test "$sealed_discord_bot_token" = "$discord_bot_token"',
    '   systemctl --user stop openclaw-gateway.service\n   test "$sealed_discord_bot_token" = "$discord_bot_token"',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: Discord cutover operations are out of order`,
  )
})

test('rejects a gateway quiescence check that matches its own remote shell', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'test "$(systemctl --user show openclaw-gateway.service --property=MainPID --value)" = 0',
    'if pgrep -f "[o]penclaw.*gateway" >/dev/null; then exit 1; fi',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "test \\"$(systemctl --user show openclaw-gateway.service --property=MainPID --value)\\" = 0"`,
  )
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: contains forbidden production term "pgrep -f \\"[o]penclaw.*gateway\\""`,
  )
})

test('rejects a full Hermes sync before the OpenClaw VMI is absent', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    '   argocd app sync openclaw --prune=false\n',
    '   argocd app sync hermes --prune=false\n   argocd app sync openclaw --prune=false\n',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: Discord cutover operations are out of order`,
  )
})

test('rejects plaintext fields in the Discord SealedSecret', async () => {
  const files = await loadProductionFiles()
  files.discordSealedSecret = files.discordSealedSecret.replace(
    '  encryptedData:\n',
    '  stringData:\n    DISCORD_BOT_TOKEN: plaintext\n  encryptedData:\n',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.discordSealedSecret}: contains forbidden production term "\\n  stringData:"`,
  )
})

test('rejects a Discord credential transfer without exact-value verification', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'test "$sealed_discord_bot_token" = "$discord_bot_token"',
    'test "${#sealed_discord_bot_token}" -ge 20',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "test \\"$sealed_discord_bot_token\\" = \\"$discord_bot_token\\""`,
  )
})

test('rejects secret bridge verification that does not enforce key length', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'test "$api_key_bytes" -ge 32\n   test "$exa_key_bytes" -ge 32\n   printf \'api_key_bytes=%s exa_key_bytes=%s\\n\'',
    'test "$api_key_bytes" -ge 16\n   test "$exa_key_bytes" -ge 32\n   printf \'api_key_bytes=%s exa_key_bytes=%s\\n\'',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: 1Password and bridged API keys must both enforce the minimum length`,
  )
})

test('rejects Exa secret verification that does not enforce key length', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace('test "$exa_key_bytes" -ge 32', 'test "$exa_key_bytes" -ge 16')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: 1Password and bridged Exa keys must both enforce the minimum length`,
  )
})

test('rejects a network-policy probe without a deny rule', async () => {
  const files = await loadProductionFiles()
  files.networkPolicyProbe = files.networkPolicyProbe.replace('  egress: []\n', '  egress:\n    - {}\n')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.networkPolicyProbe}: missing production invariant "egress: []"`,
  )
})

test('rejects a network-policy probe without bounded Pods', async () => {
  const files = await loadProductionFiles()
  files.networkPolicyProbe = files.networkPolicyProbe.replace('  activeDeadlineSeconds: 600\n', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.networkPolicyProbe}: both probe Pods must enforce "activeDeadlineSeconds: 600"`,
  )
})

test('rejects treating arbitrary probe failures as policy enforcement', async () => {
  const files = await loadProductionFiles()
  files.networkPolicyProbe = files.networkPolicyProbe.replace(
    'if [[ "$request_status" -eq 42 ]]',
    'if [[ "$request_status" -ne 0 ]]',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.networkPolicyProbe}: missing production invariant "if [[ \\"$request_status\\" -eq 42 ]]"`,
  )
})

test('rejects treating HTTP error responses as policy enforcement', async () => {
  const files = await loadProductionFiles()
  files.networkPolicyProbe = files.networkPolicyProbe.replace(
    'except urllib.error.HTTPError:\n    raise SystemExit(43)\nexcept (TimeoutError, OSError, urllib.error.URLError):',
    'except (TimeoutError, OSError, urllib.error.URLError):\n    raise SystemExit(42)\nexcept urllib.error.HTTPError:',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.networkPolicyProbe}: HTTP responses must not count as policy denials`,
  )
})

test('rejects policy enforcement proof without connectivity restoration', async () => {
  const files = await loadProductionFiles()
  files.networkPolicyProbe = files.networkPolicyProbe.replace(
    'if [[ "$policy_released" != true ]]',
    'if [[ "$policy_released" == true ]]',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.networkPolicyProbe}: missing production invariant "if [[ \\"$policy_released\\" != true ]]"`,
  )
})

test('rejects syncing Hermes before network-policy enforcement proof', async () => {
  const files = await loadProductionFiles()
  const probeCommand = '   bash scripts/hermes/verify-network-policy-enforcement.sh\n'
  files.runbook = files.runbook.replace(probeCommand, '')
  files.runbook = files.runbook.replace(
    '   argocd app sync hermes --prune=false\n',
    `   argocd app sync hermes --prune=false\n${probeCommand}`,
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: NetworkPolicy enforcement must be proven before the first Hermes sync`,
  )
})

test('allows manual Hermes reconciliation for a reviewed maintenance phase', async () => {
  const files = await loadProductionFiles()
  files.platform = files.platform.replace(/(\n\s+- name: hermes\n[\s\S]*?automation:) (?:auto|manual)/, '$1 manual')
  expect(validateProductionContent(files)).toEqual([])
})

test.each(['auto', 'manual'])('rejects %s Hermes reconciliation from an unpromoted source', async (mode) => {
  const files = await loadProductionFiles()
  files.platform = files.platform.replace(/(\n\s+- name: hermes\n[\s\S]*?automation:) (?:auto|manual)/, `$1 ${mode}`)
  files.platform = files.platform.replace('targetRevision: kargo/hermes-toolchain', 'targetRevision: main')
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.platform}: missing production invariant "targetRevision: kargo/hermes-toolchain"`,
  )
})

test.each(['auto', 'manual'])('rejects %s Hermes reconciliation without the authorized Stage', async (mode) => {
  const files = await loadProductionFiles()
  files.platform = files.platform.replace(/(\n\s+- name: hermes\n[\s\S]*?automation:) (?:auto|manual)/, `$1 ${mode}`)
  files.platform = files.platform.replace('kargo.akuity.io/authorized-stage: hermes-release:hermes-toolchain', '')
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.platform}: missing production invariant "kargo.akuity.io/authorized-stage: hermes-release:hermes-toolchain"`,
  )
})

test.each(['automatic', 'automatically', 'manual-only', 'false', ''])(
  'rejects invalid Hermes automation mode %s',
  async (mode) => {
    const files = await loadProductionFiles()
    files.platform = files.platform.replace(/(\n\s+- name: hermes\n[\s\S]*?automation:) (?:auto|manual)/, `$1 ${mode}`)
    expect(validateProductionContent(files)).toContain(
      `${productionPaths.platform}: Hermes automation must be exactly auto or manual`,
    )
  },
)

test('rejects automatic OpenClaw reconciliation during credential transfer', async () => {
  const files = await loadProductionFiles()
  files.platform = files.platform.replace(/(\n\s+- name: openclaw\n[\s\S]*?automation:) manual/, '$1 auto')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.platform}: missing production invariant "automation: manual"`,
  )
})

test('rejects secret migration in the apply Job', async () => {
  const files = await loadProductionFiles()
  files.migrationApply = files.migrationApply.replace(
    '                  --yes 2>&1',
    '                  --migrate-secrets \\\n                  --yes 2>&1',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.migrationApply}: contains forbidden production term "--migrate-secrets"`,
  )
})

test('rejects an operation that can schedule on arm64', async () => {
  const files = await loadProductionFiles()
  files.restore = files.restore.replace('      nodeSelector:\n        kubernetes.io/arch: amd64\n', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.restore}: missing production invariant "kubernetes.io/arch: amd64"`,
  )
})

test('rejects an operation without a controller-enforced deadline', async () => {
  const files = await loadProductionFiles()
  files.migrationApply = files.migrationApply.replace('  activeDeadlineSeconds: 600\n', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.migrationApply}: missing production invariant "activeDeadlineSeconds: 600"`,
  )
})

test('rejects coupling backup health to gateway pod readiness', async () => {
  const files = await loadProductionFiles()
  files.statefulSet += '\n        - name: backup\n          readinessProbe: {}\n'

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: contains forbidden production term "        - name: backup\\n"`,
  )
})

test('rejects a backup CronJob without independent retry behavior', async () => {
  const files = await loadProductionFiles()
  files.backupCronJob = files.backupCronJob.replace('restartPolicy: OnFailure', 'restartPolicy: Never')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.backupCronJob}: missing production invariant "restartPolicy: OnFailure"`,
  )
})

test('rejects suspended production backups', async () => {
  const files = await loadProductionFiles()
  files.backupCronJob = files.backupCronJob.replace('suspend: false', 'suspend: true')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.backupCronJob}: missing production invariant "suspend: false"`,
  )
})

test('rejects publishing a backup archive before its verified checksum', async () => {
  const files = await loadProductionFiles()
  files.backupScript = files.backupScript.replace(
    'mv -- "$pending_checksum" "$archive.sha256"\nmv -- "$pending_archive" "$archive"',
    'mv -- "$pending_archive" "$archive"\nmv -- "$pending_checksum" "$archive.sha256"',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.backupScript}: backup must verify the hidden archive before publishing its checksum and archive`,
  )
})

test('rejects a read-only data mount that prevents SQLite WAL-safe backup', async () => {
  const files = await loadProductionFiles()
  files.backupCronJob = files.backupCronJob.replaceAll('readOnly: false', 'readOnly: true')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.backupCronJob}: missing production invariant "claimName: data-hermes-0\\n                readOnly: false"`,
  )
})

test('rejects publishing a backup after SQLite falls back to a raw copy', async () => {
  const files = await loadProductionFiles()
  files.backupPolicy = files.backupPolicy.replace('*"SQLite safe copy failed"*|', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.backupPolicy}: missing production invariant "*\\"SQLite safe copy failed\\"*|*\\"Raw copy also failed\\"*)"`,
  )
})

test('rejects accepting the gateway socket warning without proving it is a Unix socket', async () => {
  const files = await loadProductionFiles()
  files.backupPolicy = files.backupPolicy.replace('[ -S "$backup_policy_socket" ] || return 1', ':')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.backupPolicy}: missing production invariant "[ -S \\"$backup_policy_socket\\" ] || return 1"`,
  )
})

test('rejects a broad backup warning allowance', async () => {
  const files = await loadProductionFiles()
  files.backupPolicy = files.backupPolicy.replace(
    "backup_policy_header='  Warnings (1 files skipped):'",
    "backup_policy_header='  Warnings ('",
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.backupPolicy}: missing production invariant "backup_policy_header='  Warnings (1 files skipped):'"`,
  )
})

test('rejects a backup archive that can publish the transient gateway socket', async () => {
  const files = await loadProductionFiles()
  files.backupScript = files.backupScript.replace('if "gateway.sock" in backup.namelist():', 'if False:')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.backupScript}: missing production invariant "if \\"gateway.sock\\" in backup.namelist():"`,
  )
})

test('rejects a backup without archived SQLite integrity checks', async () => {
  const files = await loadProductionFiles()
  files.backupScript = files.backupScript.replace('connection.execute("PRAGMA quick_check")', '[("ok",)]')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.backupScript}: missing production invariant "connection.execute(\\"PRAGMA quick_check\\")"`,
  )
})

test('rejects availability alerts that ignore missing metrics', async () => {
  const files = await loadProductionFiles()
  files.mimirRules = files.mimirRules.replace(
    'absent(\n                  kube_statefulset_status_replicas_ready{',
    'vector(0) or (',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.mimirRules}: missing production invariant "absent(\\n                  kube_statefulset_status_replicas_ready{"`,
  )
})

test('rejects a telemetry pipeline that drops Hermes workload metrics', async () => {
  const files = await loadProductionFiles()
  files.kubeStateMetrics = files.kubeStateMetrics.replace('  - cronjobs\n', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.kubeStateMetrics}: missing production invariant "  - cronjobs"`,
  )
})

test('rejects changing the telemetry allowlist without rolling Alloy', async () => {
  const files = await loadProductionFiles()
  files.clusterMetricsDeployment = files.clusterMetricsDeployment.replace(
    /observability\.proompteng\.ai\/config-sha256: [a-f0-9]+/,
    'observability.proompteng.ai/config-sha256: stale',
  )

  expect(validateProductionContent(files)).toContainEqual(
    expect.stringContaining(`${productionPaths.clusterMetricsDeployment}: missing production invariant`),
  )
})

test('rejects alerting before the first scheduled backup window expires', async () => {
  const files = await loadProductionFiles()
  files.mimirRules = files.mimirRules.replace('time() - kube_cronjob_created{', 'vector(1) + kube_cronjob_created{')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.mimirRules}: missing production invariant "time() - kube_cronjob_created{"`,
  )
})

test('rejects absent-series alerts that fire before rollout enablement', async () => {
  const files = await loadProductionFiles()
  files.mimirRules = files.mimirRules.replace('(hermes_rollout_enabled == 1)', 'vector(1)')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.mimirRules}: all absent-series alerts must be gated on rollout enablement`,
  )
})

test('rejects rollout enablement derived from ephemeral Hermes namespace state', async () => {
  const files = await loadProductionFiles()
  files.mimirRules = files.mimirRules.replaceAll(
    'kube_argocd_application_deployment_history_info{',
    'kube_namespace_labels{',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.mimirRules}: missing production invariant "kube_argocd_application_deployment_history_info{"`,
  )
})

test('rejects migration instructions that skip the content audit', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'bun run scripts/hermes/audit-migration-source.ts "$hermes_stage_dir/openclaw"',
    'false',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "bun run scripts/hermes/audit-migration-source.ts \\"$hermes_stage_dir/openclaw\\""`,
  )
})

test('rejects Discord cutover without a final stopped-source reconciliation', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'repeat Phase 2 steps 1 through 4 from a fresh',
    'reuse the earlier migration archive',
  )

  const invariant = 'repeat Phase 2 steps 1 through 4 from a fresh'
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant ${JSON.stringify(invariant)}`,
  )
})

test('rejects migration or restore creation without maintenance serialization', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    '   bash scripts/hermes/wait-for-maintenance.sh\n   migration_job=',
    '   migration_job=',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: every migration and restore operation must wait for maintenance Jobs`,
  )
})

test('rejects maintenance operations without an atomic Lease', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    '   bash scripts/hermes/maintenance-lock.sh acquire "$maintenance_holder"\n',
    '',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: every maintenance operation must acquire the atomic Lease`,
  )
})

test('rejects a maintenance lock that cannot bootstrap the Argo-excluded Lease', async () => {
  const files = await loadProductionFiles()
  files.maintenanceLock = files.maintenanceLock.replace('    ensure_lease\n', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.maintenanceLock}: missing production invariant "    ensure_lease"`,
  )
})

test('rejects a Lease renewTime without Kubernetes MicroTime precision', async () => {
  const files = await loadProductionFiles()
  files.maintenanceLock = files.maintenanceLock.replace(
    'date -u +%Y-%m-%dT%H:%M:%S.000000Z',
    'date -u +%Y-%m-%dT%H:%M:%SZ',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.maintenanceLock}: missing production invariant "date -u +%Y-%m-%dT%H:%M:%S.000000Z"`,
  )
})

test('rejects declaring the globally excluded maintenance Lease as an Argo resource', async () => {
  const files = await loadProductionFiles()
  files.kustomization = files.kustomization.replace(
    '  - serviceaccount.yaml\n',
    '  - serviceaccount.yaml\n  - maintenance-lease.yaml\n',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.kustomization}: contains forbidden production term "maintenance-lease.yaml"`,
  )
})

test('rejects incomplete normalization of StatefulSet PVC template defaults', async () => {
  const files = await loadProductionFiles()
  const hermesApplication = files.platform.match(/\n\s+- name: hermes\n[\s\S]*?\n\s+- name: workers\n/)?.[0] ?? ''
  files.platform = files.platform.replace(
    hermesApplication,
    hermesApplication.replace('                      - .spec.volumeClaimTemplates[].status\n', ''),
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.platform}: missing production invariant "- .spec.volumeClaimTemplates[].status"`,
  )
})

test('rejects the invalid namespace name-plus-selector rollout check', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    '   kubectl -n hermes get namespace hermes -o json |',
    '   kubectl -n hermes get namespace hermes -l observability.proompteng.ai/hermes-rollout-enabled=true -o json |',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "kubectl -n hermes get namespace hermes -o json"`,
  )
})

test('rejects creating the one-off backup outside the maintenance Lease', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    '   initial_backup_job="hermes-backup-initial-$(date -u +%Y%m%d%H%M%S)"\n',
    '   release_maintenance_lock\n   initial_backup_job="hermes-backup-initial-$(date -u +%Y%m%d%H%M%S)"\n',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: the one-off canary backup must hold the maintenance Lease`,
  )
})

test('rejects releasing the migration Lease before apply completes', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    '   unset hermes_pod_name hermes_stop_deadline\n',
    '   unset hermes_pod_name hermes_stop_deadline\n   release_maintenance_lock\n',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: migration must hold one Lease from staging through apply`,
  )
})

test('rejects releasing the cutover Lease before Hermes is restored', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    '   argocd app sync openclaw --prune=false\n',
    '   release_maintenance_lock\n   argocd app sync openclaw --prune=false\n',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: cutover must hold the migration Lease until Hermes is restored`,
  )
})

test('rejects a maintenance lock without compare-and-swap acquisition', async () => {
  const files = await loadProductionFiles()
  files.maintenanceLock = files.maintenanceLock.replace(
    '{op: "test", path: "/spec/holderIdentity", value: $expected}',
    '{op: "replace", path: "/spec/holderIdentity", value: $expected}',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.maintenanceLock}: missing production invariant "{op: \\"test\\", path: \\"/spec/holderIdentity\\", value: $expected}"`,
  )
})

test('rejects restore staging without stale Pod cleanup', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'bash scripts/hermes/wait-for-maintenance.sh --cleanup-restore-stage\nkubectl -n hermes create -f argocd/applications/hermes/operations/restore-stage-pod.yaml',
    'kubectl -n hermes create -f argocd/applications/hermes/operations/restore-stage-pod.yaml',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: restore staging must clean up a stale staging Pod before create`,
  )
})

test('rejects maintenance instructions that fail when the gateway is already absent', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace('get pod hermes-0 --ignore-not-found -o name', 'get pod hermes-0 -o name')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: migration and restore must treat an already-absent Hermes gateway as stopped`,
  )
})

test('rejects cutover instructions that fail when the OpenClaw VMI is already absent', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'get virtualmachineinstance openclaw --ignore-not-found -o name',
    'wait virtualmachineinstance/openclaw --for=delete',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "openclaw_vmi_name=$(kubectl -n openclaw get virtualmachineinstance openclaw --ignore-not-found -o name)"`,
  )
})

test('rejects non-idempotent initial 1Password provisioning', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'hermes_item_count=$(op item list --vault infra --format json',
    'hermes_item_count=0 # skip existing-item discovery',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "hermes_item_count=$(op item list --vault infra --format json"`,
  )
})

test('rejects initial 1Password provisioning that does not fail on duplicate items', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'multiple hermes-runtime items found; reconcile them before continuing',
    'continuing with an arbitrary hermes-runtime item',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "multiple hermes-runtime items found; reconcile them before continuing"`,
  )
})

test('rejects canary, migration, or restore without backup quiescence', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'kubectl -n hermes patch cronjob hermes-backup --type=merge -p \'{"spec":{"suspend":true}}\'\n',
    '',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: canary, migration, and restore must suspend the backup CronJob`,
  )
})

test('rejects a partial archive that ignores unreadable migration inputs', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace('tar -czf - "$@"', 'tar --ignore-failed-read -czf - "$@"')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: contains forbidden production term "--ignore-failed-read"`,
  )
})

test('rejects a containment check that aborts on expected direct-egress denial', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'if kubectl -n hermes exec hermes-0 -c hermes -- /opt/hermes/.venv/bin/python -c',
    'kubectl -n hermes exec hermes-0 -c hermes -- /opt/hermes/.venv/bin/python -c',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "if kubectl -n hermes exec hermes-0 -c hermes -- /opt/hermes/.venv/bin/python -c"`,
  )
})

test('rejects migration staging that overlays a previous source tree', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    "'rm -rf -- /opt/data/migration/source && mkdir -p /opt/data/migration/source'",
    "'mkdir -p /opt/data/migration/source'",
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "'rm -rf -- /opt/data/migration/source && mkdir -p /opt/data/migration/source'"`,
  )
})

test('rejects migration staging that races an active backup', async () => {
  const files = await loadProductionFiles()
  const stagingCommand =
    "   kubectl -n hermes exec hermes-0 -c hermes -- sh -c \\\n     'rm -rf -- /opt/data/migration/source && mkdir -p /opt/data/migration/source'\n"
  files.runbook = files.runbook.replace(stagingCommand, '')
  const phaseTwoStart = files.runbook.indexOf('## Phase 2:')
  const phaseTwo = files.runbook
    .slice(phaseTwoStart)
    .replace(
      '   kubectl -n hermes patch cronjob hermes-backup',
      `${stagingCommand}   kubectl -n hermes patch cronjob hermes-backup`,
    )
  files.runbook = files.runbook.slice(0, phaseTwoStart) + phaseTwo

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: migration must quiesce backups before replacing the staging tree`,
  )
})

test('rejects staging GitOps-owned identity or policy files', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'for path in USER.md memory; do test -r "$path"; done',
    'for path in AGENTS.md USER.md memory; do test -r "$path"; done',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "for path in USER.md memory; do test -r \\"$path\\"; done"`,
  )
})

test('rejects an apply Job that trusts the migration command exit code alone', async () => {
  const files = await loadProductionFiles()
  files.migrationApply = files.migrationApply.replace(
    'migration_report_verified=true',
    'migration_command_finished=true',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.migrationApply}: missing production invariant "migration_report_verified=true"`,
  )
})

test('rejects an apply Job without runtime proof that secrets are disabled', async () => {
  const files = await loadProductionFiles()
  files.migrationApply = files.migrationApply.replace(
    'migration apply did not prove that secret migration is disabled',
    'migration apply secret mode was not checked',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.migrationApply}: missing production invariant "migration apply did not prove that secret migration is disabled"`,
  )
})

test('rejects migration Jobs without the stable production config', async () => {
  const files = await loadProductionFiles()
  files.migrationApply = files.migrationApply.replace('name: hermes-operation-config', 'name: missing-config')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.migrationApply}: missing production invariant "name: hermes-operation-config"`,
  )
})

test('rejects an apply Job that does not verify both production character limits', async () => {
  const files = await loadProductionFiles()
  files.migrationApply = files.migrationApply.replace(
    "expected_char_limits = {'user-profile': 2200, 'daily-memory': 4400}",
    "expected_char_limits = {'user-profile': 4400, 'daily-memory': 4400}",
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.migrationApply}: missing production invariant "expected_char_limits = {'user-profile': 2200, 'daily-memory': 4400}"`,
  )
})

test('rejects a source guard that treats normal skipped directories as fatal', async () => {
  const files = await loadProductionFiles()
  files.migrationDryRun = files.migrationDryRun.replace(
    'directory not found: /opt/data/migration/source',
    'directory not found',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.migrationDryRun}: missing production invariant "grep -Fqx 'directory not found: /opt/data/migration/source'"`,
  )
})

test('rejects restore archive selection that expands the glob on the operator host', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    "find /opt/backups -maxdepth 1 -type f -name 'hermes-backup-*.zip' -print",
    'ls -1 /opt/backups/hermes-backup-*.zip',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "find /opt/backups -maxdepth 1 -type f -name 'hermes-backup-*.zip' -print"`,
  )
})

test('rejects restore verification that is not bound to the selected archive', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace('test "$sidecar_archive" = "$archive"', 'test -n "$sidecar_archive"')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "test \\"$sidecar_archive\\" = \\"$archive\\""`,
  )
})

test('rejects API key rotation without restart proof', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace('## API key rotation', '## API credential maintenance')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "## API key rotation"`,
  )
})

test('rejects API key rotation that does not fail closed', async () => {
  const files = await loadProductionFiles()
  const rotationStart = files.runbook.indexOf('## API key rotation')
  files.runbook =
    files.runbook.slice(0, rotationStart) + files.runbook.slice(rotationStart).replace('set -euo pipefail', 'set +e')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "set -euo pipefail"`,
  )
})

test('rejects API key rotation that reuses the terminated port-forward', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'kubectl -n hermes port-forward service/hermes 18642:8642 >"$rotation_port_forward_log" 2>&1 &',
    '',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "kubectl -n hermes port-forward service/hermes 18642:8642"`,
  )
})

test('rejects Exa key rotation without the dedicated restart and canary procedure', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace('## Exa API key rotation', '## Exa credential maintenance')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "## Exa API key rotation"`,
  )
})

test('rejects rollback through an unpromoted main revision', async () => {
  const files = await loadProductionFiles()
  files.runbook += "\nargocd app sync hermes --revision '<last-known-good-main-sha>' --prune=false\n"
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: contains forbidden production term "<last-known-good-main-sha>"`,
  )
})

test('rejects rollback without selecting verified Hermes Freight', async () => {
  const files = await loadProductionFiles()
  files.runbook = files.runbook.replace(
    'Re-promote a previously verified Hermes Freight through Stage `hermes-release/hermes-toolchain`.',
    'Sync the prior source revision.',
  )
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.runbook}: missing production invariant "Re-promote a previously verified Hermes Freight through Stage \u0060hermes-release/hermes-toolchain\u0060."`,
  )
})

test('rejects removing Hermes surfaces from production validation routing', async () => {
  const files = await loadProductionFiles()
  files.impactMap = files.impactMap.replace('      - docs/runbooks/hermes-production-rollout.md\n', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.impactMap}: missing production invariant "- docs/runbooks/hermes-production-rollout.md"`,
  )
})

test('rejects removing Kargo Stage edits from Hermes production validation routing', async () => {
  const files = await loadProductionFiles()
  files.impactMap = files.impactMap.replace('      - argocd/applications/kargo/stages.yaml\n', '')

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.impactMap}: missing production invariant "- argocd/applications/kargo/stages.yaml"`,
  )
})

test('rejects a PR workflow that omits migration audit tests', async () => {
  const files = await loadProductionFiles()
  files.pullRequestWorkflow = files.pullRequestWorkflow.replace(
    'bun test scripts/hermes/*.test.ts',
    'bun test scripts/hermes/validate-production.test.ts',
  )

  expect(validateProductionContent(files)).toContain(
    `${productionPaths.pullRequestWorkflow}: missing production invariant "bun test scripts/hermes/*.test.ts"`,
  )
})

test('rejects a gateway without the existing Secret-backed dashboard basic auth password', async () => {
  const files = await loadProductionFiles()
  const gatewayStart = files.statefulSet.indexOf('        - name: hermes\n')
  const dashboardStart = files.statefulSet.indexOf('        - name: dashboard\n')
  files.statefulSet =
    files.statefulSet.slice(0, gatewayStart) +
    files.statefulSet
      .slice(gatewayStart, dashboardStart)
      .replace('name: HERMES_DASHBOARD_BASIC_AUTH_PASSWORD', 'name: UNAUTHENTICATED_GATEWAY_DASHBOARD') +
    files.statefulSet.slice(dashboardStart)
  expect(
    validateProductionContent(files).some((failure) => failure.includes('HERMES_DASHBOARD_BASIC_AUTH_PASSWORD')),
  ).toBe(true)
})

test('rejects a dashboard without the existing Secret-backed password', async () => {
  const files = await loadProductionFiles()
  const dashboardStart = files.statefulSet.indexOf('        - name: dashboard\n')
  files.statefulSet =
    files.statefulSet.slice(0, dashboardStart) +
    files.statefulSet
      .slice(dashboardStart)
      .replace('name: HERMES_DASHBOARD_BASIC_AUTH_PASSWORD', 'name: UNAUTHENTICATED_DASHBOARD')
  expect(
    validateProductionContent(files).some((failure) => failure.includes('HERMES_DASHBOARD_BASIC_AUTH_PASSWORD')),
  ).toBe(true)
})

test('rejects dashboard readiness that accepts an inactive authentication gate', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace("d.get('auth_required') is True", 'True')
  expect(validateProductionContent(files).some((failure) => failure.includes('auth_required'))).toBe(true)
})

test('rejects exposing the dashboard to same-namespace callers', async () => {
  const files = await loadProductionFiles()
  files.networkPolicy = files.networkPolicy.replace(
    '  egress:',
    '        - protocol: TCP\n          port: 9119\n  egress:',
  )
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.networkPolicy}: only the exact Tailscale proxy may reach the dashboard port`,
  )
})

test('rejects building dashboard assets during startup', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace('            - --skip-build\n', '')
  expect(validateProductionContent(files).some((failure) => failure.includes('--skip-build'))).toBe(true)
})

test('rejects sharing gateway process credentials with dashboard subprocesses', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    '      enableServiceLinks: false',
    '      enableServiceLinks: false\n      shareProcessNamespace: true',
  )
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: contains forbidden production term "shareProcessNamespace: true"`,
  )
})

test('rejects allowing dashboard credentials to be persisted to the data PVC', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replaceAll('mountPath: /opt/data/.env', 'mountPath: /opt/data/writable.env')
  expect(validateProductionContent(files).some((failure) => failure.includes('/opt/data/.env'))).toBe(true)
})

test('rejects publishing backups with nonempty environment credential files', async () => {
  const files = await loadProductionFiles()
  files.backupScript = files.backupScript.replace(
    'if Path(entry.filename).name == ".env" and backup.read(entry).strip():',
    'if False:',
  )
  expect(validateProductionContent(files).some((failure) => failure.includes('backup.read(entry).strip()'))).toBe(true)
})

for (const [name, invariant, replacement] of [
  ['automatic deletion of session history', 'sessions:\n  auto_prune: false', 'sessions:\n  auto_prune: true'],
  [
    'cloud compression routing',
    'compression:\n    provider: flamingo\n    timeout: 180\n    max_concurrency: 1',
    'compression:\n    provider: auto\n    timeout: 180\n    max_concurrency: 1',
  ],
  [
    'unbounded long-context prefill',
    'compression:\n  enabled: true\n  threshold: 0.75\n  threshold_tokens: 65536',
    'compression:\n  enabled: true\n  threshold: 0.75',
  ],
  ['silent compaction data loss', 'abort_on_summary_failure: true', 'abort_on_summary_failure: false'],
  [
    'unattended Kanban execution',
    'kanban:\n  dispatch_in_gateway: false\n  auto_decompose: false',
    'kanban:\n  dispatch_in_gateway: true\n  auto_decompose: true',
  ],
  ['runtime language-server installation', 'lsp:\n  install_strategy: manual', 'lsp:\n  install_strategy: auto'],
] as const) {
  test(`rejects ${name}`, async () => {
    const files = await loadProductionFiles()
    files.config = files.config.replace(invariant, replacement)
    expect(validateProductionContent(files)).toContain(
      `${productionPaths.config}: missing production invariant ${JSON.stringify(invariant)}`,
    )
  })
}

test('rejects a gateway without native GitOps managed mode', async () => {
  const files = await loadProductionFiles()
  const gatewayStart = files.statefulSet.indexOf('        - name: hermes\n')
  files.statefulSet =
    files.statefulSet.slice(0, gatewayStart) +
    files.statefulSet
      .slice(gatewayStart)
      .replace('name: HERMES_MANAGED\n              value: gitops', 'name: HERMES_MANAGED\n              value: false')
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.statefulSet}: missing production invariant "name: HERMES_MANAGED\\n              value: gitops"`,
  )
})

test('rejects a writable managed-install marker', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    'mountPath: /opt/data/.managed\n              subPath: managed-install\n              readOnly: true',
    'mountPath: /opt/data/.managed\n              subPath: managed-install\n              readOnly: false',
  )
  expect(validateProductionContent(files).some((failure) => failure.includes('/opt/data/.managed'))).toBe(true)
})

test('rejects publication that can race the agent mirror', async () => {
  const files = await loadProductionFiles()
  files.toolchainBuildWorkflow = files.toolchainBuildWorkflow.replace('    needs: verify-agent-mirror\n', '')
  expect(validateProductionContent(files).some((failure) => failure.includes('needs: verify-agent-mirror'))).toBe(true)
})

test('rejects runtime creation of secondary profiles', async () => {
  const files = await loadProductionFiles()
  files.statefulSet = files.statefulSet.replace(
    'name: profiles\n              mountPath: /opt/data/profiles\n              readOnly: true',
    'name: profiles\n              mountPath: /opt/data/profiles\n              readOnly: false',
  )
  expect(validateProductionContent(files).some((failure) => failure.includes('/opt/data/profiles'))).toBe(true)
})

test('rejects a retired multiplex opt-out', async () => {
  const files = await loadProductionFiles()
  files.config = files.config.replace('gateway:\n', 'gateway:\n  multiplex_profiles: false\n')
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.config}: contains forbidden production term "multiplex_profiles: false"`,
  )
})

test('rejects a volume order that redirects Kargo promotion to the kubectl image', async () => {
  const files = await loadProductionFiles()
  const volume = '        - name: profiles\n          emptyDir:\n            sizeLimit: 1Mi\n'
  files.statefulSet = files.statefulSet.replace(volume, '').replace('      volumes:\n', '      volumes:\n' + volume)
  expect(validateProductionContent(files)).toContain(
    `${productionPaths.kargoStages}: missing production invariant "- key: spec.template.spec.volumes.6.image.reference"`,
  )
})
