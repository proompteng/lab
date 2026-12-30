{{- define "agents.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agents.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "agents.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agents.labels" -}}
app.kubernetes.io/name: {{ include "agents.name" . }}
helm.sh/chart: {{ include "agents.chart" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "agents.selectorLabels" -}}
app.kubernetes.io/name: {{ include "agents.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "agents.controllersName" -}}
{{- printf "%s-controllers" (include "agents.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agents.controllersSelectorLabels" -}}
app.kubernetes.io/name: {{ include "agents.controllersName" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "agents.agentsShellName" -}}
{{- printf "%s-shell" (include "agents.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agents.agentsShellSelectorLabels" -}}
app.kubernetes.io/name: {{ include "agents.agentsShellName" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: agents-shell
{{- end -}}

{{- define "agents.podDisruptionBudgetAvailability" -}}
{{- if and (hasKey . "maxUnavailable") (ne (toString .maxUnavailable) "") -}}
maxUnavailable: {{ .maxUnavailable | toJson }}
{{- else -}}
minAvailable: {{ dig "minAvailable" 1 . | toJson }}
{{- end -}}
{{- end -}}

{{- define "agents.rolloutChecksumAnnotations" -}}
{{- if not .Values.rolloutChecksums.enabled -}}
{{- else -}}
{{- $namespace := .Values.namespaceOverride | default .Release.Namespace -}}
{{- $annotations := dict -}}
{{- $dbSecretAnnotationKey := "" -}}

{{- if and .Values.database.createSecret.enabled .Values.database.url -}}
{{- $dbSecretName := include "agents.databaseSecretName" . }}
{{- $dbSecretAnnotationKey = include "agents.rolloutChecksumAnnotationKey" (dict "kind" "secret" "namespace" $namespace "name" $dbSecretName) -}}
{{- $annotations = set $annotations $dbSecretAnnotationKey (sha256sum .Values.database.url) -}}
{{- end -}}

{{- range .Values.rolloutChecksums.secrets -}}
{{- $secretName := .name | trim -}}
{{- $checksum := .checksum | trim -}}
{{- if and $secretName $checksum -}}
{{- $secretNamespace := default $namespace .namespace -}}
{{- $secretAnnotationKey := include "agents.rolloutChecksumAnnotationKey" (dict "kind" "secret" "namespace" $secretNamespace "name" $secretName) -}}
{{- if ne $secretAnnotationKey $dbSecretAnnotationKey -}}
{{- $annotations = set $annotations $secretAnnotationKey $checksum -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- range .Values.rolloutChecksums.configMaps -}}
{{- $configMapName := .name | trim -}}
{{- $checksum := .checksum | trim -}}
{{- if and $configMapName $checksum -}}
{{- $configMapNamespace := default $namespace .namespace -}}
{{- $configMapAnnotationKey := include "agents.rolloutChecksumAnnotationKey" (dict "kind" "configmap" "namespace" $configMapNamespace "name" $configMapName) -}}
{{- $annotations = set $annotations $configMapAnnotationKey $checksum -}}
{{- end -}}
{{- end -}}

{{- if gt (len $annotations) 0 -}}
{{- range $annotationKey := sortAlpha (keys $annotations) -}}
{{- printf "%s: %s\n" $annotationKey (index $annotations $annotationKey | quote) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "agents.rolloutChecksumAnnotationKey" -}}
{{- $kind := .kind | trim -}}
{{- $namespace := .namespace | default "" | trim -}}
{{- $name := .name | default "" | trim -}}
{{- $identityHash := sha256sum (printf "%s:%s/%s" $kind $namespace $name) | trunc 24 -}}
{{- printf "agents.proompteng.ai/checksum-%s-%s" $kind $identityHash -}}
{{- end -}}

{{- define "agents.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- if .Values.serviceAccount.name -}}
{{- .Values.serviceAccount.name -}}
{{- else -}}
{{- printf "%s-sa" (include "agents.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "agents.runnerServiceAccountName" -}}
{{- if .Values.runnerServiceAccount.name -}}
{{- .Values.runnerServiceAccount.name -}}
{{- else if .Values.runnerServiceAccount.create -}}
{{- printf "%s-runner" (include "agents.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "agents.agentsShellServiceAccountName" -}}
{{- if .Values.agentsShell.serviceAccount.name -}}
{{- .Values.agentsShell.serviceAccount.name -}}
{{- else if .Values.agentsShell.serviceAccount.create -}}
{{- printf "%s-shell" (include "agents.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- default "default" .Values.agentsShell.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "agents.agentsShellWorkspaceClaimName" -}}
{{- if .Values.agentsShell.workspace.existingClaim -}}
{{- .Values.agentsShell.workspace.existingClaim -}}
{{- else if .Values.agentsShell.workspace.claimName -}}
{{- .Values.agentsShell.workspace.claimName -}}
{{- else -}}
{{- printf "%s-workspace" (include "agents.agentsShellName" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "agents.databaseSecretName" -}}
{{- if .Values.database.createSecret.enabled -}}
{{- if .Values.database.createSecret.name -}}
{{- .Values.database.createSecret.name -}}
{{- else -}}
{{- printf "%s-db" (include "agents.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- else -}}
{{- .Values.database.secretRef.name -}}
{{- end -}}
{{- end -}}

{{- define "agents.databaseSecretKey" -}}
{{- if .Values.database.createSecret.enabled -}}
url
{{- else -}}
{{- .Values.database.secretRef.key | default "url" -}}
{{- end -}}
{{- end -}}

{{- define "agents.controllerNamespaces" -}}
{{- $namespaces := .Values.controller.namespaces | default (list) -}}
{{- if or (not $namespaces) (eq (len $namespaces) 0) -}}
{{- $namespaces = list (.Values.namespaceOverride | default .Release.Namespace) -}}
{{- end -}}
{{- join "," $namespaces -}}
{{- end -}}

{{- define "agents.orchestrationNamespaces" -}}
{{- $namespaces := .Values.orchestrationController.namespaces | default (list) -}}
{{- if or (not $namespaces) (eq (len $namespaces) 0) -}}
{{- $namespaces = list (.Values.namespaceOverride | default .Release.Namespace) -}}
{{- end -}}
{{- join "," $namespaces -}}
{{- end -}}

{{- define "agents.memoryMcpNamespaces" -}}
{{- if .Values.memoryMcpGateway.namespaces -}}
{{- join "," .Values.memoryMcpGateway.namespaces -}}
{{- else -}}
{{- include "agents.controllerNamespaces" . -}}
{{- end -}}
{{- end -}}

{{- define "agents.deploymentMcpNamespaces" -}}
{{- if .Values.deploymentMcpGateway.namespaces -}}
{{- join "," .Values.deploymentMcpGateway.namespaces -}}
{{- else -}}
{{- include "agents.controllerNamespaces" . -}}
{{- end -}}
{{- end -}}

{{- define "agents.additionalMcpGatewayRoles" -}}
{{- range $namespace, $providers := .bindings }}
{{- if ne $namespace $.gatewayNamespace }}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: {{ $.gateway }}
  namespace: {{ $namespace }}
rules:
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get"]
  - apiGroups: ["batch"]
    resources: ["jobs"]
    verbs: ["get"]
  - apiGroups: ["agents.proompteng.ai"]
    resources: ["agentruns", "agents"]
    verbs: ["get"]
  - apiGroups: ["agents.proompteng.ai"]
    resources: ["agentproviders"]
    resourceNames: {{ keys $providers | sortAlpha | toJson }}
    verbs: ["get"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: {{ $.gateway }}
  namespace: {{ $namespace }}
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: {{ $.gateway }}
subjects:
  - kind: ServiceAccount
    name: {{ $.gateway }}
    namespace: {{ $.gatewayNamespace }}
{{- end }}
{{- end }}
{{- end }}

{{- define "agents.additionalMcpGatewayIngress" -}}
{{- range $namespace, $providers := . }}
- namespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: {{ $namespace }}
  podSelector:
    matchExpressions:
      - key: agents.proompteng.ai/provider
        operator: In
        values: {{ keys $providers | sortAlpha | toJson }}
{{- end }}
{{- end }}

{{- define "agents.supportingNamespaces" -}}
{{- $namespaces := .Values.supportingController.namespaces | default (list) -}}
{{- if or (not $namespaces) (eq (len $namespaces) 0) -}}
{{- $namespaces = list (.Values.namespaceOverride | default .Release.Namespace) -}}
{{- end -}}
{{- join "," $namespaces -}}
{{- end -}}

{{- define "agents.swarmName" -}}
{{- printf "%s-swarm" (include "agents.fullname" . | trunc 57 | trimSuffix "-") -}}
{{- end -}}

{{- define "agents.swarmSelectorLabels" -}}
app.kubernetes.io/name: agents-swarm
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "agents.memoryMcpName" -}}
{{- printf "%s-memory-mcp-gateway" (include "agents.fullname" . | trunc 30 | trimSuffix "-") -}}
{{- end -}}

{{- define "agents.deploymentMcpName" -}}
{{- printf "%s-deployment-mcp-gateway" (include "agents.fullname" . | trunc 24 | trimSuffix "-") -}}
{{- end -}}

{{- define "agents.providerAdmissionName" -}}
{{- printf "%s-provider-admission" (include "agents.fullname" . | trunc 45 | trimSuffix "-") -}}
{{- end -}}

{{- define "agents.providerAdmissionSelectorLabels" -}}
app.kubernetes.io/name: {{ include "agents.providerAdmissionName" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "agents.providerAdmissionNamespaces" -}}
{{- $namespaces := .Values.providerAuthorization.webhook.namespaces | default (list) -}}
{{- if or (not $namespaces) (eq (len $namespaces) 0) -}}
{{- include "agents.controllerNamespaces" . -}}
{{- else -}}
{{- join "," $namespaces -}}
{{- end -}}
{{- end -}}
