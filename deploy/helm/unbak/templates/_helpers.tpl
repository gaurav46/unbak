{{/*
Expand the name of the chart.
*/}}
{{- define "unbak.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
Truncated at 63 chars because some Kubernetes name fields are limited to this.
*/}}
{{- define "unbak.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "unbak.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels applied to all resources.
*/}}
{{- define "unbak.labels" -}}
helm.sh/chart: {{ include "unbak.chart" . }}
app.kubernetes.io/name: {{ include "unbak.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- with .Values.commonLabels }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{/*
Server selector labels.
*/}}
{{- define "unbak.server.selectorLabels" -}}
app.kubernetes.io/name: {{ include "unbak.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: server
{{- end }}

{{/*
Server full labels.
*/}}
{{- define "unbak.server.labels" -}}
{{ include "unbak.labels" . }}
app.kubernetes.io/component: server
{{- end }}

{{/*
Worker selector labels.
*/}}
{{- define "unbak.worker.selectorLabels" -}}
app.kubernetes.io/name: {{ include "unbak.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: worker
{{- end }}

{{/*
Worker full labels.
*/}}
{{- define "unbak.worker.labels" -}}
{{ include "unbak.labels" . }}
app.kubernetes.io/component: worker
{{- end }}

{{/*
ServiceAccount name for unbak-server.
*/}}
{{- define "unbak.server.serviceAccountName" -}}
{{- if .Values.server.serviceAccount.create }}
{{- default (printf "%s-server" (include "unbak.fullname" .)) .Values.server.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.server.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
ServiceAccount name for unbak-worker.
*/}}
{{- define "unbak.worker.serviceAccountName" -}}
{{- if .Values.worker.serviceAccount.create }}
{{- default (printf "%s-worker" (include "unbak.fullname" .)) .Values.worker.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.worker.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Container image helper for server.
*/}}
{{- define "unbak.server.image" -}}
{{- $tag := default .Chart.AppVersion .Values.server.image.tag -}}
{{- if .Values.global.imageRegistry }}
{{- printf "%s/%s:%s" (trimSuffix "/" .Values.global.imageRegistry) .Values.server.image.repository $tag }}
{{- else }}
{{- printf "%s:%s" .Values.server.image.repository $tag }}
{{- end }}
{{- end }}

{{/*
Container image helper for worker.
*/}}
{{- define "unbak.worker.image" -}}
{{- $tag := default .Chart.AppVersion .Values.worker.image.tag -}}
{{- if .Values.global.imageRegistry }}
{{- printf "%s/%s:%s" (trimSuffix "/" .Values.global.imageRegistry) .Values.worker.image.repository $tag }}
{{- else }}
{{- printf "%s:%s" .Values.worker.image.repository $tag }}
{{- end }}
{{- end }}

{{/*
Enforce separate external KEK Secret reference and Risk R7 blast-radius separation
at render time (ADR 0008 & Risk R7).
*/}}
{{- define "unbak.kek.secretName" -}}
{{- $kek := required "kek.existingSecretName is required (ADR 0008 & Risk R7: supply a dedicated external KEK Secret)" .Values.kek.existingSecretName -}}
{{- if and .Values.postgres.existingSecretName (eq $kek .Values.postgres.existingSecretName) -}}
{{- fail "Risk R7 violation: kek.existingSecretName must not equal postgres.existingSecretName (keep KEK and metadata DB credentials in separate Secrets)" -}}
{{- end -}}
{{- if and .Values.worker.auth.existingSecretName (eq $kek .Values.worker.auth.existingSecretName) -}}
{{- fail "Risk R7 violation: kek.existingSecretName must not equal worker.auth.existingSecretName (keep KEK and worker auth token in separate Secrets)" -}}
{{- end -}}
{{- if and .Values.server.bootstrapApprover.enabled .Values.server.bootstrapApprover.existingSecretName (eq $kek .Values.server.bootstrapApprover.existingSecretName) -}}
{{- fail "Risk R7 violation: kek.existingSecretName must not equal server.bootstrapApprover.existingSecretName (keep KEK and bootstrap approver credentials in separate Secrets)" -}}
{{- end -}}
{{- $kek }}
{{- end }}

{{/*
Enforce dedicated external bootstrap approver Secret reference when enabled.
*/}}
{{- define "unbak.server.bootstrapApproverSecretName" -}}
{{- $secret := required "server.bootstrapApprover.existingSecretName is required when server.bootstrapApprover.enabled is true" .Values.server.bootstrapApprover.existingSecretName -}}
{{- if and .Values.kek.existingSecretName (eq $secret .Values.kek.existingSecretName) -}}
{{- fail "Risk R7 violation: server.bootstrapApprover.existingSecretName must not equal kek.existingSecretName" -}}
{{- end -}}
{{- $secret }}
{{- end }}

{{/*
Enforce external Postgres credentials Secret reference (ADR 0003).
*/}}
{{- define "unbak.postgres.secretName" -}}
{{- required "postgres.existingSecretName is required (supply a Secret containing the Postgres connection URL)" .Values.postgres.existingSecretName }}
{{- end }}

{{/*
Enforce dedicated external worker bearer-token Secret reference (independent of
KEK and Postgres Secrets).
*/}}
{{- define "unbak.worker.authSecretName" -}}
{{- $auth := required "worker.auth.existingSecretName is required (supply a dedicated Secret containing the worker bearer token)" .Values.worker.auth.existingSecretName -}}
{{- if and .Values.kek.existingSecretName (eq $auth .Values.kek.existingSecretName) -}}
{{- fail "Risk R7 violation: worker.auth.existingSecretName must not equal kek.existingSecretName" -}}
{{- end -}}
{{- if and .Values.postgres.existingSecretName (eq $auth .Values.postgres.existingSecretName) -}}
{{- fail "Blast-radius violation: worker.auth.existingSecretName must not equal postgres.existingSecretName" -}}
{{- end -}}
{{- $auth }}
{{- end }}

{{/*
Validate that kek.mountPath and worker.auth.mountPath are absolute file paths
(no trailing slash) and live in non-overlapping sibling directories. Both
Secrets are mounted read-only from their parent directory without subPath
(preserving atomic kubelet secret rotation), so identical or nested parent
directories cause kubelet mount failures at startup.
*/}}
{{- define "unbak.validateSecretMountPaths" -}}
{{- $kekPath := required "kek.mountPath must not be empty" .Values.kek.mountPath -}}
{{- $authPath := required "worker.auth.mountPath must not be empty" .Values.worker.auth.mountPath -}}
{{- if or (not (hasPrefix "/" $kekPath)) (hasSuffix "/" $kekPath) (eq (clean $kekPath) "/") -}}
{{- fail (printf "Invalid kek.mountPath (%s): must be an absolute file path without a trailing slash" $kekPath) -}}
{{- end -}}
{{- if or (not (hasPrefix "/" $authPath)) (hasSuffix "/" $authPath) (eq (clean $authPath) "/") -}}
{{- fail (printf "Invalid worker.auth.mountPath (%s): must be an absolute file path without a trailing slash" $authPath) -}}
{{- end -}}
{{- $kekDir := dir (clean $kekPath) -}}
{{- $authDir := dir (clean $authPath) -}}
{{- $kekPrefix := printf "%s/" (trimSuffix "/" $kekDir) -}}
{{- $authPrefix := printf "%s/" (trimSuffix "/" $authDir) -}}
{{- if or (eq $kekDir $authDir) (hasPrefix $kekPrefix $authDir) (hasPrefix $authPrefix $kekDir) -}}
{{- fail (printf "Secret mount path collision: kek.mountPath parent directory (%s) and worker.auth.mountPath parent directory (%s) must not be identical or nested inside each other because both Secrets are mounted read-only without subPath. Configure sibling directories such as kek.mountPath=/run/secrets/unbak/kek/kek.json and worker.auth.mountPath=/run/secrets/unbak/worker/token." $kekDir $authDir) -}}
{{- end -}}
{{- if .Values.server.bootstrapApprover.enabled -}}
{{- $approverPath := required "server.bootstrapApprover.mountPath must not be empty when server.bootstrapApprover.enabled is true" .Values.server.bootstrapApprover.mountPath -}}
{{- if or (not (hasPrefix "/" $approverPath)) (hasSuffix "/" $approverPath) (eq (clean $approverPath) "/") -}}
{{- fail (printf "Invalid server.bootstrapApprover.mountPath (%s): must be an absolute file path without a trailing slash" $approverPath) -}}
{{- end -}}
{{- $approverDir := dir (clean $approverPath) -}}
{{- $approverPrefix := printf "%s/" (trimSuffix "/" $approverDir) -}}
{{- if or (eq $kekDir $approverDir) (hasPrefix $kekPrefix $approverDir) (hasPrefix $approverPrefix $kekDir) -}}
{{- fail (printf "Secret mount path collision: kek.mountPath parent directory (%s) and server.bootstrapApprover.mountPath parent directory (%s) must not be identical or nested inside each other because both Secrets are mounted read-only without subPath." $kekDir $approverDir) -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
Validate worker numeric CLI arguments at render time:
- worker.byteBudgetBytes must be within [1, 4294967295] (unbak_core::MAX_BUDGET_CAPACITY = u32::MAX)
  so ByteBudget::new does not fail on startup.
- worker.concurrency.leasePollIntervalSeconds must be >= 0.001 so --poll-interval-ms >= 1.
*/}}
{{- define "unbak.validateWorkerConfig" -}}
{{- $budget := int64 .Values.worker.byteBudgetBytes -}}
{{- if or (lt $budget (int64 1)) (gt $budget (int64 4294967295)) -}}
{{- fail (printf "Invalid worker.byteBudgetBytes (%d): must be between 1 and 4294967295 (unbak_core::MAX_BUDGET_CAPACITY)" $budget) -}}
{{- end -}}
{{- $pollSecs := float64 .Values.worker.concurrency.leasePollIntervalSeconds -}}
{{- $pollMs := int64 (round (mulf $pollSecs 1000) 0) -}}
{{- if or (lt $pollSecs (float64 0.001)) (lt $pollMs (int64 1)) -}}
{{- fail (printf "Invalid worker.concurrency.leasePollIntervalSeconds (%v): must be >= 0.001 so --poll-interval-ms renders >= 1" .Values.worker.concurrency.leasePollIntervalSeconds) -}}
{{- end -}}
{{- end }}

{{/*
Compute cloud workload identity annotations for the worker ServiceAccount.
*/}}
{{- define "unbak.worker.workloadIdentityAnnotations" -}}
{{- $wi := .Values.sinks.objectStore.workloadIdentity -}}
{{- $merged := dict -}}
{{- with .Values.commonAnnotations -}}
  {{- $merged = merge $merged (deepCopy .) -}}
{{- end -}}
{{- with .Values.worker.serviceAccount.annotations -}}
  {{- $merged = merge $merged (deepCopy .) -}}
{{- end -}}
{{- if $wi.awsRoleArn -}}
  {{- $_ := set $merged "eks.amazonaws.com/role-arn" $wi.awsRoleArn -}}
{{- end -}}
{{- if $wi.gcpServiceAccount -}}
  {{- $_ := set $merged "iam.gke.io/gcp-service-account" $wi.gcpServiceAccount -}}
{{- end -}}
{{- if $wi.azureClientId -}}
  {{- $_ := set $merged "azure.workload.identity/client-id" $wi.azureClientId -}}
{{- end -}}
{{- if $merged -}}
{{ toYaml $merged }}
{{- end -}}
{{- end }}

{{/*
Render NetworkPolicy `to` peer entries from a config map with `cidrs`,
`namespaceSelector`, and `podSelector`.
*/}}
{{- define "unbak.networkPolicy.peers" -}}
{{- if . }}
{{- range .cidrs }}
- ipBlock:
    cidr: {{ required "networkPolicy peer ipBlock.cidr must not be empty" .cidr | quote }}
    {{- if .except }}
    except:
      {{- range .except }}
      - {{ . | quote }}
      {{- end }}
    {{- end }}
{{- end }}
{{- if or .namespaceSelector .podSelector }}
{{- $selectorPeer := dict }}
{{- if .namespaceSelector }}
  {{- $_ := set $selectorPeer "namespaceSelector" .namespaceSelector }}
{{- end }}
{{- if .podSelector }}
  {{- $_ := set $selectorPeer "podSelector" .podSelector }}
{{- end }}
{{ list $selectorPeer | toYaml | trim }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Render NetworkPolicy `to` peer entries and fail closed if no explicit peer
(`cidrs`, `namespaceSelector`, or `podSelector`) is configured.
Expects a dict with:
  - config: peer map (`cidrs`, `namespaceSelector`, `podSelector`)
  - path: values path shown in the error message (e.g. "networkPolicy.postgres")
  - hint: optional guidance on how to disable the egress rule
*/}}
{{- define "unbak.networkPolicy.requirePeers" -}}
{{- $rendered := include "unbak.networkPolicy.peers" .config | trim -}}
{{- if not $rendered -}}
  {{- $msg := printf "%s must configure at least one peer (`cidrs`, `namespaceSelector`, or `podSelector`) when networkPolicy.enabled is true" .path -}}
  {{- if .hint -}}
    {{- $msg = printf "%s (%s)" $msg .hint -}}
  {{- end -}}
  {{- fail $msg -}}
{{- end -}}
{{- $rendered -}}
{{- end }}
