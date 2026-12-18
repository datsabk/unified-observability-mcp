{{- define "uomcp.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "uomcp.fullname" -}}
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

{{- define "uomcp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "uomcp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "uomcp.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "uomcp.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: unified-observability-mcp
{{- end }}

{{- define "uomcp.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "uomcp.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{- define "uomcp.image" -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) }}
{{- end }}

{{- define "uomcp.authSecretName" -}}
{{- default (printf "%s-auth" (include "uomcp.fullname" .)) .Values.auth.existingSecret }}
{{- end }}

{{- define "uomcp.credentialsSecretName" -}}
{{- if .Values.credentials.existingSecret }}{{ .Values.credentials.existingSecret }}{{ else if .Values.credentials.values }}{{ printf "%s-credentials" (include "uomcp.fullname" .) }}{{ end }}
{{- end }}

{{/* The effective orchestrator config: bundled catalog + values overrides (as YAML). */}}
{{- define "uomcp.config" -}}
{{- $catalog := .Files.Get "files/catalog.yaml" | fromYaml }}
{{- $providers := mergeOverwrite (deepCopy (get $catalog "providers")) (deepCopy (.Values.providers | default dict)) }}
{{- /* remote.headers set in values replace the catalog's headers instead of merging with them, so a
       provider can switch auth scheme (e.g. Datadog API and application keys instead of a Bearer token). */}}
{{- range $id, $override := (.Values.providers | default dict) }}
{{- if kindIs "map" $override }}
{{- $headers := dig "remote" "headers" (dict) $override }}
{{- if $headers }}
{{- $_ := set (index $providers $id "remote") "headers" (deepCopy $headers) }}
{{- end }}
{{- end }}
{{- end }}
{{- $cfg := mergeOverwrite (deepCopy $catalog) (deepCopy (.Values.config | default dict)) }}
{{- $_ := set $cfg "providers" $providers }}
{{- $_ := set $cfg "dataDir" "/data" }}
{{- toYaml $cfg }}
{{- end }}

{{/* Names of the Kubernetes objects the orchestrator manages, for RBAC resourceNames. */}}
{{- define "uomcp.subMcpNames" -}}
{{- $cfg := include "uomcp.config" . | fromYaml }}
{{- $names := list }}
{{- range $id, $p := $cfg.providers }}
{{- if eq $p.driver "k8s-pod" }}{{ $names = append $names (printf "submcp-%s" $id) }}{{ end }}
{{- end }}
{{- toJson $names }}
{{- end }}
