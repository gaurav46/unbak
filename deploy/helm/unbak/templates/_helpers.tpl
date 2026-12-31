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
Shared container image helper.
Expects a dict with:
  - root: top-level chart context (`.`)
  - image: component image map (`.Values.server.image` or `.Values.worker.image`)
When `global.imageRegistry` is set, any leading registry host segment (containing
`.`, containing `:`, or equal to `localhost`) in a multi-segment `image.repository`
is stripped before prepending `global.imageRegistry`.
*/}}
{{- define "unbak.image" -}}
{{- $tag := default .root.Chart.AppVersion .image.tag -}}
{{- $repo := regexReplaceAll "^/+" .image.repository "" -}}
{{- $registry := "" -}}
{{- if .root.Values.global -}}
{{- $registry = regexReplaceAll "/+$" (default "" .root.Values.global.imageRegistry) "" -}}
{{- end -}}
{{- if $registry -}}
{{- $parts := splitList "/" $repo -}}
{{- if gt (len $parts) 1 -}}
{{- $first := first $parts -}}
{{- if or (contains "." $first) (contains ":" $first) (eq $first "localhost") -}}
{{- $repo = regexReplaceAll "^/+" (join "/" (rest $parts)) "" -}}
{{- end -}}
{{- end -}}
{{- printf "%s/%s:%s" $registry $repo $tag }}
{{- else -}}
{{- printf "%s:%s" $repo $tag }}
{{- end -}}
{{- end }}

{{/*
Container image helper for server.
*/}}
{{- define "unbak.server.image" -}}
{{- include "unbak.image" (dict "root" . "image" .Values.server.image) }}
{{- end }}

{{/*
Container image helper for worker.
*/}}
{{- define "unbak.worker.image" -}}
{{- include "unbak.image" (dict "root" . "image" .Values.worker.image) }}
{{- end }}

{{/*
Normalized public console origin for unbak-server --public-url (strips trailing slashes).
*/}}
{{- define "unbak.server.publicUrl" -}}
{{- if .Values.server.publicUrl -}}
{{- regexReplaceAll "/+$" .Values.server.publicUrl "" -}}
{{- end -}}
{{- end }}

{{/*
Enforce server runtime guards while InMemoryStore is the active backend:
- server.bootstrap.admin.existingSecretName must be set (unless server.bootstrap.allowEmptyAdmin is true)
  so operators and workers can authenticate via POST /api/auth/login.
- server.replicaCount must not exceed 1 while InMemoryStore is active (unless
  server.allowMultiReplicaInMemory is explicitly set to true for testing).
*/}}
{{- define "unbak.validateServerConfig" -}}
{{- $replicas := int64 .Values.server.replicaCount -}}
{{- if and (gt $replicas (int64 1)) (not .Values.server.allowMultiReplicaInMemory) -}}
{{- fail (printf "Invalid server.replicaCount (%d): unbak-server currently uses InMemoryStore (state and ML-DSA-65 sessions are not shared across replicas). Set server.replicaCount=1, or set server.allowMultiReplicaInMemory=true explicitly for testing." $replicas) -}}
{{- end -}}
{{- if and (not .Values.server.bootstrap.admin.existingSecretName) (not .Values.server.bootstrap.allowEmptyAdmin) -}}
{{- fail "server.bootstrap.admin.existingSecretName is required while InMemoryStore is active so operators and workers can authenticate via POST /api/auth/login (supply a dedicated bootstrap admin password Secret, or set server.bootstrap.allowEmptyAdmin=true for testing)." -}}
{{- end -}}
{{- if and .Values.server.bootstrap.admin.existingSecretName (not .Values.server.bootstrap.admin.user) -}}
{{- fail "server.bootstrap.admin.user must not be empty when server.bootstrap.admin.existingSecretName is set" -}}
{{- end -}}
{{- if and .Values.server.bootstrap.approver.existingSecretName (not .Values.server.bootstrap.approver.user) -}}
{{- fail "server.bootstrap.approver.user must not be empty when server.bootstrap.approver.existingSecretName is set" -}}
{{- end -}}
{{- if and .Values.server.bootstrap.worker.existingSecretName (not .Values.server.bootstrap.worker.user) -}}
{{- fail "server.bootstrap.worker.user must not be empty when server.bootstrap.worker.existingSecretName is set" -}}
{{- end -}}
{{- if .Values.server.publicUrl -}}
{{- if not (kindIs "string" .Values.server.publicUrl) -}}
{{- fail "server.publicUrl must be a string" -}}
{{- end -}}
{{- if not (trim .Values.server.publicUrl) -}}
{{- fail "server.publicUrl must not be whitespace-only (leave empty to unset)" -}}
{{- end -}}
{{- $publicUrl := include "unbak.server.publicUrl" . -}}
{{- if not (regexMatch "^https?://(\\[[0-9A-Fa-f:.]+\\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?$" $publicUrl) -}}
{{- fail (printf "Invalid server.publicUrl %q: expected an http:// or https:// origin (host or [ipv6] with optional :port) without path, query, fragment, userinfo, whitespace, or backslash (e.g. https://console.example.com)" .Values.server.publicUrl) -}}
{{- end -}}
{{- $authority := regexReplaceAll "^https?://" $publicUrl "" -}}
{{- if regexMatch ":[0-9]{1,5}$" $authority -}}
{{- $port := int64 (trimPrefix ":" (regexFind ":[0-9]{1,5}$" $authority)) -}}
{{- if or (lt $port (int64 1)) (gt $port (int64 65535)) -}}
{{- fail (printf "Invalid server.publicUrl %q: port must be between 1 and 65535" .Values.server.publicUrl) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
Enforce Risk R7 blast-radius Secret-name separation across KEK, Postgres,
worker auth, server bootstrap, OIDC, and HashiCorp Vault Secrets at render time
(ADR 0008 & Risk R7).
*/}}
{{- define "unbak.validateSecretNames" -}}
{{- $secrets := list -}}
{{- if .Values.kek.existingSecretName -}}
  {{- $secrets = append $secrets (dict "path" "kek.existingSecretName" "name" .Values.kek.existingSecretName) -}}
{{- end -}}
{{- if .Values.postgres.existingSecretName -}}
  {{- $secrets = append $secrets (dict "path" "postgres.existingSecretName" "name" .Values.postgres.existingSecretName) -}}
{{- end -}}
{{- if .Values.worker.auth.existingSecretName -}}
  {{- $secrets = append $secrets (dict "path" "worker.auth.existingSecretName" "name" .Values.worker.auth.existingSecretName) -}}
{{- end -}}
{{- if .Values.server.bootstrap.admin.existingSecretName -}}
  {{- $secrets = append $secrets (dict "path" "server.bootstrap.admin.existingSecretName" "name" .Values.server.bootstrap.admin.existingSecretName) -}}
{{- end -}}
{{- if .Values.server.bootstrap.approver.existingSecretName -}}
  {{- $secrets = append $secrets (dict "path" "server.bootstrap.approver.existingSecretName" "name" .Values.server.bootstrap.approver.existingSecretName) -}}
{{- end -}}
{{- if .Values.server.bootstrap.worker.existingSecretName -}}
  {{- $secrets = append $secrets (dict "path" "server.bootstrap.worker.existingSecretName" "name" .Values.server.bootstrap.worker.existingSecretName) -}}
{{- end -}}
{{- if and .Values.oidc .Values.oidc.enabled .Values.oidc.existingSecretName -}}
  {{- $secrets = append $secrets (dict "path" "oidc.existingSecretName" "name" .Values.oidc.existingSecretName) -}}
{{- end -}}
{{- if and .Values.externalSecretStores .Values.externalSecretStores.hashicorpVault .Values.externalSecretStores.hashicorpVault.enabled .Values.externalSecretStores.hashicorpVault.existingTokenSecretName -}}
  {{- $secrets = append $secrets (dict "path" "externalSecretStores.hashicorpVault.existingTokenSecretName" "name" .Values.externalSecretStores.hashicorpVault.existingTokenSecretName) -}}
{{- end -}}
{{- range $i, $a := $secrets -}}
  {{- range $j, $b := $secrets -}}
    {{- if and (lt $i $j) (eq $a.name $b.name) -}}
      {{- if or (eq $a.path "kek.existingSecretName") (eq $b.path "kek.existingSecretName") -}}
        {{- fail (printf "Risk R7 violation: %s must not equal %s (keep KEK in a dedicated Secret separate from Postgres, bootstrap, worker auth, OIDC, and Vault Secrets)" $a.path $b.path) -}}
      {{- else -}}
        {{- fail (printf "Blast-radius violation (Risk R7): %s must not equal %s (keep Postgres, bootstrap, worker auth, OIDC, and Vault credentials in separate Secrets)" $a.path $b.path) -}}
      {{- end -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- end }}

{{/*
Enforce separate external KEK Secret reference and Risk R7 blast-radius separation
at render time (ADR 0008 & Risk R7).
*/}}
{{- define "unbak.kek.secretName" -}}
{{- $kek := required "kek.existingSecretName is required (ADR 0008 & Risk R7: supply a dedicated external KEK Secret)" .Values.kek.existingSecretName -}}
{{- include "unbak.validateSecretNames" . -}}
{{- $kek }}
{{- end }}

{{/*
Enforce external Postgres credentials Secret reference (ADR 0003).
*/}}
{{- define "unbak.postgres.secretName" -}}
{{- $pg := required "postgres.existingSecretName is required (supply a Secret containing the Postgres connection URL)" .Values.postgres.existingSecretName -}}
{{- include "unbak.validateSecretNames" . -}}
{{- $pg }}
{{- end }}

{{/*
Enforce dedicated external worker auth Secret reference (independent of KEK,
Postgres, and bootstrap Secrets).
*/}}
{{- define "unbak.worker.authSecretName" -}}
{{- $auth := required "worker.auth.existingSecretName is required (supply a dedicated Secret containing worker credentials or bearer token)" .Values.worker.auth.existingSecretName -}}
{{- include "unbak.validateSecretNames" . -}}
{{- $auth }}
{{- end }}

{{/*
Resolve the Secret key name for worker.auth based on worker.auth.mode when
worker.auth.keyName is left empty.
*/}}
{{- define "unbak.worker.authSecretKey" -}}
{{- if .Values.worker.auth.keyName -}}
{{- .Values.worker.auth.keyName }}
{{- else if eq .Values.worker.auth.mode "tokenFile" -}}
token
{{- else -}}
password
{{- end -}}
{{- end }}

{{/*
Enforce dedicated bootstrap admin password Secret reference (independent of KEK,
Postgres, worker auth, and approver Secrets).
*/}}
{{- define "unbak.server.bootstrapAdminSecretName" -}}
{{- $secret := required "server.bootstrap.admin.existingSecretName is required" .Values.server.bootstrap.admin.existingSecretName -}}
{{- include "unbak.validateSecretNames" . -}}
{{- $secret }}
{{- end }}

{{/*
Enforce dedicated bootstrap approver password Secret reference (independent of
KEK, Postgres, worker auth, admin, and worker Secrets).
*/}}
{{- define "unbak.server.bootstrapApproverSecretName" -}}
{{- $secret := required "server.bootstrap.approver.existingSecretName is required" .Values.server.bootstrap.approver.existingSecretName -}}
{{- include "unbak.validateSecretNames" . -}}
{{- $secret }}
{{- end }}

{{/*
Enforce dedicated bootstrap worker password Secret reference (independent of
KEK, Postgres, worker auth, admin, and approver Secrets).
*/}}
{{- define "unbak.server.bootstrapWorkerSecretName" -}}
{{- $secret := required "server.bootstrap.worker.existingSecretName is required" .Values.server.bootstrap.worker.existingSecretName -}}
{{- include "unbak.validateSecretNames" . -}}
{{- $secret }}
{{- end }}

{{/*
Enforce dedicated OIDC client secret reference when oidc.enabled is true
(independent of KEK, Postgres, worker auth, bootstrap, and Vault Secrets).
*/}}
{{- define "unbak.oidc.secretName" -}}
{{- $secret := required "oidc.existingSecretName is required when oidc.enabled is true" .Values.oidc.existingSecretName -}}
{{- include "unbak.validateSecretNames" . -}}
{{- $secret }}
{{- end }}

{{/*
Validate that all active Secret mount paths (kek, worker.auth, any enabled
server.bootstrap accounts, and HashiCorp Vault token mounts) are absolute file
paths (no trailing slash) and live in non-overlapping sibling directories. All
Secrets are mounted read-only from their parent directory without subPath
(preserving atomic kubelet secret rotation), so identical or nested parent
directories cause kubelet mount failures at startup.
*/}}
{{- define "unbak.validateSecretMountPaths" -}}
{{- $mounts := list
  (dict "key" "kek.mountPath" "path" (required "kek.mountPath must not be empty" .Values.kek.mountPath))
  (dict "key" "worker.auth.mountPath" "path" (required "worker.auth.mountPath must not be empty" .Values.worker.auth.mountPath))
-}}
{{- if .Values.server.bootstrap.admin.existingSecretName -}}
  {{- $mounts = append $mounts (dict "key" "server.bootstrap.admin.mountPath" "path" (required "server.bootstrap.admin.mountPath must not be empty when server.bootstrap.admin.existingSecretName is set" .Values.server.bootstrap.admin.mountPath)) -}}
{{- end -}}
{{- if .Values.server.bootstrap.approver.existingSecretName -}}
  {{- $mounts = append $mounts (dict "key" "server.bootstrap.approver.mountPath" "path" (required "server.bootstrap.approver.mountPath must not be empty when server.bootstrap.approver.existingSecretName is set" .Values.server.bootstrap.approver.mountPath)) -}}
{{- end -}}
{{- if .Values.server.bootstrap.worker.existingSecretName -}}
  {{- $mounts = append $mounts (dict "key" "server.bootstrap.worker.mountPath" "path" (required "server.bootstrap.worker.mountPath must not be empty when server.bootstrap.worker.existingSecretName is set" .Values.server.bootstrap.worker.mountPath)) -}}
{{- end -}}
{{- if and .Values.externalSecretStores .Values.externalSecretStores.hashicorpVault .Values.externalSecretStores.hashicorpVault.enabled .Values.externalSecretStores.hashicorpVault.existingTokenSecretName -}}
  {{- $mounts = append $mounts (dict "key" "externalSecretStores.hashicorpVault.tokenMountPath" "path" (required "externalSecretStores.hashicorpVault.tokenMountPath must not be empty when externalSecretStores.hashicorpVault.existingTokenSecretName is set" .Values.externalSecretStores.hashicorpVault.tokenMountPath)) -}}
{{- end -}}
{{- $dirs := list -}}
{{- range $m := $mounts -}}
  {{- $p := $m.path -}}
  {{- if or (not (hasPrefix "/" $p)) (hasSuffix "/" $p) (eq (clean $p) "/") -}}
    {{- fail (printf "Invalid %s (%s): must be an absolute file path without a trailing slash" $m.key $p) -}}
  {{- end -}}
  {{- $dirs = append $dirs (dict "key" $m.key "dir" (dir (clean $p))) -}}
{{- end -}}
{{- range $i, $a := $dirs -}}
  {{- range $j, $b := $dirs -}}
    {{- if lt $i $j -}}
      {{- $aPrefix := printf "%s/" (trimSuffix "/" $a.dir) -}}
      {{- $bPrefix := printf "%s/" (trimSuffix "/" $b.dir) -}}
      {{- if or (eq $a.dir $b.dir) (hasPrefix $aPrefix $b.dir) (hasPrefix $bPrefix $a.dir) -}}
        {{- fail (printf "Secret mount path collision: %s parent directory (%s) and %s parent directory (%s) must not be identical or nested inside each other because all Secrets are mounted read-only without subPath. Configure distinct sibling directories under /run/secrets/unbak/." $a.key $a.dir $b.key $b.dir) -}}
      {{- end -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- end }}

{{/*
Validate worker authentication mode and numeric CLI arguments at render time:
- worker.auth.mode must be "credentials" or "tokenFile" (the credentials username is resolved by
  "unbak.worker.authUsername").
- When oidc.enabled and oidc.requireSsoAuth are both true and worker.auth.mode is "credentials",
  a dedicated worker service account (server.bootstrap.worker.existingSecretName) must be configured
  and unbak.worker.authUsername must resolve to server.bootstrap.worker.user (not admin or approver);
  otherwise workers must use worker.auth.mode="tokenFile".
- worker.byteBudgetBytes must be within [1, 4294967295] (unbak_core::MAX_BUDGET_CAPACITY = u32::MAX)
  so ByteBudget::new does not fail on startup.
- worker.concurrency.leasePollIntervalSeconds must be >= 0.001 so --poll-interval-ms >= 1.
*/}}
{{- define "unbak.validateWorkerConfig" -}}
{{- $mode := .Values.worker.auth.mode -}}
{{- if and (ne $mode "credentials") (ne $mode "tokenFile") -}}
{{- fail (printf "Invalid worker.auth.mode (%v): must be \"credentials\" or \"tokenFile\"" $mode) -}}
{{- end -}}
{{- if and .Values.oidc .Values.oidc.enabled .Values.oidc.requireSsoAuth (eq $mode "credentials") -}}
{{- $workerBootstrapSecret := .Values.server.bootstrap.worker.existingSecretName -}}
{{- $workerBootstrapUser := .Values.server.bootstrap.worker.user -}}
{{- $authUsername := include "unbak.worker.authUsername" . -}}
{{- if not $workerBootstrapSecret -}}
{{- fail "Invalid worker authentication for oidc.requireSsoAuth=true: when worker.auth.mode is \"credentials\", unbak-server rejects non-service-account password logins with HTTP 403. Configure a dedicated worker service account via server.bootstrap.worker.existingSecretName (and store the same password in worker.auth.existingSecretName), or set worker.auth.mode=tokenFile." -}}
{{- end -}}
{{- if or (not $workerBootstrapUser) (ne $authUsername $workerBootstrapUser) (eq $authUsername "admin") (eq $authUsername .Values.server.bootstrap.admin.user) (eq $authUsername .Values.server.bootstrap.approver.user) -}}
{{- fail (printf "Invalid worker authentication for oidc.requireSsoAuth=true: resolved worker username %q must match server.bootstrap.worker.user (%q) and must not be a non-service account (\"admin\", %q, or %q). Configure server.bootstrap.worker.existingSecretName with worker.auth.username matching server.bootstrap.worker.user, or set worker.auth.mode=tokenFile." $authUsername $workerBootstrapUser .Values.server.bootstrap.admin.user .Values.server.bootstrap.approver.user) -}}
{{- end -}}
{{- end -}}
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
Compute cloud workload identity annotations for the server ServiceAccount.
*/}}
{{- define "unbak.server.workloadIdentityAnnotations" -}}
{{- $merged := dict -}}
{{- with .Values.commonAnnotations -}}
  {{- $merged = merge $merged (deepCopy .) -}}
{{- end -}}
{{- with .Values.server.serviceAccount.annotations -}}
  {{- $merged = merge $merged (deepCopy .) -}}
{{- end -}}
{{- with .Values.externalSecretStores -}}
  {{- if and .awsSecretsManager .awsSecretsManager.enabled .awsSecretsManager.awsRoleArn -}}
    {{- $_ := set $merged "eks.amazonaws.com/role-arn" .awsSecretsManager.awsRoleArn -}}
  {{- end -}}
  {{- if and .gcpSecretManager .gcpSecretManager.enabled .gcpSecretManager.gcpServiceAccount -}}
    {{- $_ := set $merged "iam.gke.io/gcp-service-account" .gcpSecretManager.gcpServiceAccount -}}
  {{- end -}}
  {{- if and .azureKeyVault .azureKeyVault.enabled .azureKeyVault.azureClientId -}}
    {{- $_ := set $merged "azure.workload.identity/client-id" .azureKeyVault.azureClientId -}}
  {{- end -}}
{{- end -}}
{{- if $merged -}}
{{ toYaml $merged }}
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
{{- with .Values.externalSecretStores -}}
  {{- if and .awsSecretsManager .awsSecretsManager.enabled .awsSecretsManager.awsRoleArn -}}
    {{- $_ := set $merged "eks.amazonaws.com/role-arn" .awsSecretsManager.awsRoleArn -}}
  {{- end -}}
  {{- if and .gcpSecretManager .gcpSecretManager.enabled .gcpSecretManager.gcpServiceAccount -}}
    {{- $_ := set $merged "iam.gke.io/gcp-service-account" .gcpSecretManager.gcpServiceAccount -}}
  {{- end -}}
  {{- if and .azureKeyVault .azureKeyVault.enabled .azureKeyVault.azureClientId -}}
    {{- $_ := set $merged "azure.workload.identity/client-id" .azureKeyVault.azureClientId -}}
  {{- end -}}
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
Return "true" when any optional externalSecretStores.* backend is enabled.
*/}}
{{- define "unbak.externalSecretStores.anyEnabled" -}}
{{- with .Values.externalSecretStores -}}
{{- if or (and .awsSecretsManager .awsSecretsManager.enabled) (and .gcpSecretManager .gcpSecretManager.enabled) (and .azureKeyVault .azureKeyVault.enabled) (and .hashicorpVault .hashicorpVault.enabled) -}}
true
{{- end -}}
{{- end -}}
{{- end }}

{{/*
Validate an http:// or https:// URL value (host or [ipv6], optional :port in 1..=65535,
optional path without whitespace, backslash, query, or fragment).
Expects a dict with:
  - key: values path shown in the error message
  - value: configured URL value
*/}}
{{- define "unbak.validateHttpUrl" -}}
{{- $key := .key -}}
{{- $val := .value -}}
{{- if not (kindIs "string" $val) -}}
{{- fail (printf "Invalid %s (%v): must be a string http:// or https:// URL" $key $val) -}}
{{- end -}}
{{- if not (trim $val) -}}
{{- fail (printf "Invalid %s: must not be whitespace-only" $key) -}}
{{- end -}}
{{- if not (regexMatch "^https?://(\\[[0-9A-Fa-f:.]+\\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?(/[^\\s\\\\?#]*)?$" $val) -}}
{{- fail (printf "Invalid %s (%q): expected a valid http:// or https:// URL" $key $val) -}}
{{- end -}}
{{- $withoutScheme := regexReplaceAll "^https?://" $val "" -}}
{{- $authority := first (splitList "/" $withoutScheme) -}}
{{- if regexMatch ":[0-9]{1,5}$" $authority -}}
{{- $port := int64 (trimPrefix ":" (regexFind ":[0-9]{1,5}$" $authority)) -}}
{{- if or (lt $port (int64 1)) (gt $port (int64 65535)) -}}
{{- fail (printf "Invalid %s (%q): port must be between 1 and 65535" $key $val) -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
Validate an absolute file path without a trailing slash.
Expects a dict with:
  - key: values path shown in the error message
  - value: configured path value
*/}}
{{- define "unbak.validateAbsoluteFilePath" -}}
{{- $key := .key -}}
{{- $val := .value -}}
{{- if not (kindIs "string" $val) -}}
{{- fail (printf "Invalid %s (%v): must be an absolute file path without a trailing slash" $key $val) -}}
{{- end -}}
{{- if or (not (trim $val)) (not (hasPrefix "/" $val)) (hasSuffix "/" $val) (eq (clean $val) "/") -}}
{{- fail (printf "Invalid %s (%s): must be an absolute file path without a trailing slash" $key $val) -}}
{{- end -}}
{{- end }}

{{/*
Validate enabled externalSecretStores.* backend settings at render time so
misconfigured AWS, GCP, Azure, or HashiCorp Vault stores fail closed instead of
silently skipping or failing at pod startup.
*/}}
{{- define "unbak.validateExternalSecretStores" -}}
{{- $root := . -}}
{{- with .Values.externalSecretStores -}}
{{- if and .awsSecretsManager .awsSecretsManager.enabled -}}
  {{- $region := "" -}}
  {{- if .awsSecretsManager.region -}}
    {{- if not (kindIs "string" .awsSecretsManager.region) -}}
      {{- fail (printf "Invalid externalSecretStores.awsSecretsManager.region (%v): must be a non-empty string" .awsSecretsManager.region) -}}
    {{- end -}}
    {{- $region = trim .awsSecretsManager.region -}}
  {{- end -}}
  {{- $roleArn := "" -}}
  {{- if .awsSecretsManager.awsRoleArn -}}
    {{- if not (kindIs "string" .awsSecretsManager.awsRoleArn) -}}
      {{- fail (printf "Invalid externalSecretStores.awsSecretsManager.awsRoleArn (%v): must be a string" .awsSecretsManager.awsRoleArn) -}}
    {{- end -}}
    {{- $roleArn = trim .awsSecretsManager.awsRoleArn -}}
  {{- end -}}
  {{- if and (not $region) (not $roleArn) -}}
    {{- fail "externalSecretStores.awsSecretsManager.region is required when externalSecretStores.awsSecretsManager.enabled is true (or set externalSecretStores.awsSecretsManager.awsRoleArn for EKS IRSA)" -}}
  {{- end -}}
  {{- if .awsSecretsManager.endpoint -}}
    {{- include "unbak.validateHttpUrl" (dict "key" "externalSecretStores.awsSecretsManager.endpoint" "value" .awsSecretsManager.endpoint) -}}
  {{- end -}}
{{- end -}}
{{- if and .gcpSecretManager .gcpSecretManager.enabled -}}
  {{- if .gcpSecretManager.endpoint -}}
    {{- include "unbak.validateHttpUrl" (dict "key" "externalSecretStores.gcpSecretManager.endpoint" "value" .gcpSecretManager.endpoint) -}}
  {{- end -}}
  {{- if .gcpSecretManager.tokenFile -}}
    {{- include "unbak.validateAbsoluteFilePath" (dict "key" "externalSecretStores.gcpSecretManager.tokenFile" "value" .gcpSecretManager.tokenFile) -}}
  {{- end -}}
{{- end -}}
{{- if and .azureKeyVault .azureKeyVault.enabled -}}
  {{- if .azureKeyVault.vaultUrl -}}
    {{- include "unbak.validateHttpUrl" (dict "key" "externalSecretStores.azureKeyVault.vaultUrl" "value" .azureKeyVault.vaultUrl) -}}
  {{- end -}}
  {{- if .azureKeyVault.tokenFile -}}
    {{- include "unbak.validateAbsoluteFilePath" (dict "key" "externalSecretStores.azureKeyVault.tokenFile" "value" .azureKeyVault.tokenFile) -}}
  {{- end -}}
{{- end -}}
{{- if and .hashicorpVault .hashicorpVault.enabled -}}
  {{- if not .hashicorpVault.addr -}}
    {{- fail "externalSecretStores.hashicorpVault.addr is required when externalSecretStores.hashicorpVault.enabled is true" -}}
  {{- end -}}
  {{- include "unbak.validateHttpUrl" (dict "key" "externalSecretStores.hashicorpVault.addr" "value" .hashicorpVault.addr) -}}
  {{- $kv := printf "%v" .hashicorpVault.kvVersion -}}
  {{- if and (ne $kv "1") (ne $kv "2") -}}
    {{- fail (printf "Invalid externalSecretStores.hashicorpVault.kvVersion (%v): must be 1 or 2" .hashicorpVault.kvVersion) -}}
  {{- end -}}
  {{- $k8sRole := "" -}}
  {{- if .hashicorpVault.kubernetesRole -}}
    {{- if not (kindIs "string" .hashicorpVault.kubernetesRole) -}}
      {{- fail (printf "Invalid externalSecretStores.hashicorpVault.kubernetesRole (%v): must be a string" .hashicorpVault.kubernetesRole) -}}
    {{- end -}}
    {{- $k8sRole = trim .hashicorpVault.kubernetesRole -}}
    {{- if not $k8sRole -}}
      {{- fail "Invalid externalSecretStores.hashicorpVault.kubernetesRole: must not be whitespace-only" -}}
    {{- end -}}
  {{- end -}}
  {{- $tokenSecret := "" -}}
  {{- if .hashicorpVault.existingTokenSecretName -}}
    {{- if not (kindIs "string" .hashicorpVault.existingTokenSecretName) -}}
      {{- fail (printf "Invalid externalSecretStores.hashicorpVault.existingTokenSecretName (%v): must be a string" .hashicorpVault.existingTokenSecretName) -}}
    {{- end -}}
    {{- $tokenSecret = trim .hashicorpVault.existingTokenSecretName -}}
    {{- if not $tokenSecret -}}
      {{- fail "Invalid externalSecretStores.hashicorpVault.existingTokenSecretName: must not be whitespace-only" -}}
    {{- end -}}
  {{- end -}}
  {{- if and (not $k8sRole) (not $tokenSecret) -}}
    {{- fail "externalSecretStores.hashicorpVault requires either kubernetesRole or existingTokenSecretName when enabled" -}}
  {{- end -}}
  {{- if and $k8sRole $tokenSecret -}}
    {{- fail "externalSecretStores.hashicorpVault.kubernetesRole and externalSecretStores.hashicorpVault.existingTokenSecretName are mutually exclusive (set only one auth method)" -}}
  {{- end -}}
  {{- if $k8sRole -}}
    {{- $k8sMount := "" -}}
    {{- if .hashicorpVault.kubernetesMount -}}
      {{- if not (kindIs "string" .hashicorpVault.kubernetesMount) -}}
        {{- fail (printf "Invalid externalSecretStores.hashicorpVault.kubernetesMount (%v): must be a string" .hashicorpVault.kubernetesMount) -}}
      {{- end -}}
      {{- $k8sMount = trim .hashicorpVault.kubernetesMount -}}
    {{- end -}}
    {{- if not $k8sMount -}}
      {{- fail "externalSecretStores.hashicorpVault.kubernetesMount must not be empty when externalSecretStores.hashicorpVault.kubernetesRole is set" -}}
    {{- end -}}
    {{- if not (and $root.Values.server.serviceAccount.automountServiceAccountToken $root.Values.worker.serviceAccount.automountServiceAccountToken) -}}
      {{- fail "externalSecretStores.hashicorpVault.kubernetesRole requires both server.serviceAccount.automountServiceAccountToken=true and worker.serviceAccount.automountServiceAccountToken=true so projected ServiceAccount JWTs are mounted" -}}
    {{- end -}}
  {{- end -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
Environment variables for optional external secret store backends.
*/}}
{{- define "unbak.externalSecretStores.env" -}}
{{- with .Values.externalSecretStores -}}
{{- if and .awsSecretsManager .awsSecretsManager.enabled }}
- name: UNBAK_AWS_SECRETS_ENABLED
  value: "true"
{{- if .awsSecretsManager.region }}
- name: UNBAK_AWS_SECRETS_REGION
  value: {{ .awsSecretsManager.region | quote }}
{{- end }}
{{- if .awsSecretsManager.endpoint }}
- name: UNBAK_AWS_SECRETS_ENDPOINT
  value: {{ .awsSecretsManager.endpoint | quote }}
{{- end }}
{{- end }}
{{- if and .gcpSecretManager .gcpSecretManager.enabled }}
- name: UNBAK_GCP_SECRETS_ENABLED
  value: "true"
{{- if .gcpSecretManager.endpoint }}
- name: UNBAK_GCP_SECRETS_ENDPOINT
  value: {{ .gcpSecretManager.endpoint | quote }}
{{- end }}
{{- if .gcpSecretManager.tokenFile }}
- name: UNBAK_GCP_SECRETS_TOKEN_FILE
  value: {{ .gcpSecretManager.tokenFile | quote }}
{{- end }}
{{- end }}
{{- if and .azureKeyVault .azureKeyVault.enabled }}
- name: UNBAK_AZURE_KEYVAULT_ENABLED
  value: "true"
{{- if .azureKeyVault.vaultUrl }}
- name: UNBAK_AZURE_KEYVAULT_VAULT_URL
  value: {{ .azureKeyVault.vaultUrl | quote }}
{{- end }}
{{- if .azureKeyVault.tokenFile }}
- name: UNBAK_AZURE_KEYVAULT_TOKEN_FILE
  value: {{ .azureKeyVault.tokenFile | quote }}
{{- end }}
{{- end }}
{{- if and .hashicorpVault .hashicorpVault.enabled }}
{{- if .hashicorpVault.addr }}
- name: UNBAK_VAULT_ADDR
  value: {{ .hashicorpVault.addr | quote }}
{{- end }}
{{- if .hashicorpVault.namespace }}
- name: UNBAK_VAULT_NAMESPACE
  value: {{ .hashicorpVault.namespace | quote }}
{{- end }}
{{- if .hashicorpVault.kvVersion }}
- name: UNBAK_VAULT_KV_VERSION
  value: {{ .hashicorpVault.kvVersion | quote }}
{{- end }}
{{- if .hashicorpVault.kubernetesRole }}
- name: UNBAK_VAULT_K8S_ROLE
  value: {{ .hashicorpVault.kubernetesRole | quote }}
{{- end }}
{{- if .hashicorpVault.kubernetesMount }}
- name: UNBAK_VAULT_K8S_MOUNT
  value: {{ .hashicorpVault.kubernetesMount | quote }}
{{- end }}
{{- if .hashicorpVault.existingTokenSecretName }}
- name: UNBAK_VAULT_TOKEN_FILE
  value: {{ clean .hashicorpVault.tokenMountPath | quote }}
{{- end }}
{{- end }}
{{- end -}}
{{- end }}

{{/*
Optional volumeMounts for external secret store auth tokens (e.g. HashiCorp Vault).
*/}}
{{- define "unbak.externalSecretStores.volumeMounts" -}}
{{- with .Values.externalSecretStores -}}
{{- if and .hashicorpVault .hashicorpVault.enabled .hashicorpVault.existingTokenSecretName }}
- name: vault-token
  mountPath: {{ dir (clean .hashicorpVault.tokenMountPath) | quote }}
  readOnly: true
{{- end }}
{{- end -}}
{{- end }}

{{/*
Optional volumes for external secret store auth tokens (e.g. HashiCorp Vault).
*/}}
{{- define "unbak.externalSecretStores.volumes" -}}
{{- with .Values.externalSecretStores -}}
{{- if and .hashicorpVault .hashicorpVault.enabled .hashicorpVault.existingTokenSecretName }}
- name: vault-token
  secret:
    secretName: {{ .hashicorpVault.existingTokenSecretName | quote }}
    defaultMode: {{ default 288 .hashicorpVault.defaultMode }}
    optional: false
    items:
      - key: {{ default "token" .hashicorpVault.tokenSecretKey | quote }}
        path: {{ base (clean .hashicorpVault.tokenMountPath) | quote }}
{{- end }}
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

{{/*
Username unbak-worker signs in with when worker.auth.mode is "credentials":
1. an explicit worker.auth.username;
2. otherwise server.bootstrap.worker.user, when server.bootstrap.worker.existingSecretName
   provisions that dedicated account;
3. otherwise "admin", the chart's previous default, so existing releases keep
   working on upgrade until they opt in to a dedicated worker account.
*/}}
{{- define "unbak.worker.authUsername" -}}
{{- if .Values.worker.auth.username -}}
{{- .Values.worker.auth.username -}}
{{- else if .Values.server.bootstrap.worker.existingSecretName -}}
{{- .Values.server.bootstrap.worker.user -}}
{{- else -}}
admin
{{- end -}}
{{- end }}
